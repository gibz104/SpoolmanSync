import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';
import type { HAPrinter } from './api/homeassistant';
import type { Spool } from './api/spoolman';

/**
 * Assigning a spool and saving the tray's Bambu serial to it in one go (#104),
 * through the real POST /api/spools handler. The serial is checked on the
 * server against what the tray reports now, and is never taken from another
 * spool.
 */

const SERIAL = 'A1B2C3D4E5F60718';
const TRAY_KEY = 'p1s_ams_1_tray_1';

const { findUnique, createActivityLog, fromConnection } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  createActivityLog: vi.fn(),
  fromConnection: vi.fn(),
}));
vi.mock('@/lib/db', () => {
  const prisma = {
    settings: { findUnique },
    spoolmanConnection: { findFirst: async () => ({ url: 'http://spoolman' }) },
  };
  return { default: prisma, prisma };
});
vi.mock('@/lib/activity-log', () => ({ createActivityLog }));
vi.mock('@/lib/api/homeassistant', async importOriginal => ({
  ...await importOriginal<typeof import('./api/homeassistant')>(),
  HomeAssistantClient: { fromConnection },
}));

const { POST } = await import('@/app/api/spools/route');
const { SUGGEST_SPOOLS_KEY } = await import('./spool-suggestions');

function spool(id: number, extra: Record<string, string> = {}, vendor = 'Bambu Lab'): Spool {
  return {
    id,
    archived: false,
    remaining_weight: 1000,
    filament: { id, name: `F${id}`, material: 'PLA', color_hex: '042f56', vendor: { id: 1, name: vendor } },
    extra,
  } as unknown as Spool;
}

function printer(trayUuid = SERIAL): HAPrinter {
  return {
    brand: 'bambu_lab',
    entity_id: 'sensor.p1s_print_status',
    name: 'P1S',
    state: 'idle',
    prefix: 'p1s',
    ams_units: [{
      entity_id: 'sensor.p1s_ams_1',
      name: 'AMS 1',
      ams_number: 1,
      trays: [{
        entity_id: 'sensor.p1s_ams_1_tray_1',
        unique_id: TRAY_KEY,
        tray_number: 1,
        tray_uuid: trayUuid,
        name: 'Bambu PLA Basic',
        material: 'PLA',
        color: '#042F56FF',
      }],
    }],
    external_spools: [],
  };
}

/** Spoolman over HTTP; records every write. */
function installSpoolman(spools: Spool[]) {
  const patches: { id: number; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, opts: RequestInit = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
    if (url.endsWith('/info')) return json({ version: '0.27.1' });
    const one = url.match(/\/spool\/(\d+)$/);
    if (method === 'PATCH' && one) {
      patches.push({ id: Number(one[1]), body: JSON.parse(opts.body as string) });
      return json(spools.find(s => s.id === Number(one[1])));
    }
    if (one) return json(spools.find(s => s.id === Number(one[1])));
    if (/\/spool(\?.*)?$/.test(url)) return json(spools);
    return json({});
  }));
  return patches;
}

function settingOn(on: boolean) {
  findUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
    where.key === SUGGEST_SPOOLS_KEY ? { value: String(on) } : null);
}

async function assign(body: Record<string, unknown>) {
  const res = await POST({ json: async () => body } as unknown as NextRequest);
  return { status: res.status, body: await res.json() };
}

const tagWrites = (patches: { id: number; body: Record<string, unknown> }[]) =>
  patches.filter(p => (p.body.extra as Record<string, string> | undefined)?.tag !== undefined);

beforeEach(() => {
  findUnique.mockReset();
  createActivityLog.mockReset();
  fromConnection.mockReset();
  fromConnection.mockResolvedValue({
    discoverPrinters: async () => [printer()],
    getEntityIdToUniqueIdMap: async () => new Map(),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('POST /api/spools with saveSerial', () => {
  it('assigns the spool and saves the serial to it', async () => {
    settingOn(true);
    const patches = installSpoolman([spool(1)]);

    const res = await assign({ spoolId: 1, trayId: TRAY_KEY, saveSerial: true });

    expect(res.body).toMatchObject({ serialSaved: true, serialError: null });
    expect(patches.some(p => (p.body.extra as Record<string, string>).active_tray === JSON.stringify(TRAY_KEY))).toBe(true);
    expect(tagWrites(patches)).toEqual([{ id: 1, body: { extra: { tag: JSON.stringify(SERIAL) } } }]);
    expect(createActivityLog).toHaveBeenCalledWith(expect.objectContaining({ type: 'tag_stored' }));
  });

  it('assigns without saving the serial while the setting is off', async () => {
    settingOn(false);
    const patches = installSpoolman([spool(1)]);

    const res = await assign({ spoolId: 1, trayId: TRAY_KEY, saveSerial: true });

    expect(res.body.serialSaved).toBe(false);
    expect(res.body.serialError).toMatch(/turned off/);
    expect(patches).toHaveLength(1);
    expect(tagWrites(patches)).toEqual([]);
  });

  it('never takes the serial from a spool that has it', async () => {
    settingOn(true);
    const patches = installSpoolman([spool(1), spool(2, { tag: JSON.stringify(SERIAL) }, 'Polymaker')]);

    const res = await assign({ spoolId: 1, trayId: TRAY_KEY, saveSerial: true });

    expect(res.body.serialError).toMatch(/already has/);
    expect(tagWrites(patches)).toEqual([]);
  });

  it('checks the spool against what the tray reports now', async () => {
    settingOn(true);
    // The tray's spool was swapped for one with no serial since the dashboard loaded
    fromConnection.mockResolvedValue({ discoverPrinters: async () => [printer('0000000000000000')] });
    const patches = installSpoolman([spool(1)]);

    const res = await assign({ spoolId: 1, trayId: TRAY_KEY, saveSerial: true });

    expect(res.body.serialError).toMatch(/no Bambu spool serial/);
    expect(tagWrites(patches)).toEqual([]);
  });

  it('leaves an assignment without saveSerial as it was', async () => {
    settingOn(true);
    const patches = installSpoolman([spool(1)]);

    const res = await assign({ spoolId: 1, trayId: TRAY_KEY });

    expect(res.body).not.toHaveProperty('serialSaved');
    expect(fromConnection).not.toHaveBeenCalled();
    expect(tagWrites(patches)).toEqual([]);
  });
});
