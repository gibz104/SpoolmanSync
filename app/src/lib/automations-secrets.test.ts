import './usage/test-fixtures';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as realFs from 'node:fs/promises';
import type { NextRequest } from 'next/server';
import prisma from '@/lib/db';
import type { HAPrinter } from './api/homeassistant';
import {
  enableWebhookAuth,
  getOrCreateWebhookSecret,
  isWebhookAuthEnabled,
  isWebhookAuthPending,
  isWebhookTokenRotated,
  setWebhookTokenRotated,
} from './webhook-secret';

/**
 * End-to-end tests for !secret webhook token support in /api/automations (#110):
 * external-mode snippet generation, add-on secrets.yaml upsert without leaving
 * a .bak copy on disk, and full rollback when Home Assistant checkConfig fails.
 */

let tmpRoot = '';
let writeFileHook: ((path: string) => void) | null = null;
const redirectPath = (p: string) =>
  p.startsWith('/config/') || p === '/config'
    ? join(tmpRoot, p.slice('/config'.length))
    : p.startsWith('/ha-config/') || p === '/ha-config'
      ? join(tmpRoot, p.slice('/ha-config'.length))
      : p;

const { fromConnection, isAddonMode, isEmbeddedMode, checkConfig } = vi.hoisted(() => ({
  fromConnection: vi.fn(),
  isAddonMode: vi.fn(() => false),
  isEmbeddedMode: vi.fn(() => false),
  checkConfig: vi.fn(async () => ({ result: 'valid' as string, errors: null as string | null })),
}));

vi.mock('fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return {
    ...actual,
    readFile: (path: string, ...rest: unknown[]) => (actual.readFile as (...a: unknown[]) => unknown)(redirectPath(path), ...rest),
    lstat: (path: string, ...rest: unknown[]) => (actual.lstat as (...a: unknown[]) => unknown)(redirectPath(path), ...rest),
    writeFile: async (path: string, ...rest: unknown[]) => {
      writeFileHook?.(path);
      return (actual.writeFile as (...a: unknown[]) => unknown)(redirectPath(path), ...rest);
    },
    mkdir: (path: string, ...rest: unknown[]) => (actual.mkdir as (...a: unknown[]) => unknown)(redirectPath(path), ...rest),
    unlink: (path: string) => actual.unlink(redirectPath(path)),
  };
});

vi.mock('@/lib/api/homeassistant', async importOriginal => ({
  ...await importOriginal<typeof import('./api/homeassistant')>(),
  HomeAssistantClient: { fromConnection },
  isAddonMode,
  isEmbeddedMode,
}));

const { GET, POST } = await import('@/app/api/automations/route');

function samplePrinter(): HAPrinter {
  return {
    brand: 'bambu_lab',
    entity_id: 'sensor.x1c_print_status',
    name: 'X1C',
    state: 'idle',
    prefix: 'x1c',
    ams_units: [{
      entity_id: 'sensor.x1c_ams_1',
      name: 'AMS 1',
      ams_number: 1,
      trays: [{ entity_id: 'sensor.x1c_ams_1_tray_1', unique_id: 'x1c_ams_1_tray_1', tray_number: 1 }],
    }],
    external_spools: [],
    current_stage_entity: 'sensor.x1c_current_stage',
    print_weight_entity: 'sensor.x1c_print_weight',
    print_progress_entity: 'sensor.x1c_print_progress',
  };
}

async function post(body: Record<string, unknown>) {
  const res = await POST({ json: async () => body } as unknown as NextRequest);
  return { status: res.status, body: await res.json() };
}

