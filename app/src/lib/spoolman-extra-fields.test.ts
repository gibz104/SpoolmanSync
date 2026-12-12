import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { SpoolmanClient } from './api/spoolman';
import { spoolEvents, SPOOL_UPDATED, type SpoolUpdateEvent } from './events';

const routeMocks = vi.hoisted(() => ({
  findFirstSpoolman: vi.fn(),
  settingsFindUnique: vi.fn(),
  settingsUpsert: vi.fn(),
  printSessionFindMany: vi.fn<() => Promise<Array<{ state: string }>>>(async () => []),
  activityLogFindMany: vi.fn(async () => []),
  activityLogCount: vi.fn(async () => 0),
  createActivityLog: vi.fn(),
  checkAndUpdateAlerts: vi.fn(async () => []),
  fromConnection: vi.fn(async () => null),
  applyLocationSync: vi.fn(async () => {}),
  isLocationSyncEnabled: vi.fn(async () => false),
}));

vi.mock('@/lib/db', () => ({
  default: {
    spoolmanConnection: { findFirst: routeMocks.findFirstSpoolman, deleteMany: vi.fn(), create: vi.fn() },
    hAConnection: { findFirst: vi.fn(async () => null), deleteMany: vi.fn(), updateMany: vi.fn() },
    settings: {
      findUnique: routeMocks.settingsFindUnique,
      upsert: routeMocks.settingsUpsert,
      deleteMany: vi.fn(),
    },
    printSession: { findMany: routeMocks.printSessionFindMany },
    automation: { findMany: vi.fn(async () => []), upsert: vi.fn(), deleteMany: vi.fn() },
    activityLog: {
      findMany: routeMocks.activityLogFindMany,
      count: routeMocks.activityLogCount,
      findUnique: vi.fn(async () => null),
      update: vi.fn(),
      delete: vi.fn(),
    },
  },
}));

vi.mock('@/lib/activity-log', () => ({
  createActivityLog: routeMocks.createActivityLog,
}));

vi.mock('@/lib/alerts', () => ({
  checkAndUpdateAlerts: routeMocks.checkAndUpdateAlerts,
}));

vi.mock('@/lib/api/homeassistant', () => ({
  HomeAssistantClient: {
    fromConnection: routeMocks.fromConnection,
  },
  isEmbeddedMode: () => false,
  isAddonMode: () => false,
  getEmbeddedHAUrl: () => 'http://ha.local:8123',
  checkHAOnboardingStatus: vi.fn(),
  completeHAOnboarding: vi.fn(),
}));

vi.mock('@/lib/spool-location', () => ({
  applyLocationSync: routeMocks.applyLocationSync,
  isLocationSyncEnabled: routeMocks.isLocationSyncEnabled,
  virtualLocationLabel: (name: string) => name,
  UNASSIGNED_LOCATION_KEY: 'unassigned_spool_location',
  SPOOLMAN_LOCATION_MAX: 64,
  LOCATION_GRANULARITY_KEY: 'location_granularity',
  parseLocationGranularity: () => 'tray',
  rememberGranularity: vi.fn(),
}));

import { POST as measurePost } from '@/app/api/spools/measure/route';
import { POST as spoolsPost, DELETE as spoolsDelete } from '@/app/api/spools/route';
import { POST as driedPost } from '@/app/api/spools/dried/route';
import { POST as virtualPost, PATCH as virtualPatch, DELETE as virtualDelete } from '@/app/api/virtual-printers/route';
import { POST as settingsPost, PATCH as settingsPatch, DELETE as settingsDelete } from '@/app/api/settings/route';
import { POST as authHaPost } from '@/app/api/auth/ha/route';
import { POST as automationsPost } from '@/app/api/automations/route';
import { POST as webhookPost } from '@/app/api/webhook/route';
import { POST as printersSetupPost, DELETE as printersSetupDelete } from '@/app/api/printers/setup/route';
import { GET as logsGet, PATCH as logsPatch, DELETE as logsDelete } from '@/app/api/logs/route';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/**
 * A Spoolman with one spool (id 1) and one filament (id 10).
 * - From 0.22.0 Spoolman merges a spool PATCH's extra fields by key.
 * - From 0.26.0 Spoolman also merges a filament PATCH's extra fields by key
 *   and accepts `null` to delete an extra field value cleanly.
 * - Before those versions, PATCH replaced the whole extra map.
 */
