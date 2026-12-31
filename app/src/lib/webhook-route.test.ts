import './usage/test-fixtures';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import prisma from '@/lib/db';
import type { HAPrinter } from './api/homeassistant';
import type { Spool } from './api/spoolman';
import { spoolEvents, SPOOL_UPDATED, type SpoolUpdateEvent } from './events';
import {
  enableWebhookAuth,
  getOrCreateWebhookSecret,
  isWebhookAuthEnabled,
  isWebhookAuthPending,
  isWebhookTokenRotated,
  setWebhookAuthPending,
  setWebhookTokenRotated,
  WEBHOOK_TOKEN_HEADER,
  WEBHOOK_TOKEN_ROTATED_KEY,
} from './webhook-secret';
import { saveVirtualPrinters, virtualSlotKey } from './virtual-printers';
import {
  clearAllPendingEmptyClears,
  EMPTY_TRAY_DEBOUNCE_KEY,
  getPendingEmptyClearCount,
  NEVER_AUTO_CLEAR_PRINTERS_KEY,
} from './empty-tray-debounce';

const {
  fromConnection,
  forAddon,
  isAddonMode,
  isEmbeddedMode,
} = vi.hoisted(() => ({
  fromConnection: vi.fn(),
  forAddon: vi.fn(),
  isAddonMode: vi.fn(() => false),
  isEmbeddedMode: vi.fn(() => false),
}));

vi.mock('@/lib/api/homeassistant', async importOriginal => ({
  ...await importOriginal<typeof import('./api/homeassistant')>(),
  HomeAssistantClient: { fromConnection, forAddon },
  isAddonMode,
  isEmbeddedMode,
}));

const { POST: webhookPost } = await import('@/app/api/webhook/route');
const { POST: spoolsPost, DELETE: spoolsDelete } = await import('@/app/api/spools/route');
const { POST: driedPost } = await import('@/app/api/spools/dried/route');
const { POST: dryingPost } = await import('@/app/api/printers/drying/route');
const { POST: syncFilamentPost } = await import('@/app/api/printers/sync-filament/route');
const {
  POST: virtualPost,
  PATCH: virtualPatch,
  DELETE: virtualDelete,
} = await import('@/app/api/virtual-printers/route');
const { GET: settingsGet, POST: settingsPost } = await import('@/app/api/settings/route');

const TRAY_ENTITY = 'sensor.x1c_ams_1_tray_1';
const TRAY_UNIQUE = 'x1c_serial_ams_1_tray_1';
const SERIAL = 'A1B2C3D4E5F60718';

function makeSpool(
  id: number,
  extra: Record<string, string> = {},
  overrides: Partial<Spool> = {},
): Spool {
  return {
    id,
    archived: false,
    remaining_weight: 850,
    used_weight: 150,
    initial_weight: 1000,
    registered: '2026-01-01T00:00:00Z',
    location: '',
    extra,
    filament: {
      id: 100 + id,
      name: `Spool ${id} PLA`,
      material: 'PLA',
      color_hex: '112233',
      multi_color_hexes: null,
      multi_color_direction: null,
      density: 1.24,
      diameter: 1.75,
      vendor: { id: 1, name: 'Bambu Lab', registered: '2026-01-01T00:00:00Z' },
      settings_extruder_temp: 220,
      settings_bed_temp: 55,
    },
    ...overrides,
  };
}

interface RecordedPatch {
  id: number;
  body: Record<string, unknown>;
}

/**
 * Stateful in-memory Spoolman server over mocked fetch.
 * Simulates both Spoolman <0.22 (full-extra overwrite) and >=0.26 (partial merge).
 */
function installSpoolman(
  initialSpools: Spool[],
  options: { version?: string; failFields?: boolean } = {},
) {
  const version = options.version ?? '0.27.1';
  const isLegacyFullExtra = version.startsWith('0.21.');
  const spools = structuredClone(initialSpools);
  const patches: RecordedPatch[] = [];
  const fields: Array<{ key: string; name: string; field_type: string }> = [
    { key: 'active_tray', name: 'Active Tray', field_type: 'text' },
    { key: 'tag', name: 'Tag', field_type: 'text' },
    { key: 'last_dried', name: 'Last Dried', field_type: 'datetime' },
  ];

  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, opts: RequestInit = {}) => {
    const url = String(input);
    const method = (opts.method || 'GET').toUpperCase();
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

    if (url.endsWith('/info')) return json({ version });
    if (url.endsWith('/field/spool') || url.includes('/field/spool/')) {
      if (options.failFields) return new Response('Internal Server Error', { status: 500 });
      return json(fields);
    }

    const one = url.match(/\/spool\/(\d+)$/);
    if (one) {
      const id = Number(one[1]);
      const spool = spools.find((s) => s.id === id);
      if (!spool) return new Response('Not Found', { status: 404 });

      if (method === 'PATCH') {
        const body = JSON.parse(String(opts.body || '{}')) as Record<string, unknown>;
        patches.push({ id, body });
        if (body.extra && typeof body.extra === 'object') {
          const incoming = body.extra as Record<string, string | null>;
          if (isLegacyFullExtra) {
            const replaced: Record<string, string> = {};
            for (const [k, v] of Object.entries(incoming)) {
              if (v !== null) replaced[k] = v;
            }
            spool.extra = replaced;
          } else {
            const next = { ...spool.extra };
            for (const [k, v] of Object.entries(incoming)) {
              if (v === null) delete next[k];
              else next[k] = v;
            }
            spool.extra = next;
          }
        }
        if ('location' in body) {
          spool.location = typeof body.location === 'string' ? body.location : '';
        }
        return json(structuredClone(spool));
      }
      return json(structuredClone(spool));
    }

    if (/\/spool(\?.*)?$/.test(url)) {
      return json(structuredClone(spools));
    }

    return new Response('Not Found', { status: 404 });
  }));

  return { spools, patches };
}

