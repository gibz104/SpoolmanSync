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

vi.mock('@/app/api/printers/setup/route', () => ({
  getHiddenPrinters: vi.fn(async () => []),
}));

vi.mock('@/lib/virtual-printers', () => ({
  getVirtualPrinters: vi.fn(async () => [{ id: 'vp1', name: 'Dry Box', slots: [{ id: 's1', number: 1 }] }]),
  virtualPrintersToHAPrinters: vi.fn(() => [{
    brand: 'virtual',
    is_virtual: true,
    entity_id: 'virtual_vp1',
    name: 'Dry Box',
    state: 'idle',
    prefix: 'virtual_vp1',
    ams_units: [],
    external_spools: [],
  }]),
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
  const getSpools = vi.spyOn(SpoolmanClient.prototype, 'getSpools');

  beforeEach(() => {
    vi.clearAllMocks();
    mockSpoolmanConnFindFirst.mockResolvedValue({ url: 'https://spoolman.local' });
    mockSettingsFindUnique.mockResolvedValue(null);
    mockAutomationFindMany.mockResolvedValue([]);
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockImplementation(async () => {
      const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
      client.discoverPrinters = discoverPrinters;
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
});

describe('HomeAssistantClient.discoverPrinters disabled print_status diagnostics (#116)', () => {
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
});