function fakeSpoolman(version: string | null) {
  const snapshot = {
    active_tray: JSON.stringify('printer_tray_1'),
    tag: JSON.stringify('old-tag'),
    custom_note: JSON.stringify('old note'),
  };
  const filamentSnapshot = {
    bambu_profile_id: JSON.stringify('GFA00'),
    custom_filament_note: JSON.stringify('keep me'),
  };
  const state = {
    extra: { ...snapshot, tag: JSON.stringify('new-tag'), custom_note: JSON.stringify('new note') } as Record<string, string>,
    filamentExtra: { ...filamentSnapshot, custom_filament_note: JSON.stringify('updated elsewhere') } as Record<string, string>,
    patches: [] as Record<string, string | null>[],
    filamentPatches: [] as Record<string, string | null>[],
    measuredWeights: [] as number[],
  };
  const [major, minor] = (version ?? '0.0').split('.').map(Number);
  const mergesSpool = major > 0 || minor >= 22;
  const mergesFilament = major > 0 || minor >= 26;
  const supportsNullClear = major > 0 || minor >= 26;

  const applyExtraPatch = (
    current: Record<string, string>,
    patch: Record<string, string | null>,
    merges: boolean,
  ): Record<string, string> => {
    const next: Record<string, string> = merges ? { ...current } : {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) {
        if (!supportsNullClear) throw new Error('422 null rejected before 0.26');
        delete next[k];
      } else {
        next[k] = v;
      }
    }
    return next;
  };

  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    if (url.endsWith('/info')) {
      return version === null ? new Response('', { status: 500 }) : Response.json({ version });
    }
    if (url.endsWith('/field/filament')) {
      return Response.json([{ key: 'bambu_profile_id', name: 'Bambu Profile ID', field_type: 'text' }]);
    }
    if (url.endsWith('/spool/1/measure') && options.method === 'PUT') {
      const body = JSON.parse(options.body as string) as { weight: number };
      state.measuredWeights.push(body.weight);
      return Response.json({ id: 1, remaining_weight: Math.max(0, body.weight - 200), extra: state.extra });
    }
    if (url.endsWith('/filament/10') && options.method === 'PATCH') {
      const extra = JSON.parse(options.body as string).extra as Record<string, string | null>;
      state.filamentPatches.push(extra);
      state.filamentExtra = applyExtraPatch(state.filamentExtra, extra, mergesFilament);
      return Response.json({ id: 10, extra: state.filamentExtra });
    }
    if (url.endsWith('/filament/10')) {
      return Response.json({ id: 10, extra: filamentSnapshot });
    }
    if (options.method === 'PATCH') {
      const extra = JSON.parse(options.body as string).extra as Record<string, string | null>;
      state.patches.push(extra);
      state.extra = applyExtraPatch(state.extra, extra, mergesSpool);
      return Response.json({ id: 1, extra: state.extra });
    }
    if (url.endsWith('/spool')) return Response.json([{ id: 1, extra: state.extra }]);
    return Response.json({ id: 1, extra: snapshot });
  }));
  return state;
}