function makeWebhookReq(body: Record<string, unknown>, token?: string): NextRequest {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token !== undefined) headers[WEBHOOK_TOKEN_HEADER] = token;
  return new NextRequest('http://localhost/api/webhook', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function makeJsonReq(url: string, method: string, body: Record<string, unknown>): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function makeHaClient(overrides: Record<string, unknown> = {}) {
  return {
    getTrayEntityRegistry: vi.fn(async () => new Map([
      [TRAY_ENTITY, { uniqueId: TRAY_UNIQUE, platform: 'bambu_lab' }],
    ])),
    getEntityIdToUniqueIdMap: vi.fn(async () => new Map([
      [TRAY_ENTITY, TRAY_UNIQUE],
    ])),
    getState: vi.fn(async () => ({
      entity_id: TRAY_ENTITY,
      state: 'Bambu PLA Basic',
      attributes: { name: 'Bambu PLA Basic', tray_uuid: SERIAL, type: 'PLA' },
    })),
    discoverPrinters: vi.fn(async (): Promise<HAPrinter[]> => []),
    callService: vi.fn(async () => ({})),
    checkConnection: vi.fn(async () => true),
    ...overrides,
  };
}

beforeEach(async () => {
  await prisma.settings.deleteMany();
  await prisma.activityLog.deleteMany();
  await prisma.spoolmanConnection.deleteMany();
  await prisma.hAConnection.deleteMany();
  await prisma.spoolmanConnection.create({ data: { url: 'http://spoolman.test' } });
  isAddonMode.mockReturnValue(false);
  isEmbeddedMode.mockReturnValue(false);
  fromConnection.mockReset();
  fromConnection.mockResolvedValue(makeHaClient());
  forAddon.mockReset();
  forAddon.mockReturnValue(makeHaClient());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('POST /api/webhook M5 pending auth auto-activation', () => {
  it('allows pre-restart tokenless webhooks while pending, then locks in auth on first valid token', async () => {
    const secret = await getOrCreateWebhookSecret();
    await setWebhookAuthPending(true);
    installSpoolman([makeSpool(1)]);

    // Pre-restart in-memory HA rest_command (no token) must NOT 401.
    const preRestartRes = await webhookPost(makeWebhookReq({ event: 'unknown_ping' }));
    expect(preRestartRes.status).toBe(200);
    expect(await isWebhookAuthEnabled()).toBe(false);
    expect(await isWebhookAuthPending()).toBe(true);

    // Wrong token must NOT activate auth.
    const wrongTokenRes = await webhookPost(makeWebhookReq({ event: 'unknown_ping' }, 'wrong-token'));
    expect(wrongTokenRes.status).toBe(200);
    expect(await isWebhookAuthEnabled()).toBe(false);
    expect(await isWebhookAuthPending()).toBe(true);

    // First webhook after a manual HA restart carrying the valid secret enables auth and clears pending.
    const validRes = await webhookPost(makeWebhookReq({ event: 'unknown_ping' }, secret));
    expect(validRes.status).toBe(200);
    expect(await isWebhookAuthEnabled()).toBe(true);
    expect(await isWebhookAuthPending()).toBe(false);

    // Subsequent tokenless requests are now rejected with 401.
    const postActivateUnauth = await webhookPost(makeWebhookReq({ event: 'unknown_ping' }));
    expect(postActivateUnauth.status).toBe(401);

    // Subsequent requests with valid token continue to succeed.
    const postActivateValid = await webhookPost(makeWebhookReq({ event: 'unknown_ping' }, secret));
    expect(postActivateValid.status).toBe(200);
  });

  it('clears webhook_token_rotated once an authenticated webhook matches when auth is enabled', async () => {
    const secret = await getOrCreateWebhookSecret();
    await enableWebhookAuth();
    await setWebhookTokenRotated(true);
    installSpoolman([makeSpool(1)]);

    // Missing or mismatched token must be rejected without clearing the rotation flag.
    const missingRes = await webhookPost(makeWebhookReq({ event: 'unknown_ping' }));
    expect(missingRes.status).toBe(401);
    expect(await isWebhookTokenRotated()).toBe(true);

    const wrongRes = await webhookPost(makeWebhookReq({ event: 'unknown_ping' }, 'stale-secret'));
    expect(wrongRes.status).toBe(401);
    expect(await isWebhookTokenRotated()).toBe(true);

    // Matching token succeeds and clears webhook_token_rotated.
    const validRes = await webhookPost(makeWebhookReq({ event: 'unknown_ping' }, secret));
    expect(validRes.status).toBe(200);
    expect(await isWebhookTokenRotated()).toBe(false);
    expect((await (await settingsGet()).json()).webhookTokenRotated).toBe(false);
  });

  it('clears webhook_token_rotated when pending auth auto-activates on a matching token', async () => {
    const secret = await getOrCreateWebhookSecret();
    await setWebhookAuthPending(true);
    await setWebhookTokenRotated(true);
    installSpoolman([makeSpool(1)]);

    // Pre-restart tokenless or mismatched requests keep pending and rotated flags intact.
    const preRestartRes = await webhookPost(makeWebhookReq({ event: 'unknown_ping' }));
    expect(preRestartRes.status).toBe(200);
    expect(await isWebhookAuthPending()).toBe(true);
    expect(await isWebhookTokenRotated()).toBe(true);

    const wrongTokenRes = await webhookPost(makeWebhookReq({ event: 'unknown_ping' }, 'stale-secret'));
    expect(wrongTokenRes.status).toBe(200);
    expect(await isWebhookAuthPending()).toBe(true);
    expect(await isWebhookTokenRotated()).toBe(true);

    // First matching token enables auth, clears pending, and clears webhook_token_rotated.
    const validRes = await webhookPost(makeWebhookReq({ event: 'unknown_ping' }, secret));
    expect(validRes.status).toBe(200);
    expect(await isWebhookAuthEnabled()).toBe(true);
    expect(await isWebhookAuthPending()).toBe(false);
    expect(await isWebhookTokenRotated()).toBe(false);
    expect((await (await settingsGet()).json()).webhookTokenRotated).toBe(false);
  });

  it('still processes an authenticated webhook when clearing webhook_token_rotated throws (auth enabled)', async () => {
    const secret = await getOrCreateWebhookSecret();
    await enableWebhookAuth();
    await setWebhookTokenRotated(true);
    const { spools } = installSpoolman([makeSpool(1, { tag: JSON.stringify(SERIAL) })]);

    const origUpsert = prisma.settings.upsert.bind(prisma.settings);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const upsertSpy = vi.spyOn(prisma.settings, 'upsert').mockImplementation((args) => {
      if (args.where.key === WEBHOOK_TOKEN_ROTATED_KEY) {
        return Promise.reject(new Error('SQLITE_BUSY: database is locked')) as unknown as ReturnType<typeof prisma.settings.upsert>;
      }
      return origUpsert(args);
    });
    try {
      const res = await webhookPost(makeWebhookReq({
        event: 'tray_change',
        tray_entity_id: TRAY_ENTITY,
        tray_uuid: SERIAL,
        name: 'Bambu PLA Basic',
        material: 'PLA',
      }, secret));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'success', matchedBy: 'spool_serial' });
      expect(spools[0].extra.active_tray).toBe(JSON.stringify(TRAY_UNIQUE));
      expect(warnSpy).toHaveBeenCalledWith(
        'Could not clear webhook_token_rotated flag:',
        expect.objectContaining({ message: 'SQLITE_BUSY: database is locked' }),
      );
      expect(await isWebhookAuthEnabled()).toBe(true);
      expect(await isWebhookTokenRotated()).toBe(true);
    } finally {
      upsertSpy.mockRestore();
      warnSpy.mockRestore();
    }

    // Also tolerate a transient DB error when reading webhook_token_rotated.
    const origFindUnique = prisma.settings.findUnique.bind(prisma.settings);
    const readWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const findSpy = vi.spyOn(prisma.settings, 'findUnique').mockImplementation((args) => {
      if (args.where.key === WEBHOOK_TOKEN_ROTATED_KEY) {
        return Promise.reject(new Error('SQLITE_BUSY: read locked')) as unknown as ReturnType<typeof prisma.settings.findUnique>;
      }
      return origFindUnique(args);
    });
    try {
      const res = await webhookPost(makeWebhookReq({ event: 'unknown_ping' }, secret));
      expect(res.status).toBe(200);
      expect(readWarnSpy).toHaveBeenCalledWith(
        'Could not clear webhook_token_rotated flag:',
        expect.objectContaining({ message: 'SQLITE_BUSY: read locked' }),
      );
    } finally {
      findSpy.mockRestore();
      readWarnSpy.mockRestore();
    }
  });

  it('still returns 200 and keeps auth enabled and pending cleared when clearing webhook_token_rotated throws during pending auto-activation', async () => {
    const secret = await getOrCreateWebhookSecret();
    await setWebhookAuthPending(true);
    await setWebhookTokenRotated(true);
    const { spools } = installSpoolman([makeSpool(1, { tag: JSON.stringify(SERIAL) })]);

    const origUpsert = prisma.settings.upsert.bind(prisma.settings);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const upsertSpy = vi.spyOn(prisma.settings, 'upsert').mockImplementation((args) => {
      if (args.where.key === WEBHOOK_TOKEN_ROTATED_KEY) {
        return Promise.reject(new Error('SQLITE_BUSY: database is locked')) as unknown as ReturnType<typeof prisma.settings.upsert>;
      }
      return origUpsert(args);
    });
    try {
      const res = await webhookPost(makeWebhookReq({
        event: 'tray_change',
        tray_entity_id: TRAY_ENTITY,
        tray_uuid: SERIAL,
        name: 'Bambu PLA Basic',
        material: 'PLA',
      }, secret));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'success', matchedBy: 'spool_serial' });
      expect(spools[0].extra.active_tray).toBe(JSON.stringify(TRAY_UNIQUE));
      expect(warnSpy).toHaveBeenCalledWith(
        'Could not clear webhook_token_rotated flag:',
        expect.objectContaining({ message: 'SQLITE_BUSY: database is locked' }),
      );
      expect(await isWebhookAuthEnabled()).toBe(true);
      expect(await isWebhookAuthPending()).toBe(false);
      expect(await isWebhookTokenRotated()).toBe(true);
    } finally {
      upsertSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});

describe('POST /api/webhook M3a idempotent RFID auto-match', () => {
  it('short-circuits as a no-op when matchedSpool is already on trayUniqueId with no duplicate spools', async () => {
    const { patches } = installSpoolman([
      makeSpool(
        1,
        { tag: JSON.stringify(SERIAL), active_tray: JSON.stringify(TRAY_UNIQUE) },
        { location: 'Custom Shelf Location' },
      ),
    ]);

    const events: SpoolUpdateEvent[] = [];
    const unsub = spoolEvents.on(SPOOL_UPDATED, (e) => events.push(e as SpoolUpdateEvent));
    try {
      const res = await webhookPost(makeWebhookReq({
        event: 'tray_change',
        tray_entity_id: TRAY_ENTITY,
        tray_uuid: SERIAL,
        name: 'Bambu PLA Basic',
        material: 'PLA',
      }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'unchanged', matchedBy: 'spool_serial' });
      expect(patches).toHaveLength(0);
      expect(events).toHaveLength(0);
      expect(await prisma.activityLog.count()).toBe(0);
    } finally {
      unsub();
    }
  });

  it('still migrates a spool holding the legacy entity_id key to trayUniqueId', async () => {
    const { spools, patches } = installSpoolman([
      makeSpool(1, { tag: JSON.stringify(SERIAL), active_tray: JSON.stringify(TRAY_ENTITY) }),
    ]);

    const res = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: TRAY_ENTITY,
      tray_uuid: SERIAL,
      name: 'Bambu PLA Basic',
      material: 'PLA',
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'success', matchedBy: 'spool_serial' });
    expect(patches.length).toBeGreaterThan(0);
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(TRAY_UNIQUE));
  });

  it('still cleans up another spool holding trayUniqueId or legacy tray_entity_id', async () => {
    const { spools } = installSpoolman([
      makeSpool(1, { tag: JSON.stringify(SERIAL), active_tray: JSON.stringify(TRAY_UNIQUE) }),
      makeSpool(2, { active_tray: JSON.stringify(TRAY_UNIQUE) }),
      makeSpool(3, { active_tray: JSON.stringify(TRAY_ENTITY) }),
    ]);

    const res = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: TRAY_ENTITY,
      tray_uuid: SERIAL,
      name: 'Bambu PLA Basic',
      material: 'PLA',
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'success', matchedBy: 'spool_serial' });
    expect(spools.find((s) => s.id === 1)?.extra.active_tray).toBe(JSON.stringify(TRAY_UNIQUE));
    expect(spools.find((s) => s.id === 2)?.extra.active_tray).toBeUndefined();
    expect(spools.find((s) => s.id === 3)?.extra.active_tray).toBeUndefined();
  });
});

