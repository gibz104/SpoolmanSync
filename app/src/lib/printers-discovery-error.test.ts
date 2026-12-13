import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { HomeAssistantClient } from './api/homeassistant';
import { SpoolmanClient } from './api/spoolman';
import { GET } from '@/app/api/printers/route';

const mockSpoolmanConnFindFirst = vi.fn();
const mockSettingsFindUnique = vi.fn();
const mockAutomationFindMany = vi.fn();

vi.mock('@/lib/db', () => ({
  default: {
    spoolmanConnection: {
      findFirst: (...args: unknown[]) => mockSpoolmanConnFindFirst(...args),
    },
    settings: {
      findUnique: (...args: unknown[]) => mockSettingsFindUnique(...args),
    },
    automation: {
      findMany: (...args: unknown[]) => mockAutomationFindMany(...args),
    },
  },
}));

const mockGetHiddenPrinters = vi.fn<() => Promise<{ entryId: string; title: string }[]>>(async () => []);
vi.mock('@/app/api/printers/setup/route', () => ({
  getHiddenPrinters: () => mockGetHiddenPrinters(),
}));

const mockGetVirtualPrinters = vi.fn<() => Promise<Array<{ id: string; name: string; slots: Array<{ id: string; number: number }>; humidityEntityId?: string; temperatureEntityId?: string }>>>(
  async () => [{ id: 'vp1', name: 'Dry Box', slots: [{ id: 's1', number: 1 }] }]
);
const mockVirtualPrintersToHAPrinters = vi.fn((...args: unknown[]) => {
  void args;
  return [{
    brand: 'virtual',
    is_virtual: true,
    entity_id: 'virtual_vp1',
    name: 'Dry Box',
    state: 'idle',
    prefix: 'virtual_vp1',
    ams_units: [],
    external_spools: [],
  }];
});
vi.mock('@/lib/virtual-printers', () => ({
  getVirtualPrinters: () => mockGetVirtualPrinters(),
  virtualPrintersToHAPrinters: (vps: unknown, states: unknown) => mockVirtualPrintersToHAPrinters(vps, states),
  migrateVirtualKeys: vi.fn(async () => {}),
  withVirtualLock: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('@/lib/moisture', () => ({
  evaluateUnitMoisture: vi.fn(() => null),
  getMoistureConfig: vi.fn(async () => ({ enabled: false, overrideMaxHumidity: null })),
  syncHumidityAlerts: vi.fn(async () => {}),
}));

const samplePrinter = {
  brand: 'bambu_lab' as const,
  entity_id: 'sensor.p1s_01p_print_status',
  name: 'P1S',
  state: 'idle',
  prefix: 'p1s_01p',
  ams_units: [],
  external_spools: [],
};

describe('GET /api/printers error surfacing and discoverOnly mode (#116)', () => {
  const discoverPrinters = vi.fn();
  const getStates = vi.fn();
  const getStatesForEntities = vi.fn();
  const getSpools = vi.spyOn(SpoolmanClient.prototype, 'getSpools');

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetHiddenPrinters.mockResolvedValue([]);
    mockGetVirtualPrinters.mockResolvedValue([{ id: 'vp1', name: 'Dry Box', slots: [{ id: 's1', number: 1 }] }]);
    mockSpoolmanConnFindFirst.mockResolvedValue({ url: 'https://spoolman.local' });
    mockSettingsFindUnique.mockResolvedValue(null);
    mockAutomationFindMany.mockResolvedValue([]);
    getStates.mockRejectedValue(new Error('global /api/states should not be called'));
    getStatesForEntities.mockResolvedValue([]);
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockImplementation(async () => {
      const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
      client.discoverPrinters = discoverPrinters;
      client.getStates = getStates;
      client.getStatesForEntities = getStatesForEntities;
      return client;
    });
  });

  it('returns real HA printers on ?discoverOnly=true even when Spoolman fails and excludes virtual printers', async () => {
    discoverPrinters.mockResolvedValue([samplePrinter]);
    getSpools.mockRejectedValue(new Error('connect ECONNREFUSED'));

    const res = await GET(new NextRequest('http://app/api/printers?discoverOnly=true'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.printers).toEqual([samplePrinter]);
    expect(getSpools).not.toHaveBeenCalled();
  });

  it('returns 502 with a clear Home Assistant error when discoverPrinters throws without echoing raw upstream bodies', async () => {
    discoverPrinters.mockRejectedValue(new Error('HA WebSocket failed: <html>502 Bad Gateway</html>'));

    const res = await GET(new NextRequest('http://app/api/printers?discoverOnly=true'));
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toContain('Home Assistant');
    expect(body.error).toContain('WebSocket');
    expect(body.error).not.toContain('<html>');
  });

  it('returns 502 with a Spoolman error when Spoolman fails on the full dashboard query', async () => {
    discoverPrinters.mockResolvedValue([samplePrinter]);
    getSpools.mockRejectedValue(new Error('Spoolman API error: 400 - SPOOLMAN_ALLOWED_HOSTS rejected host'));

    const res = await GET(new NextRequest('http://app/api/printers'));
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toContain('SPOOLMAN_ALLOWED_HOSTS');
  });

  it('warns when all discovered printers are filtered out by hidden_printers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    discoverPrinters.mockResolvedValue([{ ...samplePrinter, entry_id: 'entry_p1s' }]);
    mockGetHiddenPrinters.mockResolvedValue([{ entryId: 'entry_p1s', title: 'P1S' }]);

    const res = await GET(new NextRequest('http://app/api/printers?discoverOnly=true'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.printers).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('All 1 discovered printer(s) are hidden'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('entry_p1s'));
    warn.mockRestore();
  });

  it('fetches deduplicated virtual printer linked sensors via getStatesForEntities and passes the Map to virtualPrintersToHAPrinters', async () => {
    discoverPrinters.mockResolvedValue([samplePrinter]);
    getSpools.mockResolvedValue([]);
    mockGetVirtualPrinters.mockResolvedValue([
      {
        id: 'vp1',
        name: 'Dry Box 1',
        slots: [{ id: 's1', number: 1 }],
        humidityEntityId: 'sensor.drybox_humidity',
        temperatureEntityId: 'sensor.drybox_temp',
      },
      {
        id: 'vp2',
        name: 'Dry Box 2',
        slots: [{ id: 's2', number: 1 }],
        humidityEntityId: 'sensor.drybox_humidity',
      },
    ]);
    const humidityState = {
      entity_id: 'sensor.drybox_humidity',
      state: '25',
      attributes: {},
      last_changed: '2026-12-13T00:00:00Z',
      last_updated: '2026-12-13T00:00:00Z',
    };
    const tempState = {
      entity_id: 'sensor.drybox_temp',
      state: '24.2',
      attributes: { unit_of_measurement: '°C' },
      last_changed: '2026-12-13T00:00:00Z',
      last_updated: '2026-12-13T00:00:00Z',
    };
    getStatesForEntities.mockResolvedValue([humidityState, tempState]);

    const res = await GET(new NextRequest('http://app/api/printers'));
    expect(res.status).toBe(200);
    expect(getStates).not.toHaveBeenCalled();
    expect(getStatesForEntities).toHaveBeenCalledWith(['sensor.drybox_humidity', 'sensor.drybox_temp']);
    const passedMap = mockVirtualPrintersToHAPrinters.mock.calls[0]?.[1];
    expect(passedMap).toBeInstanceOf(Map);
    expect((passedMap as Map<string, unknown>).get('sensor.drybox_humidity')).toEqual(humidityState);
    expect((passedMap as Map<string, unknown>).get('sensor.drybox_temp')).toEqual(tempState);
  });
});

describe('HomeAssistantClient.discoverPrinters zero-printer diagnostics (#116)', () => {
  it('warns clearly when bambu_lab print_status is disabled in Home Assistant', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new HomeAssistantClient('http://ha', 'token');
    vi.spyOn(client, 'getEntityAndDeviceRegistry').mockResolvedValue({
      entities: [
        {
          entity_id: 'sensor.p1s_01p_print_status',
          platform: 'bambu_lab',
          device_id: 'dev_p1s',
          translation_key: 'print_status',
          translation_placeholders: null,
          disabled_by: 'user',
          unique_id: 'P1S_01P_print_status',
        },
        {
          entity_id: 'sensor.p1s_01p_ams_1_tray_2',
          platform: 'bambu_lab',
          device_id: 'dev_ams1',
          translation_key: 'tray_2',
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P1S_01P_ams_1_tray_2',
        },
      ],
      devices: [],
    });
    vi.spyOn(client, 'getStates').mockResolvedValue([]);

    const printers = await client.discoverPrinters();
    expect(printers).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disabled bambu_lab print_status'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sensor.p1s_01p_print_status'));
    warn.mockRestore();
  });

  it('logs sample sensor keys and ids when bambu_lab entities exist without print_status', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new HomeAssistantClient('http://ha', 'token');
    vi.spyOn(client, 'getEntityAndDeviceRegistry').mockResolvedValue({
      entities: [
        {
          entity_id: 'sensor.p1s_01p_status_new',
          platform: 'bambu_lab',
          device_id: 'dev_p1s',
          translation_key: 'printer_status',
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P1S_01P_status_new',
        },
        {
          entity_id: 'sensor.p1s_01p_mystery',
          platform: 'bambu_lab',
          device_id: 'dev_p1s',
          translation_key: null,
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P1S_01P_mystery',
        },
      ],
      devices: [],
    });
    vi.spyOn(client, 'getStates').mockResolvedValue([]);

    const printers = await client.discoverPrinters();
    expect(printers).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sample sensors: key:printer_status, id:sensor.p1s_01p_mystery'));
    warn.mockRestore();
  });

  it('warns when a bambu_lab print_status entity has no device_id', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new HomeAssistantClient('http://ha', 'token');
    vi.spyOn(client, 'getEntityAndDeviceRegistry').mockResolvedValue({
      entities: [
        {
          entity_id: 'sensor.p1s_01p_print_status',
          platform: 'bambu_lab',
          device_id: null,
          translation_key: 'print_status',
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P1S_01P_print_status',
        },
      ],
      devices: [],
    });
    vi.spyOn(client, 'getStates').mockResolvedValue([]);

    const printers = await client.discoverPrinters();
    expect(printers).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no device_id (sensor.p1s_01p_print_status)'));
    warn.mockRestore();
  });

  it('warns with total entity count when no bambu_lab or ha_creality_ws entities are present', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new HomeAssistantClient('http://ha', 'token');
    vi.spyOn(client, 'getEntityAndDeviceRegistry').mockResolvedValue({
      entities: [
        {
          entity_id: 'sensor.sun_next_dawn',
          platform: 'sun',
          device_id: null,
          translation_key: null,
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'sun_next_dawn',
        },
      ],
      devices: [],
    });
    vi.spyOn(client, 'getStates').mockResolvedValue([]);

    const printers = await client.discoverPrinters();
    expect(printers).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 total entity(ies), 0 bambu_lab, 0 ha_creality_ws'));
    warn.mockRestore();
  });

  it('emits no warnings when a printer is discovered normally', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new HomeAssistantClient('http://ha', 'token');
    vi.spyOn(client, 'getEntityAndDeviceRegistry').mockResolvedValue({
      entities: [
        {
          entity_id: 'sensor.p1s_01p_print_status',
          platform: 'bambu_lab',
          device_id: 'dev_p1s',
          translation_key: 'print_status',
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P1S_01P_print_status',
        },
      ],
      devices: [{ id: 'dev_p1s', name: 'P1S', name_by_user: null, manufacturer: 'Bambu Lab', model: 'P1S', via_device_id: null, identifiers: [['bambu_lab', '01P']], config_entries: ['entry_p1s'] }],
    });
    vi.spyOn(client, 'getStates').mockResolvedValue([
      { entity_id: 'sensor.p1s_01p_print_status', state: 'idle', attributes: {}, last_changed: '2026-12-12T00:00:00Z', last_updated: '2026-12-12T00:00:00Z' },
    ]);

    const printers = await client.discoverPrinters();
    expect(printers).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