describe('tray writes preserve unrelated extra fields', () => {
  it('assign on Spoolman 0.22+ sends only the assignment, preserving other changes', async () => {
    const state = fakeSpoolman('0.27.1');

    const client = new SpoolmanClient('http://spoolman');
    await client.assignSpoolToTray(1, 'printer_tray_2');

    expect(state.patches).toEqual([{ active_tray: JSON.stringify('printer_tray_2') }]);
    expect(state.extra).toEqual({
      active_tray: JSON.stringify('printer_tray_2'),
      tag: JSON.stringify('new-tag'),
      custom_note: JSON.stringify('new note'),
    });
  });

  it('unassign on Spoolman 0.26+ clears active_tray with null, removing the key cleanly', async () => {
    const state = fakeSpoolman('0.27.1');

    const client = new SpoolmanClient('http://spoolman');
    await client.unassignSpoolFromTray(1);

    expect(state.patches).toEqual([{ active_tray: null }]);
    expect(state.extra).toEqual({
      tag: JSON.stringify('new-tag'),
      custom_note: JSON.stringify('new note'),
    });
  });

  it('unassign on Spoolman 0.22-0.25 clears active_tray with JSON empty string', async () => {
    const state = fakeSpoolman('0.25.0');

    const client = new SpoolmanClient('http://spoolman');
    await client.unassignSpoolFromTray(1);

    expect(state.patches).toEqual([{ active_tray: JSON.stringify('') }]);
    expect(state.extra).toEqual({
      active_tray: JSON.stringify(''),
      tag: JSON.stringify('new-tag'),
      custom_note: JSON.stringify('new note'),
    });
  });

  it.each(['0.21.0', null])(
    'sends every field back when Spoolman replaces the whole object (version %s)',
    async (version) => {
      const state = fakeSpoolman(version);

      await new SpoolmanClient('http://spoolman').assignSpoolToTray(1, 'printer_tray_2');

      expect(state.extra).toEqual({
        active_tray: JSON.stringify('printer_tray_2'),
        tag: JSON.stringify('old-tag'),
        custom_note: JSON.stringify('old note'),
      });
    },
  );

  it('stores a serial on Spoolman 0.22+ without rewriting the assignment', async () => {
    const state = fakeSpoolman('0.22.0');

    await new SpoolmanClient('http://spoolman').setSpoolTag(1, 'SERIAL1');

    expect(state.patches).toEqual([{ tag: JSON.stringify('SERIAL1') }]);
    expect(state.extra.active_tray).toBe(JSON.stringify('printer_tray_1'));
  });

  it('stores a serial on older Spoolman with the spool\'s other fields', async () => {
    const state = fakeSpoolman('0.21.0');

    await new SpoolmanClient('http://spoolman').setSpoolTag(1, 'SERIAL1');

    expect(state.extra).toEqual({
      active_tray: JSON.stringify('printer_tray_1'),
      tag: JSON.stringify('SERIAL1'),
      custom_note: JSON.stringify('old note'),
    });
  });

  it('assignSpoolToTray resolves entity_id upfront, unassigns both unique_id and legacy entity_id holders, and passes unique_id to locationResolver', async () => {
    const spool1 = { id: 1, extra: { active_tray: JSON.stringify('x1c_ams1_tray_1') } };
    const spool2 = { id: 2, extra: { active_tray: JSON.stringify('sensor.x1c_ams_1_tray_1') } };
    const spool3 = { id: 3, extra: {} };
    const patches: Array<{ id: number; body: Record<string, unknown> }> = [];

    vi.stubGlobal('fetch', vi.fn(async (url: string, opts: RequestInit = {}) => {
      if (url.endsWith('/info')) return Response.json({ version: '0.27.1' });
      if (url.endsWith('/spool')) return Response.json([spool1, spool2, spool3]);
      const match = url.match(/\/spool\/(\d+)$/);
      if (match) {
        const id = Number(match[1]);
        const target = [spool1, spool2, spool3].find((s) => s.id === id)!;
        if (opts.method === 'PATCH') {
          patches.push({ id, body: JSON.parse(opts.body as string) as Record<string, unknown> });
        }
        return Response.json(target);
      }
      return new Response('', { status: 404 });
    }));

    const locationKeys: string[] = [];
    const client = new SpoolmanClient('http://spoolman');
    client.setEntityIdResolver(async (id) =>
      id === 'sensor.x1c_ams_1_tray_1' ? 'x1c_ams1_tray_1' : id,
    );
    client.setLocationResolver(async (key) => {
      locationKeys.push(key);
      return key === 'x1c_ams1_tray_1' ? 'X1C - AMS 1 Tray 1' : '';
    });

    await client.assignSpoolToTray(3, 'sensor.x1c_ams_1_tray_1');

    // Both spool #1 (canonical unique_id) and spool #2 (legacy entity_id) were unassigned
    expect(patches.filter((p) => p.id === 1).map((p) => p.body)).toEqual([{ extra: { active_tray: null } }]);
    expect(patches.filter((p) => p.id === 2).map((p) => p.body)).toEqual([{ extra: { active_tray: null } }]);
    // Spool #3 received the resolved unique_id and resolved location label
    expect(patches.filter((p) => p.id === 3).map((p) => p.body)).toEqual([
      {
        extra: { active_tray: JSON.stringify('x1c_ams1_tray_1') },
        location: 'X1C - AMS 1 Tray 1',
      },
    ]);
    expect(locationKeys).toEqual(['x1c_ams1_tray_1']);
  });
});

