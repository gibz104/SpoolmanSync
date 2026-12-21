import './usage/test-fixtures';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import prisma from '@/lib/db';
import type { HAPrinter, HATray } from './api/homeassistant';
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
  scheduleEmptyTrayClear,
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

// Exercise the production tracker lifecycle without opening a real HA socket.
vi.mock('@/lib/usage/entities', async importOriginal => {
  const original = await importOriginal<typeof import('./usage/entities')>();
  const { FakeHA } = await import('./usage/test-fixtures');
  return {
    ...original,
    EntitySubscription: vi.fn(function (options: import('./usage/entities').SubscriptionOptions) {
      return new FakeHA().source(options.onChange, options.onStatus);
    }),
  };
});

const { startUsageTracker, usageTracker, reconnectUsageTracker } = await import('@/lib/usage/tracker');
const { processGlobal } = await import('@/lib/process-global');
const { GET: printersGet } = await import('@/app/api/printers/route');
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
  options: { version?: string; failFields?: boolean; failOnce?: 'filament' | 'filament_response' | 'spool' | 'spool_response' | 'assignment' } = {},
) {
  const version = options.version ?? '0.27.1';
  let failOnce = options.failOnce;
  const fail = (operation: typeof failOnce) => {
    if (failOnce !== operation) return false;
    failOnce = undefined;
    return true;
  };
  const isLegacyFullExtra = version.startsWith('0.21.');
  const spools = structuredClone(initialSpools);
  const patches: RecordedPatch[] = [];
  const filaments = initialSpools.map(s => structuredClone(s.filament));
  const creations: Record<string, unknown>[] = [];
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
        if ((body.extra as Record<string, unknown> | undefined)?.active_tray && fail('assignment')) {
          return new Response('Unavailable', { status: 503 });
        }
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

    if (url.endsWith('/filament')) {
      if (method === 'POST') {
        const body = JSON.parse(String(opts.body));
        if (fail('filament')) return new Response('Unavailable', { status: 503 });
        const filament = { ...makeSpool(99).filament, vendor: null, color_hex: null, ...body, id: 200 + filaments.length };
        filaments.push(filament);
        if (fail('filament_response')) throw new TypeError('fetch failed');
        return json(filament);
      }
      return json(filaments);
    }

    if (/\/spool(\?.*)?$/.test(url)) {
      if (method === 'POST') {
        const body = JSON.parse(String(opts.body));
        if (fail('spool')) return new Response('Unavailable', { status: 503 });
        creations.push(body);
        const filament = filaments.find(f => f.id === body.filament_id)!;
        const spool = makeSpool(100 + spools.length, body.extra, {
          filament, initial_weight: body.initial_weight,
          remaining_weight: body.remaining_weight ?? body.initial_weight,
          used_weight: body.initial_weight - (body.remaining_weight ?? body.initial_weight),
        });
        spools.push(spool);
        if (fail('spool_response')) throw new TypeError('fetch failed');
        return json(spool);
      }
      return json(structuredClone(url.includes('allow_archived=true') ? spools : spools.filter(s => !s.archived)));
    }

    return new Response('Not Found', { status: 404 });
  }));

  return { spools, patches, filaments, creations };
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
    getEntityAndDeviceRegistry: vi.fn(async () => ({ entities: [], devices: [] })),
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
  clearAllPendingEmptyClears();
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