describe('POST /api/webhook M3b Virtual Dryer last_dried on RFID auto-assign', () => {
  it('sequentially stamps last_dried AFTER assignSpoolToTray when moving from a Virtual Dryer (Spoolman <0.22 safe)', async () => {
    await saveVirtualPrinters([
      {
        id: 'dryer-1',
        name: 'Sunlu S4',
        slots: [{ id: 'slot-1', number: 1 }],
        isDryer: true,
      },
    ]);
    const dryerKey = virtualSlotKey('Sunlu S4', 1);
    const { spools, patches } = installSpoolman(
      [makeSpool(7, { tag: JSON.stringify(SERIAL), active_tray: JSON.stringify(dryerKey) })],
      { version: '0.21.0' },
    );

    const events: SpoolUpdateEvent[] = [];
    const unsub = spoolEvents.on(SPOOL_UPDATED, (e) => events.push(e as SpoolUpdateEvent));
    try {
      const res = await webhookPost(makeWebhookReq({
        event: 'tray_change',
        tray_entity_id: TRAY_ENTITY,
        tray_uuid: SERIAL,
        name: 'Bambu PLA Basic',
        material: 'PLA',
      }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'success', markedDried: true });

      // Must write active_tray FIRST and last_dried SECOND, preserving active_tray on Spoolman <0.22.
      expect(patches).toHaveLength(2);
      expect((patches[0].body.extra as Record<string, string>).active_tray).toBe(JSON.stringify(TRAY_UNIQUE));
      expect((patches[0].body.extra as Record<string, string>).last_dried).toBeUndefined();
      expect((patches[1].body.extra as Record<string, string>).active_tray).toBe(JSON.stringify(TRAY_UNIQUE));
      expect((patches[1].body.extra as Record<string, string>).last_dried).toBeDefined();

      expect(spools[0].extra.active_tray).toBe(JSON.stringify(TRAY_UNIQUE));
      expect(spools[0].extra.last_dried).toBeDefined();

      const logs = await prisma.activityLog.findMany({ orderBy: { createdAt: 'asc' } });
      expect(logs.some((l) => l.type === 'spool_dried' && l.message.includes('Sunlu S4'))).toBe(true);
      expect(logs.some((l) => l.type === 'spool_change')).toBe(true);
      expect(events.some((e) => e.type === 'assign' && e.spoolId === 7)).toBe(true);
    } finally {
      unsub();
    }
  });

  it('does not stamp last_dried when leaving a non-dryer virtual printer', async () => {
    await saveVirtualPrinters([
      {
        id: 'shelf-1',
        name: 'Dry Box A',
        slots: [{ id: 'slot-1', number: 1 }],
      },
    ]);
    const shelfKey = virtualSlotKey('Dry Box A', 1);
    const { spools, patches } = installSpoolman([
      makeSpool(7, { tag: JSON.stringify(SERIAL), active_tray: JSON.stringify(shelfKey) }),
    ]);

    const res = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: TRAY_ENTITY,
      tray_uuid: SERIAL,
      name: 'Bambu PLA Basic',
      material: 'PLA',
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.markedDried).toBeUndefined();
    expect(patches).toHaveLength(1);
    expect(spools[0].extra.last_dried).toBeUndefined();
    const logs = await prisma.activityLog.findMany();
    expect(logs.some((l) => l.type === 'spool_dried')).toBe(false);
  });

  it('keeps RFID auto-assign succeeding if markSpoolDried fails (best-effort isolation)', async () => {
    await saveVirtualPrinters([
      {
        id: 'dryer-1',
        name: 'Sunlu S4',
        slots: [{ id: 'slot-1', number: 1 }],
        isDryer: true,
      },
    ]);
    const dryerKey = virtualSlotKey('Sunlu S4', 1);
    const { spools } = installSpoolman(
      [makeSpool(7, { tag: JSON.stringify(SERIAL), active_tray: JSON.stringify(dryerKey) })],
      { failFields: true },
    );

    const events: SpoolUpdateEvent[] = [];
    const unsub = spoolEvents.on(SPOOL_UPDATED, (e) => events.push(e as SpoolUpdateEvent));
    try {
      const res = await webhookPost(makeWebhookReq({
        event: 'tray_change',
        tray_entity_id: TRAY_ENTITY,
        tray_uuid: SERIAL,
        name: 'Bambu PLA Basic',
        material: 'PLA',
      }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('success');
      expect(body.markedDried).toBeUndefined();
      expect(spools[0].extra.active_tray).toBe(JSON.stringify(TRAY_UNIQUE));
      expect(events.some((e) => e.type === 'assign' && e.spoolId === 7)).toBe(true);
    } finally {
      unsub();
    }
  });
});

describe('H5-be silent SSE refresh events across manual mutation routes', () => {
  it('emits silent type "refresh" from POST/DELETE /api/spools and POST /api/spools/dried', async () => {
    installSpoolman([makeSpool(4)]);
    const events: SpoolUpdateEvent[] = [];
    const unsub = spoolEvents.on(SPOOL_UPDATED, (e) => events.push(e as SpoolUpdateEvent));
    try {
      const assignRes = await spoolsPost(makeJsonReq('http://localhost/api/spools', 'POST', {
        spoolId: 4,
        trayId: TRAY_UNIQUE,
      }));
      expect(assignRes.status).toBe(200);

      const unassignRes = await spoolsDelete(makeJsonReq('http://localhost/api/spools', 'DELETE', {
        spoolId: 4,
      }));
      expect(unassignRes.status).toBe(200);

      const driedRes = await driedPost(makeJsonReq('http://localhost/api/spools/dried', 'POST', {
        spoolId: 4,
      }));
      expect(driedRes.status).toBe(200);

      expect(events).toHaveLength(3);
      expect(events.every((e) => e.type === 'refresh')).toBe(true);
      expect(events[0]).toMatchObject({ type: 'refresh', spoolId: 4, trayId: TRAY_UNIQUE });
      expect(events[1]).toMatchObject({ type: 'refresh', spoolId: 4 });
      expect(events[2]).toMatchObject({ type: 'refresh', spoolId: 4 });
    } finally {
      unsub();
    }
  });

  it('emits silent type "refresh" from POST /api/printers/drying (start and stop) and POST /api/printers/sync-filament', async () => {
    installSpoolman([makeSpool(5)]);
    const printer: HAPrinter = {
      brand: 'bambu_lab',
      entity_id: 'sensor.x1c_print_status',
      name: 'X1C',
      state: 'idle',
      prefix: 'x1c',
      device_id: 'printer-dev-1',
      ams_units: [{
        entity_id: 'sensor.x1c_ams_1',
        name: 'AMS 2 Pro',
        ams_number: 1,
        device_id: 'ams-dev-1',
        can_dry: true,
        max_drying_temp: 65,
        trays: [{
          entity_id: TRAY_ENTITY,
          unique_id: TRAY_UNIQUE,
          tray_number: 1,
          tray_uuid: '0000000000000000',
        }],
      }],
      external_spools: [],
    };
    fromConnection.mockResolvedValue(makeHaClient({
      discoverPrinters: vi.fn(async () => [printer]),
    }));

    const events: SpoolUpdateEvent[] = [];
    const unsub = spoolEvents.on(SPOOL_UPDATED, (e) => events.push(e as SpoolUpdateEvent));
    try {
      const startRes = await dryingPost(makeJsonReq('http://localhost/api/printers/drying', 'POST', {
        action: 'start',
        deviceId: 'ams-dev-1',
        temp: 55,
        duration: 4,
        rotateTray: true,
      }));
      expect(startRes.status).toBe(200);

      const stopRes = await dryingPost(makeJsonReq('http://localhost/api/printers/drying', 'POST', {
        action: 'stop',
        deviceId: 'ams-dev-1',
      }));
      expect(stopRes.status).toBe(200);

      const syncRes = await syncFilamentPost(makeJsonReq('http://localhost/api/printers/sync-filament', 'POST', {
        spoolId: 5,
        trayId: TRAY_UNIQUE,
      }));
      expect(syncRes.status).toBe(200);

      expect(events).toHaveLength(3);
      expect(events.every((e) => e.type === 'refresh')).toBe(true);
      expect(events[2]).toMatchObject({ type: 'refresh', spoolId: 5, trayId: TRAY_UNIQUE });
    } finally {
      unsub();
    }
  });

  it('emits silent type "refresh" from POST, PATCH, and DELETE /api/virtual-printers', async () => {
    installSpoolman([]);
    const events: SpoolUpdateEvent[] = [];
    const unsub = spoolEvents.on(SPOOL_UPDATED, (e) => events.push(e as SpoolUpdateEvent));
    try {
      const createRes = await virtualPost(makeJsonReq('http://localhost/api/virtual-printers', 'POST', {
        name: 'Dryer Box',
        slotCount: 2,
        isDryer: true,
      }));
      expect(createRes.status).toBe(200);
      const created = await createRes.json();
      const id = created.virtualPrinter.id as string;

      const patchRes = await virtualPatch(makeJsonReq('http://localhost/api/virtual-printers', 'PATCH', {
        id,
        action: 'addSlot',
      }));
      expect(patchRes.status).toBe(200);

      const deleteRes = await virtualDelete(makeJsonReq('http://localhost/api/virtual-printers', 'DELETE', {
        id,
      }));
      expect(deleteRes.status).toBe(200);

      expect(events).toHaveLength(3);
      expect(events.every((e) => e.type === 'refresh')).toBe(true);
    } finally {
      unsub();
    }
  });
});

describe('M12c webhookTokenRotated in /api/settings', () => {
  it('marks webhook_token_rotated on regenerate_webhook_secret and exposes webhookTokenRotated in GET (external & addon)', async () => {
    const initial = await (await settingsGet()).json();
    expect(initial.webhookTokenRotated).toBe(false);

    const regenRes = await settingsPost(makeJsonReq('http://localhost/api/settings', 'POST', {
      type: 'regenerate_webhook_secret',
    }));
    expect(regenRes.status).toBe(200);

    const afterExternal = await (await settingsGet()).json();
    expect(afterExternal.webhookTokenRotated).toBe(true);
    expect(afterExternal.hasWebhookSecret).toBe(true);

    // Also exposed in add-on mode branch of GET /api/settings.
    isAddonMode.mockReturnValue(true);
    const afterAddon = await (await settingsGet()).json();
    expect(afterAddon.addonMode).toBe(true);
    expect(afterAddon.webhookTokenRotated).toBe(true);

    // Clearing the flag (as /api/automations does) resets GET /api/settings to false.
    await setWebhookTokenRotated(false);
    const clearedAddon = await (await settingsGet()).json();
    expect(clearedAddon.webhookTokenRotated).toBe(false);
  });
});

describe('Per-printer auto-clear opt-out and empty-tray debounce (#118)', () => {
  const P3C_TRAY = 'sensor.p3c_ams_3p_tray_1';
  const P3C_UNIQUE = 'p3c_serial_ams_3p_tray_1';
  const X1C_TRAY = 'sensor.x1c_ams_1_tray_1';
  const X1C_UNIQUE = 'x1c_serial_ams_1_tray_1';

  afterEach(() => {
    clearAllPendingEmptyClears();
    vi.useRealTimers();
  });

  function installTwoPrinterHa(
    liveStates: Record<string, { state: string; attributes: Record<string, unknown> }>,
  ) {
    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: async () => new Map([
        [P3C_TRAY, { uniqueId: P3C_UNIQUE, platform: 'bambu_lab', entryId: 'entry_p3c', printStatusEntityId: 'sensor.p3c_print_status' }],
        [X1C_TRAY, { uniqueId: X1C_UNIQUE, platform: 'bambu_lab', entryId: 'entry_x1c', printStatusEntityId: 'sensor.x1c_print_status' }],
      ]),
      getEntityIdToUniqueIdMap: async () => new Map([
        [P3C_TRAY, P3C_UNIQUE],
        [X1C_TRAY, X1C_UNIQUE],
      ]),
      getState: async (entityId: string) => liveStates[entityId] ?? { state: 'Empty', attributes: { name: 'Empty' } },
      discoverPrinters: async () => [],
    });
  }

  it('disables auto-clear only for opted-out printers while keeping RFID auto-matching active and other printers clearing', async () => {
    await prisma.settings.create({
      data: { key: NEVER_AUTO_CLEAR_PRINTERS_KEY, value: JSON.stringify(['entry_p3c']) },
    });

    const p3cSpool = makeSpool(123, { active_tray: JSON.stringify(P3C_UNIQUE) });
    const rfidSpool = makeSpool(124, { tag: JSON.stringify(SERIAL) });
    const x1cSpool = makeSpool(200, { active_tray: JSON.stringify(X1C_UNIQUE) });
    const { spools } = installSpoolman([p3cSpool, rfidSpool, x1cSpool]);

    installTwoPrinterHa({
      [P3C_TRAY]: { state: 'Empty', attributes: { name: 'Empty' } },
      [X1C_TRAY]: { state: 'Empty', attributes: { name: 'Empty' } },
    });

    // 1. Empty report on opted-out P3C preserves spool #123
    const p3cEmpty = await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    expect(p3cEmpty.status).toBe(200);
    expect(await p3cEmpty.json()).toMatchObject({ status: 'ignored', reason: 'auto_clear_disabled', scope: 'printer' });
    expect(spools.find((s) => s.id === 123)?.extra?.['active_tray']).toBe(JSON.stringify(P3C_UNIQUE));

    // 2. Empty report on non-opted-out X1C still auto-clears spool #200
    const x1cEmpty = await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: X1C_TRAY,
      name: 'Empty',
    }));
    expect(x1cEmpty.status).toBe(200);
    expect(await x1cEmpty.json()).toMatchObject({ status: 'success', action: 'unassigned', spoolId: 200 });
    expect(spools.find((s) => s.id === 200)?.extra?.['active_tray']).toBeFalsy();

    // 3. Loading a recognized Bambu RFID spool into P3C still auto-assigns it independently
    installTwoPrinterHa({
      [P3C_TRAY]: { state: 'PLA', attributes: { name: 'PLA Basic', tray_uuid: SERIAL, empty: false } },
    });
    const p3cRfid = await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'PLA Basic',
      tray_uuid: SERIAL,
    }));
    expect(p3cRfid.status).toBe(200);
    expect(await p3cRfid.json()).toMatchObject({ status: 'success', matchedBy: 'spool_serial' });
    expect(spools.find((s) => s.id === 124)?.extra?.['active_tray']).toBe(JSON.stringify(P3C_UNIQUE));
    expect(spools.find((s) => s.id === 123)?.extra?.['active_tray']).toBeFalsy();
  });

  it('cancels debounced empty-tray clear when a 1-second transient flap reverts to occupied', async () => {
    vi.useFakeTimers();
    await prisma.settings.create({
      data: { key: EMPTY_TRAY_DEBOUNCE_KEY, value: '10' },
    });

    const p3cSpool = makeSpool(123, { active_tray: JSON.stringify(P3C_UNIQUE) });
    const { spools } = installSpoolman([p3cSpool]);
    installTwoPrinterHa({
      [P3C_TRAY]: { state: 'Empty', attributes: { name: 'Empty' } },
    });

    // Empty event schedules debounce without immediately clearing
    const emptyRes = await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toMatchObject({ status: 'pending', action: 'debounce_scheduled', spoolId: 123, debounceSeconds: 10 });
    expect(getPendingEmptyClearCount()).toBe(1);
    expect(spools.find((s) => s.id === 123)?.extra?.['active_tray']).toBe(JSON.stringify(P3C_UNIQUE));

    // 1 second later, filament reappears -> cancels debounce!
    vi.advanceTimersByTime(1_000);
    const occupiedRes = await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Generic PLA',
      material: 'PLA',
    }));
    expect(occupiedRes.status).toBe(200);
    expect(getPendingEmptyClearCount()).toBe(0);

    // Advance well past the debounce window -> spool #123 is still assigned
    await vi.advanceTimersByTimeAsync(15_000);
    expect(spools.find((s) => s.id === 123)?.extra?.['active_tray']).toBe(JSON.stringify(P3C_UNIQUE));
  });

  it('unassigns after debounce when tray remains empty and printer is idle, but skips if printer starts printing or user manually reassigns', async () => {
    vi.useFakeTimers();
    await prisma.settings.create({
      data: { key: EMPTY_TRAY_DEBOUNCE_KEY, value: '5' },
    });

    const p3cSpool = makeSpool(123, { active_tray: JSON.stringify(P3C_UNIQUE) });
    const manualSpool = makeSpool(125);
    const { spools } = installSpoolman([p3cSpool, manualSpool]);
    const liveStates: Record<string, { state: string; attributes: Record<string, unknown> }> = {
      [P3C_TRAY]: { state: 'Empty', attributes: { name: 'Empty' } },
      'sensor.p3c_print_status': { state: 'idle', attributes: {} },
    };
    installTwoPrinterHa(liveStates);

    // Case A: printer starts printing during debounce -> assignment preserved
    await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    liveStates['sensor.p3c_print_status'] = { state: 'running', attributes: {} };
    await vi.advanceTimersByTimeAsync(5_500);
    expect(spools.find((s) => s.id === 123)?.extra?.['active_tray']).toBe(JSON.stringify(P3C_UNIQUE));

    // Case B: manual assignment via POST /api/spools cancels pending debounce
    liveStates['sensor.p3c_print_status'] = { state: 'idle', attributes: {} };
    await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    expect(getPendingEmptyClearCount()).toBe(1);
    const manualAssign = await spoolsPost(makeJsonReq('http://localhost/api/spools', 'POST', {
      spoolId: 125,
      trayId: P3C_UNIQUE,
    }));
    expect(manualAssign.status).toBe(200);
    expect(getPendingEmptyClearCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(spools.find((s) => s.id === 125)?.extra?.['active_tray']).toBe(JSON.stringify(P3C_UNIQUE));

    // Case C: tray stays genuinely empty and idle for the full 5s -> unassigns spool #125
    const events: SpoolUpdateEvent[] = [];
    const unsub = spoolEvents.on(SPOOL_UPDATED, (e) => events.push(e as SpoolUpdateEvent));
    try {
      await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
        event: 'tray_change',
        tray_entity_id: P3C_TRAY,
        name: 'Empty',
      }));
      await vi.advanceTimersByTimeAsync(5_500);
      expect(spools.find((s) => s.id === 125)?.extra?.['active_tray']).toBeFalsy();
      expect(events.some((e) => e.type === 'unassign' && e.spoolId === 125)).toBe(true);
    } finally {
      unsub();
    }
  });

  it('validates and round-trips never_auto_clear_printers and empty_tray_debounce_seconds in /api/settings', async () => {
    const badIds = await settingsPost(makeJsonReq('http://localhost/api/settings', 'POST', {
      type: NEVER_AUTO_CLEAR_PRINTERS_KEY,
      entryIds: ['../bad'],
    }));
    expect(badIds.status).toBe(400);

    const badDebounce = await settingsPost(makeJsonReq('http://localhost/api/settings', 'POST', {
      type: EMPTY_TRAY_DEBOUNCE_KEY,
      seconds: 301,
    }));
    expect(badDebounce.status).toBe(400);

    const badFloat = await settingsPost(makeJsonReq('http://localhost/api/settings', 'POST', {
      type: EMPTY_TRAY_DEBOUNCE_KEY,
      seconds: 5.5,
    }));
    expect(badFloat.status).toBe(400);

    const savePrinters = await settingsPost(makeJsonReq('http://localhost/api/settings', 'POST', {
      type: NEVER_AUTO_CLEAR_PRINTERS_KEY,
      entryIds: ['entry_p3c', 'entry_p3c'],
    }));
    expect(savePrinters.status).toBe(200);
    expect(await savePrinters.json()).toEqual({ success: true, neverAutoClearPrinters: ['entry_p3c'] });

    const saveDebounce = await settingsPost(makeJsonReq('http://localhost/api/settings', 'POST', {
      type: EMPTY_TRAY_DEBOUNCE_KEY,
      seconds: 15,
    }));
    expect(saveDebounce.status).toBe(200);

    const ext = await (await settingsGet()).json();
    expect(ext.neverAutoClearPrinters).toEqual(['entry_p3c']);
    expect(ext.emptyTrayDebounceSeconds).toBe(15);

    isAddonMode.mockReturnValue(true);
    const addon = await (await settingsGet()).json();
    expect(addon.neverAutoClearPrinters).toEqual(['entry_p3c']);
    expect(addon.emptyTrayDebounceSeconds).toBe(15);
  });

  it('fails safe when per-printer opt-outs exist but HA entity registry lookup fails', async () => {
    await prisma.settings.create({
      data: { key: NEVER_AUTO_CLEAR_PRINTERS_KEY, value: JSON.stringify(['entry_p3c']) },
    });

    const p3cSpool = makeSpool(123, { active_tray: JSON.stringify(P3C_TRAY) });
    const { spools } = installSpoolman([p3cSpool]);

    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: vi.fn().mockRejectedValue(new Error('WS temporarily down')),
      getEntityIdToUniqueIdMap: vi.fn().mockRejectedValue(new Error('WS temporarily down')),
      getState: vi.fn().mockResolvedValue({ state: 'Empty', attributes: { name: 'Empty' } }),
      discoverPrinters: vi.fn().mockResolvedValue([]),
    });

    const res = await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: 'ignored',
      reason: 'printer_identity_unknown',
      scope: 'unknown_printer',
    });
    expect(spools.find((s) => s.id === 123)?.extra?.['active_tray']).toBe(JSON.stringify(P3C_TRAY));
  });

  it('aborts an already-running debounced clear if a non-RFID occupied webhook arrives mid-await', async () => {
    vi.useFakeTimers();
    await prisma.settings.create({
      data: { key: EMPTY_TRAY_DEBOUNCE_KEY, value: '5' },
    });

    const p3cSpool = makeSpool(123, { active_tray: JSON.stringify(P3C_UNIQUE) });
    const { spools } = installSpoolman([p3cSpool]);

    let releaseStateCheck!: () => void;
    const stateCheckBlocked = new Promise<void>((resolve) => { releaseStateCheck = resolve; });
    let stateCalls = 0;

    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: async () => new Map([
        [P3C_TRAY, { uniqueId: P3C_UNIQUE, platform: 'bambu_lab', entryId: 'entry_p3c', printStatusEntityId: 'sensor.p3c_print_status', printStatusEntityIds: ['sensor.p3c_print_status'] }],
      ]),
      getEntityIdToUniqueIdMap: async () => new Map([[P3C_TRAY, P3C_UNIQUE]]),
      getState: async (entityId: string) => {
        if (entityId === P3C_TRAY) {
          stateCalls++;
          if (stateCalls === 1) {
            await stateCheckBlocked;
          }
          return { state: 'Empty', attributes: { name: 'Empty' } };
        }
        return { state: 'idle', attributes: {} };
      },
      discoverPrinters: async () => [],
    });

    // Schedule debounced clear
    await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));

    // Fire the timer so the debounced task enters getState(P3C_TRAY) and suspends
    vi.advanceTimersByTime(5_000);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // While the debounced task is mid-await, a non-RFID occupied webhook arrives
    const occupied = await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Generic PETG',
      material: 'PETG',
    }));
    expect(occupied.status).toBe(200);

    // Release the suspended debounced task — its isCurrent() check must abort before unassigning
    releaseStateCheck();
    await vi.advanceTimersByTimeAsync(100);
    expect(spools.find((s) => s.id === 123)?.extra?.['active_tray']).toBe(JSON.stringify(P3C_UNIQUE));
  });

  it('checks all versioned print_status candidates and fails safe when none are readable during debounce', async () => {
    vi.useFakeTimers();
    await prisma.settings.create({
      data: { key: EMPTY_TRAY_DEBOUNCE_KEY, value: '5' },
    });

    const p3cSpool = makeSpool(123, { active_tray: JSON.stringify(P3C_UNIQUE) });
    const { spools } = installSpoolman([p3cSpool]);

    const liveStates: Record<string, { state: string; attributes: Record<string, unknown> }> = {
      [P3C_TRAY]: { state: 'Empty', attributes: { name: 'Empty' } },
      'sensor.p3c_print_status': { state: 'unavailable', attributes: {} },
      'sensor.p3c_print_status_2': { state: 'running', attributes: {} },
    };

    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: async () => new Map([
        [P3C_TRAY, {
          uniqueId: P3C_UNIQUE,
          platform: 'bambu_lab',
          entryId: 'entry_p3c',
          printStatusEntityId: 'sensor.p3c_print_status',
          printStatusEntityIds: ['sensor.p3c_print_status', 'sensor.p3c_print_status_2'],
        }],
      ]),
      getEntityIdToUniqueIdMap: async () => new Map([[P3C_TRAY, P3C_UNIQUE]]),
      getState: async (entityId: string) => liveStates[entityId] ?? { state: 'unavailable', attributes: {} },
      discoverPrinters: async () => [],
    });

    // Case 1: base print_status is unavailable, _2 is running -> assignment kept
    await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    await vi.advanceTimersByTimeAsync(5_500);
    expect(spools.find((s) => s.id === 123)?.extra?.['active_tray']).toBe(JSON.stringify(P3C_UNIQUE));

    // Case 2: BOTH print_status entities are unavailable -> fail safe, assignment kept
    liveStates['sensor.p3c_print_status_2'] = { state: 'unavailable', attributes: {} };
    await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    await vi.advanceTimersByTimeAsync(5_500);
    expect(spools.find((s) => s.id === 123)?.extra?.['active_tray']).toBe(JSON.stringify(P3C_UNIQUE));
  });

  it('does not let a phantom serial report cancel a pending debounced empty-tray clear', async () => {
    vi.useFakeTimers();
    await prisma.settings.create({
      data: { key: EMPTY_TRAY_DEBOUNCE_KEY, value: '10' },
    });

    const p3cSpool = makeSpool(123, { active_tray: JSON.stringify(P3C_UNIQUE) });
    const { spools } = installSpoolman([p3cSpool]);
    installTwoPrinterHa({
      [P3C_TRAY]: { state: 'Empty', attributes: { name: 'Empty', empty: true } },
      'sensor.p3c_print_status': { state: 'idle', attributes: {} },
    });

    await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    expect(getPendingEmptyClearCount()).toBe(1);

    // Phantom serial webhook arrives while live HA still reports the slot as empty
    const phantom = await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Bambu PLA Basic',
      tray_uuid: SERIAL,
    }));
    expect(phantom.status).toBe(200);
    expect(await phantom.json()).toMatchObject({ status: 'ignored', reason: 'phantom_serial' });
    // Debounce timer must STILL be pending and unassign once elapsed
    expect(getPendingEmptyClearCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(10_500);
    expect(spools.find((s) => s.id === 123)?.extra?.['active_tray']).toBeFalsy();
  });

  it('does not let an in-flight debounced clear wipe a spool concurrently moved to another tray, and cancels timers on RFID move and manual unassign', async () => {
    vi.useFakeTimers();
    await prisma.settings.createMany({
      data: [
        { key: EMPTY_TRAY_DEBOUNCE_KEY, value: '5' },
        { key: 'sync_spoolman_location', value: 'true' },
      ],
    });

    const p3cSpool = makeSpool(
      123,
      { active_tray: JSON.stringify(P3C_UNIQUE), tag: JSON.stringify(SERIAL) },
      { location: 'P3C - AMS 3P Tray 1' },
    );
    const { spools } = installSpoolman([p3cSpool]);

    let releaseDiscovery!: () => void;
    const discoveryBlocked = new Promise<void>((resolve) => { releaseDiscovery = resolve; });
    let markDiscoveryEntered!: () => void;
    const discoveryEntered = new Promise<void>((resolve) => { markDiscoveryEntered = resolve; });
    let discoveryCalls = 0;

    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: async () => new Map([
        [P3C_TRAY, { uniqueId: P3C_UNIQUE, platform: 'bambu_lab', entryId: 'entry_p3c', printStatusEntityId: 'sensor.p3c_print_status', printStatusEntityIds: ['sensor.p3c_print_status'] }],
        [X1C_TRAY, { uniqueId: X1C_UNIQUE, platform: 'bambu_lab', entryId: 'entry_x1c', printStatusEntityId: 'sensor.x1c_print_status', printStatusEntityIds: ['sensor.x1c_print_status'] }],
      ]),
      getEntityIdToUniqueIdMap: async () => new Map([
        [P3C_TRAY, P3C_UNIQUE],
        [X1C_TRAY, X1C_UNIQUE],
      ]),
      getState: async (entityId: string) => {
        if (entityId === P3C_TRAY) return { state: 'Empty', attributes: { name: 'Empty' } };
        if (entityId === X1C_TRAY) return { state: 'PLA', attributes: { name: 'PLA Basic', tray_uuid: SERIAL, empty: false } };
        return { state: 'idle', attributes: {} };
      },
      discoverPrinters: async () => {
        discoveryCalls++;
        if (discoveryCalls === 1) {
          markDiscoveryEntered();
          await discoveryBlocked;
        }
        return [
          {
            brand: 'bambu_lab',
            entity_id: 'sensor.p3c_print_status',
            name: 'P3C',
            state: 'idle',
            prefix: 'p3c',
            ams_units: [{ entity_id: 'sensor.p3c_ams_3p', name: 'AMS 3P', ams_number: 34, trays: [{ entity_id: P3C_TRAY, unique_id: P3C_UNIQUE, tray_number: 1 }] }],
            external_spools: [],
          },
          {
            brand: 'bambu_lab',
            entity_id: 'sensor.x1c_print_status',
            name: 'X1C',
            state: 'idle',
            prefix: 'x1c',
            ams_units: [{ entity_id: 'sensor.x1c_ams_1', name: 'AMS 1', ams_number: 1, trays: [{ entity_id: X1C_TRAY, unique_id: X1C_UNIQUE, tray_number: 1 }] }],
            external_spools: [],
          },
        ] as HAPrinter[];
      },
    });

    // 1. Schedule Tray A debounce, fire timer so unassignSpoolFromTrayIfOnTray suspends inside lazy location-sync discovery
    await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    vi.advanceTimersByTime(5_000);
    await discoveryEntered;
    expect(discoveryCalls).toBe(1);

    // Move spool #123 to Tray B via POST /api/spools while Tray A's debounced clear is mid-location-lookup
    const moveRes = await spoolsPost(makeJsonReq('http://localhost/api/spools', 'POST', {
      spoolId: 123,
      trayId: X1C_UNIQUE,
    }));
    expect(moveRes.status).toBe(200);
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(X1C_UNIQUE));

    // Release Tray A's suspended discovery — it must NOT wipe spool #123's new Tray B assignment
    releaseDiscovery();
    await vi.advanceTimersByTimeAsync(100);
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(X1C_UNIQUE));

    // 2. Schedule Tray B debounce, then RFID auto-assign spool #123 back to Tray A -> cancels Tray B timer
    await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: X1C_TRAY,
      name: 'Empty',
    }));
    expect(getPendingEmptyClearCount()).toBe(1);
    // Point live HA state for P3C_TRAY to occupied with SERIAL so RFID auto-assign succeeds
    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: async () => new Map([
        [P3C_TRAY, { uniqueId: P3C_UNIQUE, platform: 'bambu_lab', entryId: 'entry_p3c', printStatusEntityId: 'sensor.p3c_print_status', printStatusEntityIds: ['sensor.p3c_print_status'] }],
        [X1C_TRAY, { uniqueId: X1C_UNIQUE, platform: 'bambu_lab', entryId: 'entry_x1c', printStatusEntityId: 'sensor.x1c_print_status', printStatusEntityIds: ['sensor.x1c_print_status'] }],
      ]),
      getEntityIdToUniqueIdMap: async () => new Map([[P3C_TRAY, P3C_UNIQUE], [X1C_TRAY, X1C_UNIQUE]]),
      getState: async () => ({ state: 'PLA', attributes: { name: 'PLA Basic', tray_uuid: SERIAL, empty: false } }),
      discoverPrinters: async () => [],
    });
    const rfidMove = await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'PLA Basic',
      tray_uuid: SERIAL,
    }));
    expect(rfidMove.status).toBe(200);
    expect(getPendingEmptyClearCount()).toBe(0);
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(P3C_UNIQUE));

    // 3. Schedule Tray A debounce, then manual DELETE /api/spools -> cancels Tray A timer
    await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    expect(getPendingEmptyClearCount()).toBe(1);
    const delRes = await spoolsDelete(makeJsonReq('http://localhost/api/spools', 'DELETE', {
      spoolId: 123,
    }));
    expect(delRes.status).toBe(200);
    expect(getPendingEmptyClearCount()).toBe(0);
  });

  it('fails safe on active-print check when HA entity registry is unavailable during debounce, and skips logging when cancelled mid-reject', async () => {
    vi.useFakeTimers();
    await prisma.settings.create({
      data: { key: EMPTY_TRAY_DEBOUNCE_KEY, value: '5' },
    });

    const p3cSpool = makeSpool(123, { active_tray: JSON.stringify(P3C_TRAY) });
    const { spools } = installSpoolman([p3cSpool]);

    // Case 1: WS registry fails both at schedule time and inside debounced callback (never_auto_clear_printers is empty)
    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: vi.fn().mockRejectedValue(new Error('WS down')),
      getEntityIdToUniqueIdMap: vi.fn().mockRejectedValue(new Error('WS down')),
      getState: vi.fn().mockResolvedValue({ state: 'Empty', attributes: { name: 'Empty' } }),
      discoverPrinters: vi.fn().mockResolvedValue([]),
    });

    await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    await vi.advanceTimersByTimeAsync(5_500);
    expect(spools.find((s) => s.id === 123)?.extra?.['active_tray']).toBe(JSON.stringify(P3C_TRAY));
    const logs = await prisma.activityLog.findMany();
    expect(logs.some((l) => l.details?.includes('print_status_unavailable'))).toBe(true);

    // Case 2: Cancelled in-flight task whose getState() rejects must not log spurious ha_unreachable
    await prisma.activityLog.deleteMany();
    let rejectState!: (err: Error) => void;
    let markStateEntered!: () => void;
    const stateEntered = new Promise<void>((resolve) => { markStateEntered = resolve; });
    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: async () => new Map([
        [P3C_TRAY, { uniqueId: P3C_UNIQUE, platform: 'bambu_lab', entryId: 'entry_p3c', printStatusEntityId: 'sensor.p3c_print_status', printStatusEntityIds: ['sensor.p3c_print_status'] }],
      ]),
      getEntityIdToUniqueIdMap: async () => new Map([[P3C_TRAY, P3C_UNIQUE]]),
      getState: () => {
        markStateEntered();
        return new Promise<never>((_, reject) => { rejectState = reject; });
      },
      discoverPrinters: async () => [],
    });

    await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    vi.advanceTimersByTime(5_000);
    await stateEntered;

    clearAllPendingEmptyClears();
    rejectState(new Error('HA socket closed'));
    await vi.advanceTimersByTimeAsync(50);
    const afterCancelLogs = await prisma.activityLog.findMany();
    expect(afterCancelLogs.some((l) => l.details?.includes('ha_unreachable'))).toBe(false);

    // Case 3: Cancelled in-flight task whose print_status getState() rejects must not log spurious print_status_unavailable
    await prisma.activityLog.deleteMany();
    let rejectPrintStatus!: (err: Error) => void;
    let markPrintStatusEntered!: () => void;
    const printStatusEntered = new Promise<void>((resolve) => { markPrintStatusEntered = resolve; });
    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: async () => new Map([
        [P3C_TRAY, { uniqueId: P3C_UNIQUE, platform: 'bambu_lab', entryId: 'entry_p3c', printStatusEntityId: 'sensor.p3c_print_status', printStatusEntityIds: ['sensor.p3c_print_status'] }],
      ]),
      getEntityIdToUniqueIdMap: async () => new Map([[P3C_TRAY, P3C_UNIQUE]]),
      getState: (entityId: string) => {
        if (entityId === P3C_TRAY) {
          return Promise.resolve({ state: 'Empty', attributes: { name: 'Empty' } });
        }
        markPrintStatusEntered();
        return new Promise<never>((_, reject) => { rejectPrintStatus = reject; });
      },
      discoverPrinters: async () => [],
    });

    await webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    vi.advanceTimersByTime(5_000);
    await printStatusEntered;

    clearAllPendingEmptyClears();
    rejectPrintStatus(new Error('HA socket closed'));
    await vi.advanceTimersByTimeAsync(50);
    const afterStatusCancelLogs = await prisma.activityLog.findMany();
    expect(afterStatusCancelLogs.some((l) => l.details?.includes('print_status_unavailable'))).toBe(false);
  });

  it('guards immediate empty-tray clear (debounceSeconds=0) against wiping a spool concurrently moved to another tray', async () => {
    const p3cSpool = makeSpool(123, { active_tray: JSON.stringify(P3C_UNIQUE) });
    const { spools } = installSpoolman([p3cSpool]);

    let releaseState!: () => void;
    const stateBlocked = new Promise<void>((resolve) => { releaseState = resolve; });
    let markStateEntered!: () => void;
    const stateEntered = new Promise<void>((resolve) => { markStateEntered = resolve; });

    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: async () => new Map([
        [P3C_TRAY, { uniqueId: P3C_UNIQUE, platform: 'bambu_lab', entryId: 'entry_p3c', printStatusEntityId: 'sensor.p3c_print_status', printStatusEntityIds: ['sensor.p3c_print_status'] }],
        [X1C_TRAY, { uniqueId: X1C_UNIQUE, platform: 'bambu_lab', entryId: 'entry_x1c', printStatusEntityId: 'sensor.x1c_print_status', printStatusEntityIds: ['sensor.x1c_print_status'] }],
      ]),
      getEntityIdToUniqueIdMap: async () => new Map([
        [P3C_TRAY, P3C_UNIQUE],
        [X1C_TRAY, X1C_UNIQUE],
      ]),
      getState: async () => {
        markStateEntered();
        await stateBlocked;
        return { state: 'Empty', attributes: { name: 'Empty' } };
      },
      discoverPrinters: async () => [],
    });

    // Tray A immediate empty webhook suspends inside HA live state confirmation
    const emptyPromise = webhookPost(makeJsonReq('http://localhost/api/webhook', 'POST', {
      event: 'tray_change',
      tray_entity_id: P3C_TRAY,
      name: 'Empty',
    }));
    await stateEntered;

    // Concurrently move spool #123 to Tray B via POST /api/spools
    const moveRes = await spoolsPost(makeJsonReq('http://localhost/api/spools', 'POST', {
      spoolId: 123,
      trayId: X1C_UNIQUE,
    }));
    expect(moveRes.status).toBe(200);
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(X1C_UNIQUE));

    // Release Tray A's immediate empty webhook — it must detect the move and leave Tray B intact
    releaseState();
    const emptyRes = await emptyPromise;
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toMatchObject({ status: 'ignored', reason: 'spool_moved_or_unassigned' });
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(X1C_UNIQUE));
  });
});