describe('filament extra field writes respect Spoolman 0.26 merge boundary', () => {
  it('merges per-key on Spoolman 0.26+ without overwriting concurrent edits', async () => {
    const state = fakeSpoolman('0.26.0');
    const client = new SpoolmanClient('http://spoolman');

    await client.setFilamentBambuProfile(10, 'GFB01');
    expect(state.filamentPatches).toEqual([{ bambu_profile_id: JSON.stringify('GFB01') }]);
    expect(state.filamentExtra).toEqual({
      bambu_profile_id: JSON.stringify('GFB01'),
      custom_filament_note: JSON.stringify('updated elsewhere'),
    });

    await client.setFilamentBambuProfile(10, '');
    expect(state.filamentPatches[1]).toEqual({ bambu_profile_id: null });
    expect(state.filamentExtra).toEqual({
      custom_filament_note: JSON.stringify('updated elsewhere'),
    });
  });

  it('sends the full filament extra map on Spoolman 0.22-0.25 so unrelated fields are not wiped', async () => {
    const state = fakeSpoolman('0.25.0');
    const client = new SpoolmanClient('http://spoolman');

    await client.setFilamentBambuProfile(10, 'GFB01');
    expect(state.filamentExtra).toEqual({
      bambu_profile_id: JSON.stringify('GFB01'),
      custom_filament_note: JSON.stringify('keep me'),
    });

    await client.setFilamentBambuProfile(10, '');
    expect(state.filamentExtra).toEqual({
      custom_filament_note: JSON.stringify('keep me'),
    });
  });

  it('merges empty JSON string into full map when version is unknown so clearing works on both <0.26 and >=0.26', async () => {
    // Simulate a Spoolman 0.26+ server (which merges filament extra by key) whose /info transiently failed.
    const filamentExtra: Record<string, string> = {
      bambu_profile_id: JSON.stringify('GFA00'),
      custom_filament_note: JSON.stringify('keep me'),
    };
    const patches: Record<string, string | null>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, opts: RequestInit = {}) => {
      if (url.endsWith('/info')) return new Response('', { status: 503 });
      if (url.endsWith('/field/filament')) {
        return Response.json([{ key: 'bambu_profile_id', name: 'Bambu Profile ID', field_type: 'text' }]);
      }
      if (url.endsWith('/filament/10') && opts.method === 'PATCH') {
        const extra = JSON.parse(opts.body as string).extra as Record<string, string | null>;
        patches.push(extra);
        // Merge semantics (0.26+): omitting a key leaves the old value intact!
        for (const [k, v] of Object.entries(extra)) {
          if (v === null) delete filamentExtra[k];
          else filamentExtra[k] = v;
        }
        return Response.json({ id: 10, extra: filamentExtra });
      }
      if (url.endsWith('/filament/10')) {
        return Response.json({ id: 10, extra: { ...filamentExtra } });
      }
      return new Response('', { status: 404 });
    }));

    const client = new SpoolmanClient('http://spoolman');
    await client.setFilamentBambuProfile(10, '');

    expect(patches).toEqual([
      {
        bambu_profile_id: JSON.stringify(''),
        custom_filament_note: JSON.stringify('keep me'),
      },
    ]);
    expect(filamentExtra.bambu_profile_id).toBe(JSON.stringify(''));
    expect(filamentExtra.custom_filament_note).toBe(JSON.stringify('keep me'));
  });
});