describe('automatic RFID spool creation', () => {
  const report = (overrides = {}) => webhookPost(makeWebhookReq({
    event: 'tray_change', tray_entity_id: TRAY_ENTITY, tray_uuid: SERIAL,
    name: 'Bambu PLA Basic', material: 'PLA', ...overrides,
  }));
  const enable = () => settingsPost(makeJsonReq('http://localhost/api/settings', 'POST', {
    type: 'auto_create_rfid_spools', enabled: true,
  }));
  function live(attributes: Record<string, unknown> = {}) {
    return makeHaClient({ getState: vi.fn(async () => ({
      entity_id: TRAY_ENTITY, state: 'Bambu PLA Basic',
      attributes: { name: 'Bambu PLA Basic', tray_uuid: SERIAL, type: 'PLA',
        color: '#112233ff', remain_enabled: true, remaining_weight_g: 325, ...attributes },
    })) });
  }

  function loadedTray(id: string, serial: string, overrides: Partial<HATray> = {}): HATray {
    return {
      entity_id: `sensor.${id}`, unique_id: `${id}_unique`, tray_number: 1,
      name: 'Bambu PLA Basic', material: 'PLA', tray_uuid: serial, color: '#112233ff',
      remaining_weight_g: 325, ...overrides,
    };
  }

  function loadedPrinter(entry: string, trays: HATray[], brand: HAPrinter['brand'] = 'bambu_lab'): HAPrinter {
    return {
      brand, entry_id: entry, entity_id: `sensor.${entry}`, name: entry, state: 'idle', prefix: entry,
      ams_units: [{ entity_id: `sensor.${entry}_ams`, name: 'AMS', ams_number: 1, trays }], external_spools: [],
    };
  }

  function loadedPrinters(printers: HAPrinter[], overrides: Record<string, Record<string, unknown>> = {}) {
    const trays = printers.flatMap(p => p.ams_units.flatMap(ams => ams.trays));
    const getState = vi.fn(async (entityId: string) => {
      const t = trays.find(t => t.entity_id === entityId)!;
      return {
        entity_id: entityId, state: t.name,
        attributes: { name: t.name, tray_uuid: t.tray_uuid, type: t.material,
          color: t.color, remain_enabled: true, remaining_weight_g: t.remaining_weight_g, ...overrides[entityId] },
      };
    });
    return { ...makeHaClient(), getState, discoverPrinters: vi.fn(async () => printers) };
  }

  it('scans already loaded RFID spools across printers when enabled, then preserves their tracked weights', async () => {
    const first = loadedTray('first', SERIAL, { entity_id: TRAY_ENTITY, unique_id: TRAY_UNIQUE });
    const second = loadedTray('second', 'BEEF', { color: '#aabbccff', remaining_weight_g: 100 });
    const known = loadedTray('known', 'CAFE');
    const old = makeSpool(1, { tag: JSON.stringify('CAFE'), active_tray: JSON.stringify(known.unique_id) });
    const { spools, creations, patches } = installSpoolman([old]);
    fromConnection.mockResolvedValue(loadedPrinters([loadedPrinter('printer1', [first, known]), loadedPrinter('printer2', [second])]));
    expect(await (await enable()).json()).toMatchObject({ success: true, initialScan: { created: 2, failed: 0 } });
    expect(spools[0]).toEqual(old);
    expect(spools[1]).toMatchObject({ remaining_weight: 325, extra: { active_tray: JSON.stringify(TRAY_UNIQUE), tag: JSON.stringify(SERIAL) } });
    expect(spools[2]).toMatchObject({ remaining_weight: 100, filament: { color_hex: 'aabbcc' },
      extra: { active_tray: JSON.stringify(second.unique_id), tag: JSON.stringify('BEEF') } });
    const patchCount = patches.length;
    spools[1].remaining_weight = 300;
    expect(await (await enable()).json()).toMatchObject({ initialScan: { created: 0, failed: 0 } });
    expect((await report()).status).toBe(200);
    expect(creations).toHaveLength(2);
    expect(patches).toHaveLength(patchCount);
    expect(spools[1].remaining_weight).toBe(300);
  });

  it('cancels pending empty-tray clears on both trays when discovery moves an RFID spool', async () => {
    const tray = loadedTray('destination', SERIAL);
    const previousTray = 'previous_tray';
    const { spools } = installSpoolman([makeSpool(1, {
      tag: JSON.stringify(SERIAL), active_tray: JSON.stringify(previousTray),
    })]);
    fromConnection.mockResolvedValue(loadedPrinters([loadedPrinter('printer', [tray])]));
    scheduleEmptyTrayClear(previousTray, 60_000, async () => {});
    scheduleEmptyTrayClear(tray.entity_id, 60_000, async () => {});
    expect(getPendingEmptyClearCount()).toBe(2);
    expect(await (await enable()).json()).toMatchObject({ initialScan: { created: 0, failed: 0, changed: true } });
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(tray.unique_id));
    expect(getPendingEmptyClearCount()).toBe(0);
  });

  it('skips hidden printers, Creality, untagged, empty, stale, archived and manually assigned spools during the initial scan', async () => {
    const zero = loadedTray('zero', '00000000');
    const empty = loadedTray('empty', 'AAAA');
    const stale = loadedTray('stale', 'BBBB');
    const archived = loadedTray('archived', 'CCCC');
    const manual = loadedTray('manual', 'DDDD');
    const hidden = loadedTray('hidden', 'EEEE');
    const creality = loadedTray('creality', 'FFFF');
    await prisma.settings.create({ data: { key: 'hidden_printers', value: JSON.stringify([{ entryId: 'hidden', title: 'hidden' }]) } });
    const ha = loadedPrinters([loadedPrinter('visible', [zero, empty, stale, archived, manual]),
      loadedPrinter('hidden', [hidden]), loadedPrinter('creality', [creality], 'creality')], {
      [empty.entity_id]: { empty: true }, [stale.entity_id]: { tray_uuid: '9999' },
    });
    fromConnection.mockResolvedValue(ha);
    const { creations, patches } = installSpoolman([
      makeSpool(1, { tag: JSON.stringify('CCCC') }, { archived: true }),
      makeSpool(2, { active_tray: JSON.stringify(manual.unique_id) }),
    ]);
    expect(await (await enable()).json()).toMatchObject({ initialScan: { created: 0, failed: 0 } });
    expect(creations).toHaveLength(0);
    expect(patches).toHaveLength(0);
    expect(ha.getState).not.toHaveBeenCalledWith(zero.entity_id);
    expect(ha.getState).not.toHaveBeenCalledWith(hidden.entity_id);
    expect(ha.getState).not.toHaveBeenCalledWith(creality.entity_id);
  });

  it('continues scanning after a lost creation response and recovers on re-enable without duplicating inventory', async () => {
    const first = loadedTray('first', 'AAAA');
    const second = loadedTray('second', 'BBBB');
    fromConnection.mockResolvedValue(loadedPrinters([loadedPrinter('printer', [first, second])]));
    const { spools, creations } = installSpoolman([], { failOnce: 'spool_response' });
    expect(await (await enable()).json()).toMatchObject({ success: true, initialScan: { created: 1, failed: 1 } });
    expect(spools[0].extra.active_tray).toBeUndefined();
    expect(spools[1].extra.active_tray).toBe(JSON.stringify(second.unique_id));
    expect((await (await settingsGet()).json()).autoCreateRfidSpools).toBe(true);
    expect(await (await enable()).json()).toMatchObject({ initialScan: { created: 0, failed: 0 } });
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(first.unique_id));
    expect(creations).toHaveLength(2);
  });

  it('keeps the setting enabled if the initial scan cannot connect and does not scan on disable', async () => {
    fromConnection.mockResolvedValue(null);
    expect(await (await enable()).json()).toMatchObject({ success: true, initialScan: { error: expect.any(String) } });
    expect((await (await settingsGet()).json()).autoCreateRfidSpools).toBe(true);
    const ha = loadedPrinters([loadedPrinter('printer', [loadedTray('first', 'AAAA')])]);
    fromConnection.mockResolvedValue(ha);
    expect((await settingsPost(makeJsonReq('http://localhost/api/settings', 'POST', {
      type: 'auto_create_rfid_spools', enabled: false,
    }))).status).toBe(200);
    expect(ha.discoverPrinters).not.toHaveBeenCalled();
  });

  it('does not create duplicate spools when an initial scan overlaps a tray-change webhook', async () => {
    const tray = loadedTray('first', SERIAL, { entity_id: TRAY_ENTITY, unique_id: TRAY_UNIQUE });
    fromConnection.mockResolvedValue(loadedPrinters([loadedPrinter('printer', [tray])]));
    const { spools, creations } = installSpoolman([]);
    const results = await Promise.all([enable(), report()]);
    expect(results.every(r => r.status === 200)).toBe(true);
    expect(creations).toHaveLength(1);
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(TRAY_UNIQUE));
  });

  it('reconciles RFID spools on dashboard refresh, but skips network checks for settled trays', async () => {
    const tray = loadedTray('refresh', SERIAL);
    const ha = loadedPrinters([loadedPrinter('printer', [tray])]);
    fromConnection.mockResolvedValue(ha);
    const { spools, creations, patches } = installSpoolman([]);
    const refresh = () => printersGet(new NextRequest('http://localhost/api/printers'));
    expect((await refresh()).status).toBe(200);
    expect(creations).toHaveLength(0);
    await prisma.settings.create({ data: { key: 'auto_create_rfid_spools', value: 'true' } });
    const response = await refresh();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.printers[0].ams_units[0].trays[0].assigned_spool).toMatchObject({ id: spools[0].id, remaining_weight: 325 });
    const patchCount = patches.length;
    const liveChecks = ha.getState.mock.calls.length;
    const archivedReads = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/spool?allow_archived=true')).length;
    spools[0].remaining_weight = 300;
    expect((await refresh()).status).toBe(200);
    expect(creations).toHaveLength(1);
    expect(patches).toHaveLength(patchCount);
    expect(ha.getState).toHaveBeenCalledTimes(liveChecks);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/spool?allow_archived=true'))).toHaveLength(archivedReads);
    expect(spools[0].remaining_weight).toBe(300);
  });

  it('recovers a partial RFID creation on the next dashboard refresh without hiding printer data', async () => {
    await prisma.settings.create({ data: { key: 'auto_create_rfid_spools', value: 'true' } });
    const tray = loadedTray('refresh', SERIAL);
    fromConnection.mockResolvedValue(loadedPrinters([loadedPrinter('printer', [tray])]));
    const { spools, creations } = installSpoolman([], { failOnce: 'spool_response' });
    const refresh = () => printersGet(new NextRequest('http://localhost/api/printers'));
    expect((await refresh()).status).toBe(200);
    expect(spools[0].extra.active_tray).toBeUndefined();
    const response = await refresh();
    expect(response.status).toBe(200);
    expect((await response.json()).printers[0].ams_units[0].trays[0].assigned_spool).toMatchObject({ id: spools[0].id });
    expect(creations).toHaveLength(1);
  });

  it('reconciles loaded RFID spools on tracker startup, reconnect and subsequent rediscovery', async () => {
    await prisma.settings.create({ data: { key: 'auto_create_rfid_spools', value: 'true' } });
    const first = loadedTray('first', 'AAAA');
    const second = loadedTray('second', 'BBBB');
    const third = loadedTray('third', 'CCCC');
    const { spools, creations } = installSpoolman([]);
    fromConnection.mockResolvedValue(loadedPrinters([loadedPrinter('printer', [first])]));
    try {
      await startUsageTracker();
      await vi.waitFor(() => expect(spools[0]?.extra.active_tray).toBe(JSON.stringify(first.unique_id)));
      fromConnection.mockResolvedValue(loadedPrinters([loadedPrinter('printer', [first, second])]));
      reconnectUsageTracker();
      await vi.waitFor(() => expect(spools[1]?.extra.active_tray).toBe(JSON.stringify(second.unique_id)));
      fromConnection.mockResolvedValue(loadedPrinters([loadedPrinter('printer', [first, second, third])]));
      await usageTracker()?.rediscover();
      await vi.waitFor(() => expect(spools[2]?.extra.active_tray).toBe(JSON.stringify(third.unique_id)));
      expect(creations).toHaveLength(3);
    } finally {
      usageTracker()?.stop();
      processGlobal('usage-tracker', () => ({ instance: null })).instance = null;
    }
  });

  it('processes a newer dashboard discovery even when an older scan is still running', async () => {
    await prisma.settings.create({ data: { key: 'auto_create_rfid_spools', value: 'true' } });
    const first = loadedTray('first', 'AAAA');
    const second = loadedTray('second', 'BBBB');
    const { spools, creations } = installSpoolman([]);
    const oldHa = loadedPrinters([loadedPrinter('printer', [first])]);
    const newHa = loadedPrinters([loadedPrinter('printer', [first, second])]);
    const getState = oldHa.getState.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    oldHa.getState.mockImplementationOnce(async (entityId: string) => {
      await gate;
      return getState(entityId);
    });
    fromConnection.mockResolvedValue(oldHa);
    const refresh = () => printersGet(new NextRequest('http://localhost/api/printers'));
    const oldRefresh = refresh();
    await vi.waitFor(() => expect(oldHa.getState).toHaveBeenCalled());
    fromConnection.mockResolvedValue(newHa);
    const newRefresh = refresh();
    await vi.waitFor(() => expect(newHa.discoverPrinters).toHaveBeenCalled());
    release();
    expect((await oldRefresh).status).toBe(200);
    expect((await newRefresh).status).toBe(200);
    expect(creations).toHaveLength(2);
    expect(spools[1].extra.active_tray).toBe(JSON.stringify(second.unique_id));
  });

  it('defaults off and persists the opt-in in both settings modes', async () => {
    const { creations } = installSpoolman([]);
    expect((await (await settingsGet()).json()).autoCreateRfidSpools).toBe(false);
    expect((await report()).status).toBe(200);
    expect(creations).toHaveLength(0);
    expect((await enable()).status).toBe(200);
    expect((await (await settingsGet()).json()).autoCreateRfidSpools).toBe(true);
    isAddonMode.mockReturnValue(true);
    expect((await (await settingsGet()).json()).autoCreateRfidSpools).toBe(true);
  });

  it('creates once with the AMS color and grams, then preserves the tracked weight', async () => {
    await enable();
    fromConnection.mockResolvedValue(live());
    const { spools, filaments, creations } = installSpoolman([]);
    const results = await Promise.all([report(), report()]);
    expect(results.every(r => r.status === 200)).toBe(true);
    expect(creations).toHaveLength(1);
    expect(filaments).toHaveLength(1);
    expect(spools[0]).toMatchObject({ remaining_weight: 325,
      filament: { name: 'Bambu PLA Basic', material: 'PLA', color_hex: '112233' },
      extra: { tag: JSON.stringify(SERIAL), active_tray: JSON.stringify(TRAY_UNIQUE) },
    });
    spools[0].remaining_weight = 300;
    fromConnection.mockResolvedValue(live({ remaining_weight_g: 500 }));
    expect(await (await report()).json()).toMatchObject({ status: 'unchanged' });
    expect(spools[0].remaining_weight).toBe(300);
    expect(creations).toHaveLength(1);
  });

  it('uses the catalog family name for RFID creation and falls back for unknown IDs', async () => {
    await enable();
    fromConnection.mockResolvedValue(live({ name: 'Printer profile', tray_info_idx: 'GFA19' }));
    const { spools } = installSpoolman([]);
    expect((await report()).status).toBe(200);
    expect(spools[0].filament.name).toBe('PLA Pure');

    fromConnection.mockResolvedValue(live({ name: 'Unknown profile', tray_info_idx: 'UNKNOWN', tray_uuid: 'BEEF' }));
    expect((await report({ tray_uuid: 'BEEF' })).status).toBe(200);
    expect(spools[1].filament.name).toBe('Unknown profile');
  });

  it.each([
    [{ remaining_weight_g: undefined, remain: 25 }, 250],
    [{ remaining_weight_g: undefined, remain_enabled: false }, 1000],
    [{ remaining_weight_g: 0 }, 0],
  ])('handles missing or zero gram estimates (%j)', async (attributes, expected) => {
    await enable();
    fromConnection.mockResolvedValue(live(attributes));
    const { spools } = installSpoolman([]);
    expect((await report()).status).toBe(200);
    expect(spools[0].remaining_weight).toBe(expected);
  });

  it('reassigns an existing RFID spool from another tray without changing its weight or filament', async () => {
    await enable();
    fromConnection.mockResolvedValue(live({ remaining_weight_g: 50, color: '#ffee00' }));
    const old = makeSpool(1, { tag: JSON.stringify(SERIAL.toLowerCase()), active_tray: JSON.stringify('other-tray') }, {
      remaining_weight: 850,
    });
    const { spools, filaments, creations } = installSpoolman([old]);
    expect(await (await report()).json()).toMatchObject({ status: 'success', matchedBy: 'spool_serial' });
    expect(creations).toHaveLength(0);
    expect(filaments).toEqual([old.filament]);
    expect(spools).toEqual([{ ...old, extra: { ...old.extra, active_tray: JSON.stringify(TRAY_UNIQUE) } }]);
  });

  it('reuses a matching filament and replaces the assignment of a different tagged spool', async () => {
    await enable();
    fromConnection.mockResolvedValue(live());
    const old = makeSpool(1, { tag: JSON.stringify('FADE'), active_tray: JSON.stringify(TRAY_UNIQUE) });
    old.filament.name = 'Bambu PLA Basic';
    old.filament.weight = 500;
    const { spools, filaments } = installSpoolman([old]);
    expect(await (await report()).json()).toMatchObject({ status: 'success', created: true });
    expect(filaments).toHaveLength(1);
    expect(spools[0].extra.active_tray).toBeUndefined();
    expect(spools[1]).toMatchObject({ initial_weight: 500, remaining_weight: 325,
      extra: { tag: JSON.stringify(SERIAL), active_tray: JSON.stringify(TRAY_UNIQUE) },
    });
  });

  it('ignores missing and stale serials even while creation is enabled', async () => {
    await enable();
    fromConnection.mockResolvedValue(live({ tray_uuid: 'FADE' }));
    const { creations } = installSpoolman([]);
    expect((await report({ tray_uuid: '00000000' })).status).toBe(200);
    expect(await (await report()).json()).toMatchObject({ status: 'ignored', reason: 'phantom_serial' });
    expect(creations).toHaveLength(0);
  });

  it.each(['filament', 'filament_response', 'spool', 'spool_response', 'assignment'] as const)(
    'recovers from a failed %s without duplicating the filament or spool', async (failOnce) => {
      await enable();
      fromConnection.mockResolvedValue(live());
      const { spools, filaments, creations } = installSpoolman([], { failOnce });
      expect((await report()).status).toBe(500);
      expect((await report()).status).toBe(200);
      expect(creations).toHaveLength(1);
      expect(filaments).toHaveLength(1);
      expect(spools).toHaveLength(1);
      expect(spools[0]).toMatchObject({ remaining_weight: 325,
        extra: { tag: JSON.stringify(SERIAL), active_tray: JSON.stringify(TRAY_UNIQUE) },
      });
    },
  );

  it('requires live Home Assistant confirmation and can recover after it becomes available', async () => {
    await enable();
    const { creations } = installSpoolman([]);
    fromConnection.mockResolvedValue(null);
    expect((await report()).status).toBe(200);
    fromConnection.mockResolvedValue(makeHaClient({ getState: vi.fn(async () => { throw new Error('HA unreachable'); }) }));
    expect((await report()).status).toBe(500);
    fromConnection.mockResolvedValue(makeHaClient({ getState: vi.fn(async () => ({
      state: 'unavailable', attributes: { tray_uuid: SERIAL, name: 'Bambu PLA Basic' },
    })) }));
    expect((await report()).status).toBe(200);
    expect(creations).toHaveLength(0);
    fromConnection.mockResolvedValue(live());
    expect((await report()).status).toBe(200);
    expect(creations).toHaveLength(1);
  });

  it('omits invalid color and weight, and handles a case-insensitive serial on reinsertion', async () => {
    await enable();
    fromConnection.mockResolvedValue(live({ color: 'invalid', remaining_weight_g: -1, remain: 120 }));
    const { spools, creations } = installSpoolman([]);
    expect((await report()).status).toBe(200);
    expect(spools[0].filament.color_hex).toBeNull();
    expect(creations[0]).not.toHaveProperty('remaining_weight');
    expect(spools[0].remaining_weight).toBe(1000);
    spools[0].extra.active_tray = '';
    expect((await report({ tray_uuid: SERIAL.toLowerCase() })).status).toBe(200);
    expect(spools[0].extra.active_tray).toBe(JSON.stringify(TRAY_UNIQUE));
    expect(creations).toHaveLength(1);
  });

  it('stops creating new spools after disabling the setting', async () => {
    await enable();
    expect((await settingsPost(makeJsonReq('http://localhost/api/settings', 'POST', {
      type: 'auto_create_rfid_spools', enabled: false,
    }))).status).toBe(200);
    const { creations } = installSpoolman([]);
    expect((await report()).status).toBe(200);
    expect(creations).toHaveLength(0);
  });

  it('does not duplicate archived or manually assigned spools or treat a material code as a serial', async () => {
    await enable();
    fromConnection.mockResolvedValue(live());
    const { creations } = installSpoolman([
      makeSpool(1, { tag: JSON.stringify(SERIAL) }, { archived: true }),
    ]);
    expect((await report()).status).toBe(200);
    expect(creations).toHaveLength(0);
    const manual = installSpoolman([makeSpool(2, { active_tray: JSON.stringify(TRAY_UNIQUE) })]);
    expect((await report()).status).toBe(200);
    expect(manual.creations).toHaveLength(0);
    const empty = installSpoolman([]);
    fromConnection.mockResolvedValue(makeHaClient({ getTrayEntityRegistry: vi.fn(async () => new Map([
      [TRAY_ENTITY, { uniqueId: TRAY_UNIQUE, platform: 'ha_creality_ws' }],
    ])) }));
    expect((await report()).status).toBe(200);
    expect(empty.creations).toHaveLength(0);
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