beforeEach(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'spoolmansync-secrets-'));
  writeFileHook = null;
  await prisma.settings.deleteMany();
  await prisma.automation.deleteMany();
  await prisma.activityLog.deleteMany();
  isAddonMode.mockReturnValue(false);
  isEmbeddedMode.mockReturnValue(false);
  checkConfig.mockReset();
  checkConfig.mockResolvedValue({ result: 'valid', errors: null });
  fromConnection.mockReset();
  fromConnection.mockResolvedValue({
    discoverPrinters: async () => [samplePrinter()],
    checkConfig,
    callService: vi.fn(),
  });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('/api/automations !secret support (#110)', () => {
  it('generates !secret configuration and separate secrets.yaml snippet in external mode', async () => {
    const res = await post({ action: 'discover', webhookUrl: 'http://192.168.1.5:3000/api/webhook', useSecrets: true });
    expect(res.status).toBe(200);
    expect(res.body.configurationYaml).toContain('X-SpoolmanSync-Token: !secret spoolmansync_token');
    expect(res.body.secretsYaml).toMatch(/^spoolmansync_token: "[0-9a-f]{64}"\n$/);

    const status = await (await GET()).json();
    expect(status.useHaSecrets).toBe(true);

    // Switching back to literal mode omits secretsYaml and restores inline header.
    const literal = await post({ action: 'discover', webhookUrl: 'http://192.168.1.5:3000/api/webhook', useSecrets: false });
    expect(literal.status).toBe(200);
    expect(literal.body.secretsYaml).toBe('');
    expect(literal.body.configurationYaml).toMatch(/X-SpoolmanSync-Token: "[0-9a-f]{64}"/);
  });

  it('writes secrets.yaml without creating secrets.yaml.bak and validates config in add-on mode', async () => {
    isAddonMode.mockReturnValue(true);
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), 'homeassistant:\n  packages: !include_dir_named packages\n');
    await realFs.writeFile(join(tmpRoot, 'secrets.yaml'), '# Existing secrets\nother_secret: "keep"\n');

    const res = await post({ action: 'auto-configure', useSecrets: true });
    expect(res.status).toBe(200);
    expect(checkConfig).toHaveBeenCalledTimes(1);

    const pkg = await realFs.readFile(join(tmpRoot, 'packages', 'spoolmansync.yaml'), 'utf-8');
    expect(pkg).toContain('X-SpoolmanSync-Token: !secret spoolmansync_token');

    const secrets = await realFs.readFile(join(tmpRoot, 'secrets.yaml'), 'utf-8');
    expect(secrets).toContain('other_secret: "keep"');
    expect(secrets).toMatch(/spoolmansync_token: "[0-9a-f]{64}"/);

    // Must never leave a plaintext secrets.yaml.bak outside .gitignore.
    await expect(realFs.access(join(tmpRoot, 'secrets.yaml.bak'))).rejects.toThrow();
  });

  it('rolls back secrets.yaml and package file when checkConfig fails', async () => {
    isAddonMode.mockReturnValue(true);
    await realFs.mkdir(join(tmpRoot, 'packages'), { recursive: true });
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), 'homeassistant:\n  packages: !include_dir_named packages\n');
    await realFs.writeFile(join(tmpRoot, 'packages', 'spoolmansync.yaml'), '# old package\n');
    await realFs.writeFile(join(tmpRoot, 'secrets.yaml'), 'other_secret: "keep"\n');
    checkConfig.mockResolvedValue({ result: 'invalid', errors: 'Secret spoolmansync_token not defined' });

    const res = await post({ action: 'auto-configure', useSecrets: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Configuration validation failed');

    expect(await realFs.readFile(join(tmpRoot, 'secrets.yaml'), 'utf-8')).toBe('other_secret: "keep"\n');
    expect(await realFs.readFile(join(tmpRoot, 'packages', 'spoolmansync.yaml'), 'utf-8')).toBe('# old package\n');
  });

  it('refuses upfront without modifying files when secrets.yaml has a duplicate key', async () => {
    isAddonMode.mockReturnValue(true);
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), 'homeassistant:\n  packages: !include_dir_named packages\n');
    await realFs.writeFile(join(tmpRoot, 'secrets.yaml'), 'spoolmansync_token: "a"\nspoolmansync_token: "b"\n');

    const res = await post({ action: 'auto-configure', useSecrets: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('multiple spoolmansync_token');
    await expect(realFs.access(join(tmpRoot, 'packages', 'spoolmansync.yaml'))).rejects.toThrow();
  });

  it('gates discover action to external mode and rejects invalid/injectable webhookUrl values', async () => {
    isAddonMode.mockReturnValue(true);
    const addonRes = await post({ action: 'discover', webhookUrl: 'http://192.168.1.5:3000/api/webhook' });
    expect(addonRes.status).toBe(400);

    isAddonMode.mockReturnValue(false);
    isEmbeddedMode.mockReturnValue(true);
    const embeddedRes = await post({ action: 'discover', webhookUrl: 'http://192.168.1.5:3000/api/webhook' });
    expect(embeddedRes.status).toBe(400);

    isEmbeddedMode.mockReturnValue(false);
    for (const badUrl of [
      '',
      'not-a-url',
      'ftp://192.168.1.5:3000/api/webhook',
      'http://192.168.1.5:3000/api/webhook"\n  evil: true',
      'http://192.168.1.5:3000/api/webhook\nfoo: bar',
    ]) {
      const res = await post({ action: 'discover', webhookUrl: badUrl });
      expect(res.status, badUrl).toBe(400);
    }
  });

  it('rolls back all four mutated files (configuration, package, secrets, and automations) when checkConfig fails', async () => {
    isAddonMode.mockReturnValue(true);
    const origConfig = 'default_config:\n';
    const origAutomations = "- id: 'user_auto'\n  alias: User\n  triggers: []\n  actions: []\n";
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), origConfig);
    await realFs.writeFile(join(tmpRoot, 'automations.yaml'), origAutomations);
    checkConfig.mockResolvedValue({ result: 'invalid', errors: 'Invalid config' });

    const res = await post({ action: 'auto-configure', useSecrets: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Configuration validation failed');

    expect(await realFs.readFile(join(tmpRoot, 'configuration.yaml'), 'utf-8')).toBe(origConfig);
    expect(await realFs.readFile(join(tmpRoot, 'automations.yaml'), 'utf-8')).toBe(origAutomations);
    await expect(realFs.access(join(tmpRoot, 'packages', 'spoolmansync.yaml'))).rejects.toThrow();
    await expect(realFs.access(join(tmpRoot, 'secrets.yaml'))).rejects.toThrow();
  });

  it('never reports HTTP 200 when a rollback write fails after checkConfig invalid, and still reverts other files', async () => {
    isAddonMode.mockReturnValue(true);
    const origConfig = 'default_config:\n';
    const origAutomations = "- id: 'user_auto'\n  alias: User\n  triggers: []\n  actions: []\n";
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), origConfig);
    await realFs.writeFile(join(tmpRoot, 'automations.yaml'), origAutomations);
    await realFs.writeFile(join(tmpRoot, 'secrets.yaml'), 'other_secret: "keep"\n');
    checkConfig.mockResolvedValue({ result: 'invalid', errors: 'Invalid config' });

    let configWriteCount = 0;
    writeFileHook = (path) => {
      if (path === '/config/configuration.yaml') {
        configWriteCount++;
        // Succeed on initial write, fail on rollback write.
        if (configWriteCount === 2) {
          throw new Error('EIO: disk full during rollback');
        }
      }
    };

    const res = await post({ action: 'auto-configure', useSecrets: true });
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('configuration.yaml');
    // Per-file try/catch ensured the remaining files were still reverted.
    expect(await realFs.readFile(join(tmpRoot, 'automations.yaml'), 'utf-8')).toBe(origAutomations);
    expect(await realFs.readFile(join(tmpRoot, 'secrets.yaml'), 'utf-8')).toBe('other_secret: "keep"\n');
    await expect(realFs.access(join(tmpRoot, 'packages', 'spoolmansync.yaml'))).rejects.toThrow();
  });

  it('rolls back already-mutated files when a subsequent write fails', async () => {
    isAddonMode.mockReturnValue(true);
    const origAutomations = "- id: 'user_auto'\n  alias: User\n  triggers: []\n  actions: []\n";
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), 'homeassistant:\n  packages: !include_dir_named packages\n');
    await realFs.writeFile(join(tmpRoot, 'automations.yaml'), origAutomations);

    writeFileHook = (path) => {
      if (path === '/config/secrets.yaml') {
        throw new Error('EACCES: read-only secrets');
      }
    };

    const res = await post({ action: 'auto-configure', useSecrets: true });
    expect(res.status).toBe(500);
    expect(await realFs.readFile(join(tmpRoot, 'automations.yaml'), 'utf-8')).toBe(origAutomations);
    await expect(realFs.access(join(tmpRoot, 'packages', 'spoolmansync.yaml'))).rejects.toThrow();
  });

  it('never unlinks a dangling secrets.yaml symlink on rollback (checkConfig failure or write failure)', async () => {
    isAddonMode.mockReturnValue(true);
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), 'homeassistant:\n  packages: !include_dir_named packages\n');

    // Case 1: dangling symlink whose parent directory exists (writeFile succeeds, checkConfig fails).
    const symlinkPath = join(tmpRoot, 'secrets.yaml');
    await realFs.symlink(join(tmpRoot, 'missing-target.yaml'), symlinkPath);
    checkConfig.mockResolvedValue({ result: 'invalid', errors: 'Bad secret' });

    const res1 = await post({ action: 'auto-configure', useSecrets: true });
    expect(res1.status).toBe(400);
    const stat1 = await realFs.lstat(symlinkPath);
    expect(stat1.isSymbolicLink()).toBe(true);

    // Case 2: dangling symlink whose parent directory does not exist (writeFile throws ENOENT).
    await realFs.unlink(symlinkPath);
    await realFs.symlink(join(tmpRoot, 'no-such-dir', 'secrets.yaml'), symlinkPath);
    checkConfig.mockResolvedValue({ result: 'valid', errors: null });

    const res2 = await post({ action: 'auto-configure', useSecrets: true });
    expect(res2.status).toBe(500);
    const stat2 = await realFs.lstat(symlinkPath);
    expect(stat2.isSymbolicLink()).toBe(true);
    await expect(realFs.access(join(tmpRoot, 'packages', 'spoolmansync.yaml'))).rejects.toThrow();
  });

  it('refuses split-config conflicts BEFORE writing automations, package, or secrets files', async () => {
    isAddonMode.mockReturnValue(true);
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), 'homeassistant: !include ha_settings.yaml\n');

    const res = await post({ action: 'auto-configure', useSecrets: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Cannot configure automatically');
    expect(res.body.error).not.toMatch(/[—–]/);

    // Neither automations.yaml, nor a package referencing !secret spoolmansync_token, nor secrets.yaml was written.
    await expect(realFs.access(join(tmpRoot, 'automations.yaml'))).rejects.toThrow();
    await expect(realFs.access(join(tmpRoot, 'packages', 'spoolmansync.yaml'))).rejects.toThrow();
    await expect(realFs.access(join(tmpRoot, 'secrets.yaml'))).rejects.toThrow();
  });

  it('defers webhook auth via webhook_auth_pending on add-on auto-configure and activates it on restart-ha', async () => {
    isAddonMode.mockReturnValue(true);
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), 'homeassistant:\n  packages: !include_dir_named packages\n');

    const cfgRes = await post({ action: 'auto-configure' });
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.body.needsRestart).toBe(true);
    expect(await isWebhookAuthEnabled()).toBe(false);
    expect(await isWebhookAuthPending()).toBe(true);

    // Simulate HA dropping the connection when restart is triggered (normal behavior).
    fromConnection.mockResolvedValue({
      discoverPrinters: async () => [samplePrinter()],
      checkConfig,
      callService: vi.fn(async () => { throw new Error('ECONNRESET'); }),
    });

    const restartRes = await post({ action: 'restart-ha' });
    expect(restartRes.status).toBe(200);
    expect(await isWebhookAuthEnabled()).toBe(true);
    expect(await isWebhookAuthPending()).toBe(false);
  });

  it('does not enable webhook auth on restart-ha when auth is not pending', async () => {
    await getOrCreateWebhookSecret();
    isAddonMode.mockReturnValue(true);

    expect(await isWebhookAuthEnabled()).toBe(false);
    expect(await isWebhookAuthPending()).toBe(false);

    const restartRes = await post({ action: 'restart-ha' });
    expect(restartRes.status).toBe(200);
    expect(await isWebhookAuthEnabled()).toBe(false);
    expect(await isWebhookAuthPending()).toBe(false);
  });

  it('keeps webhook auth enabled when re-running add-on auto-configure with auth already on', async () => {
    isAddonMode.mockReturnValue(true);
    await enableWebhookAuth();
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), 'homeassistant:\n  packages: !include_dir_named packages\n');

    const res = await post({ action: 'auto-configure' });
    expect(res.status).toBe(200);
    expect(await isWebhookAuthEnabled()).toBe(true);
    expect(await isWebhookAuthPending()).toBe(false);
  });

  it('enables webhook auth immediately in embedded auto-configure', async () => {
    isEmbeddedMode.mockReturnValue(true);
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), 'homeassistant:\n  packages: !include_dir_named packages\n');

    const res = await post({ action: 'auto-configure' });
    expect(res.status).toBe(200);
    expect(res.body.needsRestart).toBe(false);
    expect(await isWebhookAuthEnabled()).toBe(true);
    expect(await isWebhookAuthPending()).toBe(false);
  });

  it('returns a generic 500 error when writing config files fails without leaking raw fs errors', async () => {
    isAddonMode.mockReturnValue(true);
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), 'homeassistant:\n  packages: !include_dir_named packages\n');
    writeFileHook = (path) => {
      if (path === '/config/secrets.yaml') {
        throw new Error('EACCES: permission denied, open /config/secrets.yaml');
      }
    };

    const res = await post({ action: 'auto-configure', useSecrets: true });
    expect(res.status).toBe(500);
    expect(res.body.error).not.toContain('EACCES');
    expect(res.body.error).not.toContain('/config/secrets.yaml');
  });

  it('clears webhook_token_rotated on auto-configure and register, but not on discover or failed auto-configure', async () => {
    await setWebhookTokenRotated(true);

    // Previewing YAML must not clear the rotated reminder.
    const discoverRes = await post({ action: 'discover', webhookUrl: 'http://192.168.1.5:3000/api/webhook' });
    expect(discoverRes.status).toBe(200);
    expect(await isWebhookTokenRotated()).toBe(true);

    // Registering (manual apply) clears the reminder and enables auth.
    const regRes = await post({
      action: 'register',
      printerRegistrations: [{ prefix: 'x1c', name: 'X1C', trayIds: ['sensor.x1c_ams_1_tray_1'] }],
    });
    expect(regRes.status).toBe(200);
    expect(await isWebhookTokenRotated()).toBe(false);
    expect(await isWebhookAuthEnabled()).toBe(true);

    // Failed add-on auto-configure must not clear the rotated reminder.
    await setWebhookTokenRotated(true);
    isAddonMode.mockReturnValue(true);
    await realFs.writeFile(join(tmpRoot, 'configuration.yaml'), 'homeassistant:\n  packages: !include_dir_named packages\n');
    checkConfig.mockResolvedValue({ result: 'invalid', errors: 'Bad config' });
    const failedCfg = await post({ action: 'auto-configure', useSecrets: true });
    expect(failedCfg.status).toBe(400);
    expect(await isWebhookTokenRotated()).toBe(true);

    // Successful add-on auto-configure clears the rotated reminder.
    checkConfig.mockResolvedValue({ result: 'valid', errors: null });
    const okCfg = await post({ action: 'auto-configure', useSecrets: true });
    expect(okCfg.status).toBe(200);
    expect(await isWebhookTokenRotated()).toBe(false);
  });
});