describe('measureSpool and checkConnectionDetailed', () => {
  it('sends gross scale weight to PUT /spool/{id}/measure', async () => {
    const state = fakeSpoolman('0.27.1');
    const updated = await new SpoolmanClient('http://spoolman').measureSpool(1, 750);
    expect(state.measuredWeights).toEqual([750]);
    expect(updated.remaining_weight).toBe(550);
  });

  it('surfaces SPOOLMAN_ALLOWED_HOSTS refusals clearly on HTTP 400', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ message: 'Request refused: list it in SPOOLMAN_ALLOWED_HOSTS.' }),
      { status: 400 }
    )));
    const result = await new SpoolmanClient('https://spoolman.example.com').checkConnectionDetailed();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('SPOOLMAN_ALLOWED_HOSTS');
  });
});

describe('POST /api/spools/measure', () => {
  const jsonReq = (body: string) =>
    new NextRequest('http://localhost/api/spools/measure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });

  it('emits SPOOL_UPDATED type "measured" and triggers checkAndUpdateAlerts()', async () => {
    routeMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      id: 4,
      remaining_weight: 520,
      filament: { id: 1, name: 'Galaxy Black', material: 'PLA' },
      extra: {},
    })));

    const events: SpoolUpdateEvent[] = [];
    const unsub = spoolEvents.on(SPOOL_UPDATED, (e) => events.push(e as SpoolUpdateEvent));
    try {
      const res = await measurePost(jsonReq(JSON.stringify({ spoolId: 4, weight: 720 })));
      expect(res.status).toBe(200);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'measured',
        spoolId: 4,
        spoolName: 'Galaxy Black',
        newWeight: 520,
      });
      expect(routeMocks.checkAndUpdateAlerts).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
    }
  });

  it('passes through 422 FastAPI detail arrays and uses a distinct 404 fallback message', async () => {
    routeMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ detail: [{ msg: 'Input should be greater than or equal to 0' }] }),
      { status: 422 }
    )));

    const res422 = await measurePost(jsonReq(JSON.stringify({ spoolId: 4, weight: 100 })));
    expect(res422.status).toBe(422);
    expect(await res422.json()).toEqual({ error: 'Input should be greater than or equal to 0' });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ detail: 'Not Found' }), { status: 404 })));
    const res404 = await measurePost(jsonReq(JSON.stringify({ spoolId: 4, weight: 100 })));
    expect(res404.status).toBe(404);
    expect(await res404.json()).toEqual({
      error: 'Spool not found or this Spoolman version does not support scale measurements',
    });

    // Non-JSON upstream bodies must NOT leak raw HTML/text through extractSpoolmanMessage()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>502 internal upstream trace</html>', { status: 400 })));
    const resNonJson = await measurePost(jsonReq(JSON.stringify({ spoolId: 4, weight: 100 })));
    expect(resNonJson.status).toBe(400);
    expect(await resNonJson.json()).toEqual({
      error: 'Spoolman rejected this weight measurement. Check that empty spool weight is set.',
    });
  });

  it('returns 409 when the spool active tray is used in an open print session (used, lastTray, or plate.trays) without calling HA', async () => {
    routeMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    const sessionStates = [
      { used: { x1c_tray_1: 15 }, lastTray: null, plate: null },
      { used: {}, lastTray: 'x1c_tray_1', plate: null },
      { used: {}, lastTray: null, plate: { grams: 100, trays: { x1c_tray_1: 100 }, fresh: true } },
    ];

    for (const sessionState of sessionStates) {
      routeMocks.printSessionFindMany.mockResolvedValueOnce([{ state: JSON.stringify(sessionState) }]);
      const fetchSpy = vi.fn(async (url: string, opts: RequestInit = {}) => {
        if (url.endsWith('/spool/4') && (!opts.method || opts.method === 'GET')) {
          return Response.json({
            id: 4,
            remaining_weight: 520,
            filament: { id: 1, name: 'Galaxy Black', material: 'PLA' },
            extra: { active_tray: JSON.stringify('x1c_tray_1') },
          });
        }
        throw new Error(`Unexpected fetch: ${opts.method ?? 'GET'} ${url}`);
      });
      vi.stubGlobal('fetch', fetchSpy);

      const res = await measurePost(jsonReq(JSON.stringify({ spoolId: 4, weight: 720 })));
      expect(res.status).toBe(409);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(routeMocks.fromConnection).not.toHaveBeenCalled();
    }
  });

  it('still allows measuring unassigned spools or spools on idle trays while another tray is printing', async () => {
    routeMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    routeMocks.printSessionFindMany.mockResolvedValueOnce([
      {
        state: JSON.stringify({
          used: { x1c_tray_1: 15 },
          lastTray: 'x1c_tray_1',
          plate: { grams: 100, trays: { x1c_tray_1: 100 }, fresh: true },
        }),
      },
    ]);

    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, opts: RequestInit = {}) => {
      calls.push(`${opts.method ?? 'GET'} ${url}`);
      if (url.endsWith('/spool/5') && (!opts.method || opts.method === 'GET')) {
        return Response.json({
          id: 5,
          remaining_weight: 600,
          filament: { id: 2, name: 'Idle PETG', material: 'PETG' },
          extra: { active_tray: JSON.stringify('x1c_tray_2') },
        });
      }
      if (url.endsWith('/spool/5/measure') && opts.method === 'PUT') {
        return Response.json({
          id: 5,
          remaining_weight: 550,
          filament: { id: 2, name: 'Idle PETG', material: 'PETG' },
          extra: { active_tray: JSON.stringify('x1c_tray_2') },
        });
      }
      return new Response('', { status: 404 });
    }));

    const res = await measurePost(jsonReq(JSON.stringify({ spoolId: 5, weight: 750 })));
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      'GET http://spoolman.test/api/v1/spool/5',
      'PUT http://spoolman.test/api/v1/spool/5/measure',
    ]);
    expect(routeMocks.fromConnection).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON and invalid spoolIds with 400', async () => {
    expect((await measurePost(jsonReq('{bad'))).status).toBe(400);
    expect((await measurePost(jsonReq('[]'))).status).toBe(400);
    expect((await measurePost(jsonReq(JSON.stringify({ spoolId: 1e20, weight: 500 })))).status).toBe(400);
    expect((await measurePost(jsonReq(JSON.stringify({ spoolId: 0, weight: 500 })))).status).toBe(400);
  });
});

