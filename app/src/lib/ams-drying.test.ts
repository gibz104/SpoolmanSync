import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  actionableDryingBlockers,
  formatDryingBlockedReason,
  recommendDryingSettings,
  validateStartDrying,
} from './ams-drying';

vi.mock('@/lib/db', () => ({ default: {} }));
const mockCreateActivityLog = vi.fn();
vi.mock('@/lib/activity-log', () => ({
  createActivityLog: (...args: unknown[]) => mockCreateActivityLog(...args),
}));

const { HomeAssistantClient } = await import('./api/homeassistant');
const { POST: dryingPost } = await import('@/app/api/printers/drying/route');

describe('recommendDryingSettings', () => {
  it('caps a mixed PLA + PETG AMS at PLA temperature to avoid softening PLA', () => {
    const rec = recommendDryingSettings(['PETG', 'PLA Basic'], 65);
    expect(rec.temp).toBe(50);
    expect(rec.safeMaxTemp).toBe(55);
    expect(rec.limitedByMaterial).toBe('PLA');
    expect(rec.hardwareLimited).toBeUndefined();
  });

  it('normalizes hyphenated prefixes and Support for PLA safely', () => {
    expect(recommendDryingSettings(['PLA-Silk'], 65)).toMatchObject({ temp: 50, safeMaxTemp: 55, duration: 8 });
    expect(recommendDryingSettings(['PLA-Matte'], 65)).toMatchObject({ temp: 50, safeMaxTemp: 55, duration: 8 });
    expect(recommendDryingSettings(['PLA-Wood'], 65)).toMatchObject({ temp: 50, safeMaxTemp: 55, duration: 8 });
    expect(recommendDryingSettings(['Support for PLA'], 65)).toMatchObject({ temp: 50, safeMaxTemp: 55, duration: 8 });
    expect(recommendDryingSettings(['TPU-95A'], 65)).toMatchObject({ temp: 55, safeMaxTemp: 60, duration: 8 });
    expect(recommendDryingSettings(['PETG-Pro'], 65)).toMatchObject({ temp: 65, safeMaxTemp: 65, duration: 8 });
    expect(recommendDryingSettings(['ABS-Plus'], 85)).toMatchObject({ temp: 80, safeMaxTemp: 80, duration: 8 });
    expect(recommendDryingSettings(['PA12-CF'], 85)).toMatchObject({ temp: 80, safeMaxTemp: 85, duration: 12 });

    const mixedSilk = recommendDryingSettings(['PETG', 'PLA-Silk'], 65);
    expect(mixedSilk.temp).toBe(50);
    expect(mixedSilk.safeMaxTemp).toBe(55);
    expect(mixedSilk.limitedByMaterial).toBe('PLA');

    const mixedSupport = recommendDryingSettings(['PETG', 'Support for PLA'], 65);
    expect(mixedSupport.temp).toBe(50);
    expect(mixedSupport.safeMaxTemp).toBe(55);
    expect(mixedSupport.limitedByMaterial).toBe('PLA');
  });

  it('treats non-empty unrecognized materials conservatively as PLA-safe and warns when mixed with hotter spools', () => {
    const solo = recommendDryingSettings(['Unknown'], 65);
    expect(solo.temp).toBe(50);
    expect(solo.safeMaxTemp).toBe(55);
    expect(solo.duration).toBe(6);
    expect(solo.limitedByMaterial).toBeUndefined();

    const mixed = recommendDryingSettings(['PETG', 'Unknown'], 65);
    expect(mixed.temp).toBe(50);
    expect(mixed.safeMaxTemp).toBe(55);
    expect(mixed.duration).toBe(8);
    expect(mixed.limitedByMaterial).toMatch(/Unknown/i);
  });

  it('computes safeMaxTemp as the minimum across all loaded spools regardless of order on temp ties', () => {
    const pcThenAbs = recommendDryingSettings(['PC', 'ABS'], 85);
    const absThenPc = recommendDryingSettings(['ABS', 'PC'], 85);

    expect(pcThenAbs.temp).toBe(80);
    expect(absThenPc.temp).toBe(80);
    expect(pcThenAbs.safeMaxTemp).toBe(80);
    expect(absThenPc.safeMaxTemp).toBe(80);
  });

  it('caps high-temp materials at 65C on AMS 2 Pro and allows 80C on AMS HT', () => {
    const pro = recommendDryingSettings(['PA-CF'], 65);
    expect(pro.temp).toBe(65);
    expect(pro.duration).toBe(12);
    expect(pro.hardwareLimited).toBe(true);

    const ht = recommendDryingSettings(['PA-CF'], 85);
    expect(ht.temp).toBe(80);
    expect(ht.duration).toBe(12);
    expect(ht.hardwareLimited).toBeUndefined();
  });

  it('returns safe defaults for an empty AMS', () => {
    const rec = recommendDryingSettings([], 65);
    expect(rec.temp).toBe(55);
    expect(rec.duration).toBe(8);
  });
});

