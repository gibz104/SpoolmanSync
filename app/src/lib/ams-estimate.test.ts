import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { HomeAssistantClient, amsRemainingWeightGrams, type HAState } from './api/homeassistant';
import { SpoolmanClient } from './api/spoolman';
import { POST } from '@/app/api/spools/ams-estimate/route';

vi.mock('@/lib/db', () => ({
  default: {
    spoolmanConnection: { findFirst: async () => ({ url: 'http://spoolman' }) },
  },
}));
vi.mock('@/lib/activity-log', () => ({ createActivityLog: vi.fn() }));
vi.mock('@/lib/alerts', () => ({ checkAndUpdateAlerts: vi.fn(async () => []) }));

const entityId = 'sensor.h2s_ams_1_tray_1_2';
const uniqueId = 'H2S_123_AMS_456_tray_1';
const serial = 'A0B1C2D3';

function trayState(attributes: Record<string, unknown> = {}, state = 'Bambu PLA Basic'): HAState {
  return {
    entity_id: entityId,
    state,
    attributes: { tray_uuid: serial, remain_enabled: true, remain: 16, remaining_weight_g: 165, ...attributes },
    last_changed: '',
    last_updated: '',
  };
}

describe('AMS weight estimate', () => {
  it('uses the gram estimate, including zero on a Bambu RFID spool, rounded to 0.1g', () => {
    expect(amsRemainingWeightGrams(trayState())).toBe(165);
    expect(amsRemainingWeightGrams(trayState({ remaining_weight_g: 0 }))).toBe(0);
    expect(amsRemainingWeightGrams(trayState({ remaining_weight_g: 165.34 }))).toBe(165.3);
  });

  it.each([
    { tray_uuid: '00000000', remaining_weight_g: 0 },
    { tray_uuid: undefined },
    { remain_enabled: false },
    { empty: true },
    { unknown: true },
    { remaining_weight_g: undefined },
    { remaining_weight_g: null },
    { remaining_weight_g: -1 },
    { remaining_weight_g: Infinity },
  ])('omits unsupported or invalid readings (%j)', (attributes) => {
    expect(amsRemainingWeightGrams(trayState(attributes))).toBeUndefined();
  });

  it('omits unavailable trays', () => {
    expect(amsRemainingWeightGrams(trayState({}, 'unavailable'))).toBeUndefined();
  });
});

describe('applying an AMS estimate', () => {
  const discoverPrinters = vi.fn();
  const getSpool = vi.spyOn(SpoolmanClient.prototype, 'getSpool');
  const updateSpool = vi.spyOn(SpoolmanClient.prototype, 'updateSpool');
  vi.spyOn(HomeAssistantClient, 'fromConnection').mockImplementation(async () => {
    const client = new HomeAssistantClient('http://ha');
    client.discoverPrinters = discoverPrinters;
    return client;
  });

  function discoverTray(attributes: Record<string, unknown> = {}, printerState?: string) {
    const state = trayState(attributes);
    discoverPrinters.mockResolvedValue([{
      brand: 'bambu_lab',
      ...(printerState !== undefined ? { state: printerState } : {}),
      ams_units: [{ trays: [{
        entity_id: entityId,
        unique_id: uniqueId,
        tray_uuid: state.attributes.tray_uuid,
        remaining_weight_g: amsRemainingWeightGrams(state),
      }] }],
    }]);
  }

  function post(overrides: Record<string, unknown> = {}) {
    return POST(new NextRequest('http://app/api/spools/ams-estimate', {
      method: 'POST',
      body: JSON.stringify({ spoolId: 7, trayId: entityId, trayUuid: serial, ...overrides }),
    }));
  }

  const spool = {
    id: 7,
    filament: {
      id: 1,
      name: 'PLA Basic',
      material: 'PLA',
      density: 1.24,
      diameter: 1.75,
      vendor: null,
      color_hex: null,
      multi_color_hexes: null,
      multi_color_direction: null,
    },
    initial_weight: 1000,
    remaining_weight: 300,
    used_weight: 700,
    archived: false,
    registered: '',
    extra: { active_tray: JSON.stringify(uniqueId), tag: JSON.stringify(serial.toLowerCase()) },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    discoverTray();
    getSpool.mockResolvedValue(spool);
    updateSpool.mockResolvedValue({ ...spool, remaining_weight: 165 });
  });

  it('updates only the remaining filament weight using the current HA reading', async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(updateSpool).toHaveBeenCalledExactlyOnceWith(7, { remaining_weight: 165 });
    expect((await response.json()).spool.remaining_weight).toBe(165);
  });

  it('rejects a changed assignment', async () => {
    getSpool.mockResolvedValue({ ...spool, extra: { active_tray: JSON.stringify('another-tray') } });
    expect((await post()).status).toBe(409);
    expect(updateSpool).not.toHaveBeenCalled();
  });

  it('rejects a different spool in the tray', async () => {
    discoverTray({ tray_uuid: 'B0C1D2E3' });
    expect((await post()).status).toBe(409);
    expect(updateSpool).not.toHaveBeenCalled();
  });

  it('rejects a generic spool even when HA reports a zero gram reading', async () => {
    discoverTray({ tray_uuid: '00000000', remaining_weight_g: 0 });
    expect((await post()).status).toBe(409);
    expect(updateSpool).not.toHaveBeenCalled();
  });

  it('matches trays by stable unique_id as well as entity_id', async () => {
    const response = await post({ trayId: uniqueId });
    expect(response.status).toBe(200);
    expect(updateSpool).toHaveBeenCalledExactlyOnceWith(7, { remaining_weight: 165 });
  });

  it('skips Spoolman PATCH when remaining_weight already matches the estimate', async () => {
    getSpool.mockResolvedValue({ ...spool, remaining_weight: 165 });
    const response = await post();
    expect(response.status).toBe(200);
    expect(updateSpool).not.toHaveBeenCalled();
  });

  it('rejects when the assigned spool has a different saved serial tag', async () => {
    getSpool.mockResolvedValue({ ...spool, extra: { active_tray: JSON.stringify(uniqueId), tag: JSON.stringify('deadbeef') } });
    expect((await post()).status).toBe(409);
    expect(updateSpool).not.toHaveBeenCalled();
  });

  it.each(['running', 'printing', 'paused', 'prepare', 'pause'])(
    'returns 409 when the printer is actively printing (state=%s)',
    async (printerState) => {
      discoverTray({}, printerState);
      const response = await post();
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: 'Cannot apply AMS weight estimate while the printer is actively printing.',
      });
      expect(getSpool).not.toHaveBeenCalled();
      expect(updateSpool).not.toHaveBeenCalled();
    },
  );

  it.each(['idle', 'finish', 'finished', 'failed', 'stopped', 'cancelled', 'canceled'])(
    'allows applying AMS estimate when printer state is %s',
    async (printerState) => {
      discoverTray({}, printerState);
      const response = await post();
      expect(response.status).toBe(200);
      expect(updateSpool).toHaveBeenCalledExactlyOnceWith(7, { remaining_weight: 165 });
    },
  );
});