describe('POST/DELETE /api/spools and POST /api/spools/dried hardening', () => {
  it('rejects malformed JSON and invalid spoolIds with 400', async () => {
    const req = (url: string, method: string, body: string) =>
      new NextRequest(url, { method, headers: { 'Content-Type': 'application/json' }, body });

    expect((await spoolsPost(req('http://localhost/api/spools', 'POST', 'null'))).status).toBe(400);
    expect((await spoolsPost(req('http://localhost/api/spools', 'POST', JSON.stringify({ spoolId: 0, trayId: 't1' })))).status).toBe(400);
    expect((await spoolsPost(req('http://localhost/api/spools', 'POST', JSON.stringify({ spoolId: 1.5, trayId: 't1' })))).status).toBe(400);
    expect((await spoolsDelete(req('http://localhost/api/spools', 'DELETE', JSON.stringify({ spoolId: -2 })))).status).toBe(400);
    expect((await driedPost(req('http://localhost/api/spools/dried', 'POST', JSON.stringify({ spoolId: 1e20 })))).status).toBe(400);
    expect((await driedPost(req('http://localhost/api/spools/dried', 'POST', '{bad'))).status).toBe(400);
  });

  it('stamps last_dried on a spool displaced from a virtual dryer, skips findTray for virtual slots, and isolates post-assign errors', async () => {
    routeMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    const virtualPrintersJson = JSON.stringify([
      { id: 'vp1', name: 'Sunlu S4', slots: [{ id: 's1', number: 1 }], isDryer: true },
    ]);
    routeMocks.settingsFindUnique.mockImplementation(async ({ where }: { where: { key: string } }) => {
      if (where.key === 'virtual_printers') return { key: 'virtual_printers', value: virtualPrintersJson };
      if (where.key === 'bambu_filament_writeback') return { key: 'bambu_filament_writeback', value: 'true' };
      return null;
    });
    // Force post-assignment activity logging to fail on spool_change to prove it cannot return 500.
    routeMocks.createActivityLog.mockImplementation(async ({ type }: { type: string }) => {
      if (type === 'spool_change') throw new Error('DB busy');
    });

    const spoolPatches: Array<{ id: number; extra: Record<string, string | null> }> = [];
    const spool1 = {
      id: 1,
      extra: { active_tray: JSON.stringify('virtual_Sunlu S4_tray_1') },
      filament: { id: 1, name: 'Dried PETG', material: 'PETG' },
    };
    const spool2 = {
      id: 2,
      extra: {},
      filament: { id: 2, name: 'Wet PA', material: 'PA' },
    };

    vi.stubGlobal('fetch', vi.fn(async (url: string, opts: RequestInit = {}) => {
      if (url.endsWith('/info')) return Response.json({ version: '0.27.1' });
      if (url.endsWith('/field/spool')) return Response.json([{ key: 'last_dried', name: 'Last Dried', field_type: 'datetime' }]);
      if (url.endsWith('/spool')) return Response.json([spool1, spool2]);
      if (url.endsWith('/spool/1') && opts.method === 'PATCH') {
        const extra = JSON.parse(opts.body as string).extra as Record<string, string | null>;
        spoolPatches.push({ id: 1, extra });
        return Response.json(spool1);
      }
      if (url.endsWith('/spool/2') && opts.method === 'PATCH') {
        const extra = JSON.parse(opts.body as string).extra as Record<string, string | null>;
        spoolPatches.push({ id: 2, extra });
        return Response.json(spool2);
      }
      if (url.endsWith('/spool/1')) return Response.json(spool1);
      if (url.endsWith('/spool/2')) return Response.json(spool2);
      return new Response('', { status: 404 });
    }));

    const res = await spoolsPost(new NextRequest('http://localhost/api/spools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spoolId: 2, trayId: 'virtual_Sunlu S4_tray_1' }),
    }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.markedDried).toBe(true);
    // Spool #1 (displaced from virtual dryer) got last_dried stamped!
    expect(spoolPatches.some((p) => p.id === 1 && typeof p.extra.last_dried === 'string')).toBe(true);
    // Virtual tray assignment must NOT call HA discovery for write-back!
    expect(routeMocks.fromConnection).not.toHaveBeenCalled();
  });
});