describe('validateStartDrying', () => {
  it('validates ranges and rejects temps above hardware max', () => {
    const ok = validateStartDrying({ deviceId: 'dev_ams1', temp: 55, duration: 8, rotateTray: true, maxHardwareTemp: 65 });
    expect(ok).toEqual({
      ok: true,
      payload: { device_id: 'dev_ams1', temp: 55, duration: 8, rotate_tray: true },
    });

    const tooHot = validateStartDrying({ deviceId: 'dev_ams1', temp: 80, duration: 8, rotateTray: false, maxHardwareTemp: 65 });
    expect(tooHot.ok).toBe(false);

    const badDur = validateStartDrying({ deviceId: 'dev_ams1', temp: 50, duration: 30, rotateTray: false, maxHardwareTemp: 65 });
    expect(badDur.ok).toBe(false);
  });

  it('strictly requires finite numbers for temp and duration (rejects booleans, strings, null, NaN)', () => {
    expect(validateStartDrying({ deviceId: 'dev_ams1', temp: 50, duration: true, rotateTray: false, maxHardwareTemp: 65 }).ok).toBe(false);
    expect(validateStartDrying({ deviceId: 'dev_ams1', temp: '50', duration: 8, rotateTray: false, maxHardwareTemp: 65 }).ok).toBe(false);
    expect(validateStartDrying({ deviceId: 'dev_ams1', temp: 50, duration: '8', rotateTray: false, maxHardwareTemp: 65 }).ok).toBe(false);
    expect(validateStartDrying({ deviceId: 'dev_ams1', temp: null, duration: 8, rotateTray: false, maxHardwareTemp: 65 }).ok).toBe(false);
    expect(validateStartDrying({ deviceId: 'dev_ams1', temp: 50, duration: NaN, rotateTray: false, maxHardwareTemp: 65 }).ok).toBe(false);
    expect(validateStartDrying({ deviceId: 'dev_ams1', temp: Infinity, duration: 8, rotateTray: false, maxHardwareTemp: 65 }).ok).toBe(false);
  });
});

