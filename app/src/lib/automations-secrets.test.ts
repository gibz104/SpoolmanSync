import './usage/test-fixtures';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as realFs from 'node:fs/promises';
import type { NextRequest } from 'next/server';
import prisma from '@/lib/db';
import type { HAPrinter } from './api/homeassistant';

/**
 * End-to-end tests for !secret webhook token support in /api/automations (#110):
 * external-mode snippet generation, add-on secrets.yaml upsert without leaving
 * a .bak copy on disk, and full rollback when Home Assistant checkConfig fails.
 */

let tmpRoot = '';
const redirectPath = (p: string) =>
  p.startsWith('/config/') || p === '/config'
    ? join(tmpRoot, p.slice('/config'.length))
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
    writeFile: (path: string, ...rest: unknown[]) => (actual.writeFile as (...a: unknown[]) => unknown)(redirectPath(path), ...rest),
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
});