describe('virtual-printers, settings, auth/ha, and automations hardening', () => {
  it('validates POST name type and PATCH name/action/MAX_SLOTS/slotNumber BEFORE mutating Spoolman', async () => {
    // POST rejects non-string name (e.g. {})
    const postObjName = await virtualPost(new NextRequest('http://localhost/api/virtual-printers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: {} }),
    }));
    expect(postObjName.status).toBe(400);

    // PATCH setup: existing printer with 16 slots and Spoolman connected.
    routeMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    const fullSlots = Array.from({ length: 16 }, (_, i) => ({ id: `s${i + 1}`, number: i + 1 }));
    routeMocks.settingsFindUnique.mockImplementation(async ({ where }: { where: { key: string } }) => {
      if (where.key === 'virtual_keys_migrated_v162') return { key: where.key, value: 'true' };
      if (where.key === 'virtual_printers') {
        return { key: where.key, value: JSON.stringify([{ id: 'vp1', name: 'Dry Box', slots: fullSlots }]) };
      }
      return null;
    });

    const spoolmanFetch = vi.fn(async () => Response.json([]));
    vi.stubGlobal('fetch', spoolmanFetch);

    // Combining rename with invalid slotNumber must return 400 without touching Spoolman!
    const badSlot = await virtualPatch(new NextRequest('http://localhost/api/virtual-printers', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'vp1', name: 'Renamed Box', action: 'removeSlot', slotNumber: 'not-a-number' }),
    }));
    expect(badSlot.status).toBe(400);
    expect(spoolmanFetch).not.toHaveBeenCalled();

    // Combining rename with addSlot when already at MAX_SLOTS must return 400 without touching Spoolman!
    const maxSlots = await virtualPatch(new NextRequest('http://localhost/api/virtual-printers', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'vp1', name: 'Renamed Box', action: 'addSlot' }),
    }));
    expect(maxSlots.status).toBe(400);
    expect(spoolmanFetch).not.toHaveBeenCalled();

    // Non-string name in PATCH returns 400 without touching Spoolman!
    const badName = await virtualPatch(new NextRequest('http://localhost/api/virtual-printers', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'vp1', name: { bad: true } }),
    }));
    expect(badName.status).toBe(400);
    expect(spoolmanFetch).not.toHaveBeenCalled();

    // DELETE rejects malformed JSON.
    const badDel = await virtualDelete(new NextRequest('http://localhost/api/virtual-printers', {
      method: 'DELETE',
      body: '{bad',
    }));
    expect(badDel.status).toBe(400);
  });

  it('rejects malformed or non-object JSON in settings and automations routes', async () => {
    const req = (url: string, method: string, body: string) =>
      new NextRequest(url, { method, headers: { 'Content-Type': 'application/json' }, body });

    expect((await settingsPost(req('http://localhost/api/settings', 'POST', '[]'))).status).toBe(400);
    expect((await settingsPatch(req('http://localhost/api/settings', 'PATCH', 'null'))).status).toBe(400);
    expect((await settingsDelete(req('http://localhost/api/settings', 'DELETE', '{bad'))).status).toBe(400);
    expect((await automationsPost(req('http://localhost/api/automations', 'POST', '[]'))).status).toBe(400);
  });

  it('cancels the pre-flight probe response body and validates JSON in POST /api/auth/ha', async () => {
    const badJson = await authHaPost(new NextRequest('http://localhost/api/auth/ha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad',
    }));
    expect(badJson.status).toBe(400);

    const badUrl = await authHaPost(new NextRequest('http://localhost/api/auth/ha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ha_url: 'ftp://ha.local:8123' }),
    }));
    expect(badUrl.status).toBe(400);

    const cancel = vi.fn(async () => {});
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 401,
      ok: false,
      body: { cancel },
    } as unknown as Response)));

    const res = await authHaPost(new NextRequest('http://localhost/api/auth/ha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ha_url: 'http://ha.local:8123' }),
    }));
    expect(res.status).toBe(200);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed or non-object JSON in webhook, printers/setup, and logs routes, and includes usage_attention in errors filter', async () => {
    const req = (url: string, method: string, body: string) =>
      new NextRequest(url, { method, headers: { 'Content-Type': 'application/json' }, body });

    expect((await webhookPost(req('http://localhost/api/webhook', 'POST', '{bad'))).status).toBe(400);
    expect((await webhookPost(req('http://localhost/api/webhook', 'POST', '[]'))).status).toBe(400);
    expect((await printersSetupPost(req('http://localhost/api/printers/setup', 'POST', 'null'))).status).toBe(400);
    expect((await printersSetupDelete(req('http://localhost/api/printers/setup', 'DELETE', '{bad'))).status).toBe(400);
    expect((await logsPatch(req('http://localhost/api/logs', 'PATCH', '[]'))).status).toBe(400);
    expect((await logsDelete(req('http://localhost/api/logs', 'DELETE', '{bad'))).status).toBe(400);

    const res = await logsGet(new NextRequest('http://localhost/api/logs?filter=errors'));
    expect(res.status).toBe(200);
    expect(routeMocks.activityLogFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { type: { in: ['error', 'usage_attention'] } },
    }));
  });
});