describe('POST /api/printers/drying route guards', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockCreateActivityLog.mockReset();
  });

  it('rejects malformed JSON, non-object bodies, and invalid deviceId path segments with 400', async () => {
    const badJson = new NextRequest('http://localhost/api/printers/drying', {
      method: 'POST',
      body: '{invalid',
    });
    expect((await dryingPost(badJson)).status).toBe(400);

    const arrayBody = new NextRequest('http://localhost/api/printers/drying', {
      method: 'POST',
      body: JSON.stringify(['start']),
    });
    expect((await dryingPost(arrayBody)).status).toBe(400);

    const badDevice = new NextRequest('http://localhost/api/printers/drying', {
      method: 'POST',
      body: JSON.stringify({ action: 'start', deviceId: '../bad/device', temp: 50, duration: 6 }),
    });
    expect((await dryingPost(badDevice)).status).toBe(400);
  });

  it.each(['unavailable', 'unknown', 'offline', 'slicing', 'init'])(
    'blocks starting drying when printer state is %s',
    async (state) => {
      const mockClient = {
        discoverPrinters: vi.fn().mockResolvedValue([
          {
            brand: 'bambu_lab',
            name: 'X1C',
            state,
            ams_units: [{ device_id: 'dev_ams1', name: 'AMS 1', can_dry: true, max_drying_temp: 65, trays: [] }],
            external_spools: [],
          },
        ]),
        callService: vi.fn(),
      };
      vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(mockClient as unknown as InstanceType<typeof HomeAssistantClient>);

      const req = new NextRequest('http://localhost/api/printers/drying', {
        method: 'POST',
        body: JSON.stringify({ action: 'start', deviceId: 'dev_ams1', temp: 50, duration: 6 }),
      });
      const res = await dryingPost(req);
      expect(res.status).toBe(400);
      expect(mockClient.callService).not.toHaveBeenCalled();
    }
  );

  it('returns a generic 500 error on unexpected failures without leaking raw exception details', async () => {
    const mockClient = {
      discoverPrinters: vi.fn().mockResolvedValue([
        {
          brand: 'bambu_lab',
          name: 'X1C',
          state: 'idle',
          ams_units: [{ device_id: 'dev_ams1', name: 'AMS 1', can_dry: true, max_drying_temp: 65, trays: [] }],
          external_spools: [],
        },
      ]),
      callService: vi.fn().mockRejectedValue(new Error('ECONNREFUSED 10.1.2.3:8123 secret-internal-detail')),
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(mockClient as unknown as InstanceType<typeof HomeAssistantClient>);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const req = new NextRequest('http://localhost/api/printers/drying', {
      method: 'POST',
      body: JSON.stringify({ action: 'start', deviceId: 'dev_ams1', temp: 50, duration: 6 }),
    });
    const res = await dryingPost(req);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('Failed to send drying command');
    expect(body.error).not.toContain('10.1.2.3');
  });

  it('surfaces Home Assistant HTTP 400 ServiceValidationError messages and allows 85C on AMS 3H', async () => {
    const mockClient = {
      discoverPrinters: vi.fn().mockResolvedValue([
        {
          brand: 'bambu_lab',
          name: 'A1',
          state: 'idle',
          ams_units: [{ device_id: 'dev_ams3h', name: 'AMS 3H', can_dry: true, max_drying_temp: 85, trays: [] }],
          external_spools: [],
        },
      ]),
      callService: vi.fn()
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error(
          'HA API error: 400 - {"message":"Printer firmware does not support starting or stopping AMS drying remotely."}'
        )),
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(mockClient as unknown as InstanceType<typeof HomeAssistantClient>);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const ok85 = await dryingPost(new NextRequest('http://localhost/api/printers/drying', {
      method: 'POST',
      body: JSON.stringify({ action: 'start', deviceId: 'dev_ams3h', temp: 85, duration: 6 }),
    }));
    expect(ok85.status).toBe(200);
    expect(mockClient.callService).toHaveBeenCalledWith('bambu_lab', 'start_filament_drying', {
      device_id: 'dev_ams3h',
      temp: 85,
      duration: 6,
      rotate_tray: false,
    });

    const validationErr = await dryingPost(new NextRequest('http://localhost/api/printers/drying', {
      method: 'POST',
      body: JSON.stringify({ action: 'start', deviceId: 'dev_ams3h', temp: 65, duration: 4 }),
    }));
    expect(validationErr.status).toBe(400);
    expect(await validationErr.json()).toEqual({
      error: 'Printer firmware does not support starting or stopping AMS drying remotely.',
    });

    // Non-JSON HA 422 response falls back to generic rejected-command error
    mockClient.callService.mockRejectedValueOnce(new Error('HA API error: 422 - Unprocessable Entity'));
    const err422 = await dryingPost(new NextRequest('http://localhost/api/printers/drying', {
      method: 'POST',
      body: JSON.stringify({ action: 'start', deviceId: 'dev_ams3h', temp: 65, duration: 4 }),
    }));
    expect(err422.status).toBe(500);
    expect((await err422.json()).error).toMatch(/rejected the drying command/i);
  });
});

describe('drying_blocked reason formatting', () => {
  it('maps known ha-bambulab reason codes, ignores prototype keys safely, and filters non-actionable values', () => {
    expect(formatDryingBlockedReason('insufficient_power_need_plugin_power'))
      .toBe('Not enough power: plug-in power needed');
    expect(formatDryingBlockedReason('filament_at_ams_outlet_manual_unload'))
      .toBe('Filament is in the AMS outlet: unload it by hand');
    expect(formatDryingBlockedReason('future_blocker_reason')).toBe('Future blocker reason');
    expect(formatDryingBlockedReason('toString')).toBe('Tostring');
    expect(formatDryingBlockedReason('constructor')).toBe('Constructor');
    expect(formatDryingBlockedReason('none')).toBe('');

    expect(actionableDryingBlockers(['none', 'drying_in_progress', 'insufficient_power', 'ams_busy', 'ams_busy']))
      .toEqual(['Not enough power', 'AMS is busy']);
  });
});