describe('Creality K2 CFS auto-clear when empty slot reports HA state unknown (#123)', () => {
  const K2_TRAY = 'sensor.k2_cfs_box_1_slot_1_filament';
  const K2_UNIQUE = 'k2_serial_cfs_box_1_slot_1_filament';
  const K2_STATUS = 'sensor.k2_print_status';

  const LIVE_EMPTY_CFS_STATE = {
    entity_id: K2_TRAY,
    state: 'unknown',
    attributes: {
      state: 0,
      vendor: '',
      type: '',
      name: '',
      rfid: '',
      color_hex: '',
      spool_key: null,
      box_id: 1,
      slot_id: 0,
    },
  };

  afterEach(() => {
    clearAllPendingEmptyClears();
    vi.useRealTimers();
  });

  function installCrealityHa(
    liveStates: Record<string, { state: string; attributes: Record<string, unknown> }>,
  ) {
    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: async () => new Map([
        [K2_TRAY, {
          uniqueId: K2_UNIQUE,
          platform: 'ha_creality_ws',
          entryId: 'entry_k2',
          printStatusEntityId: K2_STATUS,
          printStatusEntityIds: [K2_STATUS],
        }],
      ]),
      getEntityIdToUniqueIdMap: async () => new Map([[K2_TRAY, K2_UNIQUE]]),
      getState: async (entityId: string) => liveStates[entityId] ?? { state: 'idle', attributes: {} },
      discoverPrinters: async () => [],
    });
  }

  it('auto-clears immediately (debounce=0) when live Creality CFS slot has state unknown and attributes.state 0', async () => {
    const k2Spool = makeSpool(301, { active_tray: JSON.stringify(K2_UNIQUE) });
    const { spools } = installSpoolman([k2Spool]);
    installCrealityHa({
      [K2_TRAY]: LIVE_EMPTY_CFS_STATE,
      [K2_STATUS]: { state: 'idle', attributes: {} },
    });

    const events: SpoolUpdateEvent[] = [];
    const unsub = spoolEvents.on(SPOOL_UPDATED, (e) => events.push(e as SpoolUpdateEvent));
    try {
      const res = await webhookPost(makeWebhookReq({
        event: 'tray_change',
        tray_entity_id: K2_TRAY,
        tray_uuid: '',
        name: '',
        material: '',
        color: '',
        current_print_state: 'idle',
      }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'success', action: 'unassigned', spoolId: 301 });
      expect(spools[0].extra.active_tray).toBeUndefined();
      expect(events.some((e) => e.type === 'unassign' && e.spoolId === 301)).toBe(true);
    } finally {
      unsub();
    }
  });

  it('preserves assignment when Creality printer is offline (state unknown with empty attributes) or unavailable', async () => {
    const k2Spool = makeSpool(302, { active_tray: JSON.stringify(K2_UNIQUE) });
    const { spools } = installSpoolman([k2Spool]);

    // Case 1: offline/zeroed printer returns {} attributes
    installCrealityHa({
      [K2_TRAY]: { state: 'unknown', attributes: {} },
      [K2_STATUS]: { state: 'idle', attributes: {} },
    });
    const offlineRes = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: K2_TRAY,
      tray_uuid: '',
      name: '',
      material: '',
      color: '',
      current_print_state: 'idle',
    }));
    expect(offlineRes.status).toBe(200);
    expect(await offlineRes.json()).toMatchObject({ status: 'ignored', reason: 'tray_no_longer_empty' });
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(K2_UNIQUE));

    // Case 2: entity unavailable even with stale attributes.state === 0
    installCrealityHa({
      [K2_TRAY]: { state: 'unavailable', attributes: { state: 0, name: '', type: '', vendor: '' } },
      [K2_STATUS]: { state: 'idle', attributes: {} },
    });
    const unavailRes = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: K2_TRAY,
      tray_uuid: '',
      name: '',
      material: '',
      color: '',
      current_print_state: 'idle',
    }));
    expect(unavailRes.status).toBe(200);
    expect(await unavailRes.json()).toMatchObject({ status: 'ignored', reason: 'tray_no_longer_empty' });
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(K2_UNIQUE));
  });

  it('auto-clears after debounce when Creality CFS slot stays live-empty, and preserves assignment if printer goes offline during debounce', async () => {
    vi.useFakeTimers();
    await prisma.settings.create({
      data: { key: EMPTY_TRAY_DEBOUNCE_KEY, value: '5' },
    });

    const k2Spool = makeSpool(303, { active_tray: JSON.stringify(K2_UNIQUE) });
    const { spools } = installSpoolman([k2Spool]);
    const liveStates: Record<string, { state: string; attributes: Record<string, unknown> }> = {
      [K2_TRAY]: LIVE_EMPTY_CFS_STATE,
      [K2_STATUS]: { state: 'idle', attributes: {} },
    };
    installCrealityHa(liveStates);

    // Case 1: printer goes offline during debounce -> attributes become {} -> assignment kept
    const first = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: K2_TRAY,
      tray_uuid: '',
      name: '',
      material: '',
      color: '',
      current_print_state: 'idle',
    }));
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: 'pending', action: 'debounce_scheduled', spoolId: 303 });
    liveStates[K2_TRAY] = { state: 'unknown', attributes: {} };
    await vi.advanceTimersByTimeAsync(5_500);
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(K2_UNIQUE));

    // Case 2: slot stays live-empty (state unknown + attributes.state 0) -> unassigned after debounce
    liveStates[K2_TRAY] = LIVE_EMPTY_CFS_STATE;
    const second = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: K2_TRAY,
      tray_uuid: '',
      name: '',
      material: '',
      color: '',
      current_print_state: 'idle',
    }));
    expect(second.status).toBe(200);
    await vi.advanceTimersByTimeAsync(5_500);
    expect(spools[0].extra.active_tray).toBeUndefined();
  });

  it('cancels a pending Creality debounce immediately when a generic filament (blank name, non-empty material) is loaded', async () => {
    vi.useFakeTimers();
    await prisma.settings.create({
      data: { key: EMPTY_TRAY_DEBOUNCE_KEY, value: '10' },
    });

    const k2Spool = makeSpool(304, { active_tray: JSON.stringify(K2_UNIQUE) });
    const { spools } = installSpoolman([k2Spool]);
    installCrealityHa({
      [K2_TRAY]: LIVE_EMPTY_CFS_STATE,
      [K2_STATUS]: { state: 'idle', attributes: {} },
    });

    await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: K2_TRAY,
      tray_uuid: '',
      name: '',
      material: '',
      color: '',
      current_print_state: 'idle',
    }));
    expect(getPendingEmptyClearCount()).toBe(1);

    // Generic filament inserted: blank name, type="PLA"
    const occupied = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: K2_TRAY,
      tray_uuid: '',
      name: '',
      material: 'PLA',
      color: '#0ffffff',
      current_print_state: 'idle',
    }));
    expect(occupied.status).toBe(200);
    expect(getPendingEmptyClearCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(11_000);
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(K2_UNIQUE));
  });

  it('handles Creality CFS empty and loaded generic slots safely even when entity registry lookup fails (platform undefined)', async () => {
    const emptySpool = makeSpool(305, { active_tray: JSON.stringify(K2_TRAY) });
    const { spools } = installSpoolman([emptySpool]);

    // Case 1: registry down + slot is loaded generic filament (blank name, type PLA, state 1) -> must NOT clear
    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: vi.fn().mockRejectedValue(new Error('WS down')),
      getEntityIdToUniqueIdMap: vi.fn().mockRejectedValue(new Error('WS down')),
      getState: vi.fn().mockResolvedValue({
        entity_id: K2_TRAY,
        state: 'PLA',
        attributes: { state: 1, name: '', type: 'PLA', vendor: '', box_id: 1, slot_id: 0 },
      }),
      discoverPrinters: vi.fn().mockResolvedValue([]),
    });

    const loadedRes = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: K2_TRAY,
      tray_uuid: '',
      name: '',
      material: '',
      color: '',
      current_print_state: 'idle',
    }));
    expect(loadedRes.status).toBe(200);
    expect(await loadedRes.json()).toMatchObject({ status: 'ignored', reason: 'tray_no_longer_empty' });
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(K2_TRAY));

    // Case 2: registry down + slot is genuinely live-empty -> attribute-key fallback clears it
    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: vi.fn().mockRejectedValue(new Error('WS down')),
      getEntityIdToUniqueIdMap: vi.fn().mockRejectedValue(new Error('WS down')),
      getState: vi.fn().mockResolvedValue(LIVE_EMPTY_CFS_STATE),
      discoverPrinters: vi.fn().mockResolvedValue([]),
    });

    const emptyRes = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: K2_TRAY,
      tray_uuid: '',
      name: '',
      material: '',
      color: '',
      current_print_state: 'idle',
    }));
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toMatchObject({ status: 'success', action: 'unassigned', spoolId: 305 });
    expect(spools[0].extra.active_tray).toBeUndefined();
  });

  it('auto-clears Creality cfs_external_filament and respects per-printer opt-out and active-print guard', async () => {
    const K2_EXT = 'sensor.k2_cfs_external_filament';
    const K2_EXT_UNIQUE = 'k2_serial_cfs_external_filament';
    const extSpool = makeSpool(306, { active_tray: JSON.stringify(K2_EXT_UNIQUE) });
    const { spools } = installSpoolman([extSpool]);

    fromConnection.mockResolvedValue({
      getTrayEntityRegistry: async () => new Map([
        [K2_EXT, {
          uniqueId: K2_EXT_UNIQUE,
          platform: 'ha_creality_ws',
          entryId: 'entry_k2',
          printStatusEntityId: K2_STATUS,
          printStatusEntityIds: [K2_STATUS],
        }],
      ]),
      getEntityIdToUniqueIdMap: async () => new Map([[K2_EXT, K2_EXT_UNIQUE]]),
      getState: async (entityId: string) => entityId === K2_EXT
        ? { ...LIVE_EMPTY_CFS_STATE, entity_id: K2_EXT }
        : { state: 'idle', attributes: {} },
      discoverPrinters: async () => [],
    });

    // Active print preserves assignment
    const activeRes = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: K2_EXT,
      tray_uuid: '',
      name: '',
      material: '',
      color: '',
      current_print_state: 'printing',
    }));
    expect(activeRes.status).toBe(200);
    expect(await activeRes.json()).toMatchObject({ status: 'ignored', reason: 'active_print_empty_tray' });
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(K2_EXT_UNIQUE));

    // Per-printer opt-out preserves assignment
    await prisma.settings.create({
      data: { key: NEVER_AUTO_CLEAR_PRINTERS_KEY, value: JSON.stringify(['entry_k2']) },
    });
    const optOutRes = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: K2_EXT,
      tray_uuid: '',
      name: '',
      material: '',
      color: '',
      current_print_state: 'idle',
    }));
    expect(optOutRes.status).toBe(200);
    expect(await optOutRes.json()).toMatchObject({ status: 'ignored', reason: 'auto_clear_disabled', scope: 'printer' });
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(K2_EXT_UNIQUE));

    // Once opt-out is removed and printer is idle, external slot clears
    await prisma.settings.deleteMany({ where: { key: NEVER_AUTO_CLEAR_PRINTERS_KEY } });
    const clearRes = await webhookPost(makeWebhookReq({
      event: 'tray_change',
      tray_entity_id: K2_EXT,
      tray_uuid: '',
      name: '',
      material: '',
      color: '',
      current_print_state: 'idle',
    }));
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toMatchObject({ status: 'success', action: 'unassigned', spoolId: 306 });
    expect(spools[0].extra.active_tray).toBeUndefined();
  });
});
