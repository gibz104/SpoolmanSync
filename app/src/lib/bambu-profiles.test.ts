import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { FALLBACK_BAMBU_PROFILES, parseBambuFilamentData } from './bambu-profiles';

vi.mock('@/lib/db', () => ({ default: { spoolmanConnection: { findFirst: vi.fn() } } }));

const { GET: profilesGet, POST: profilesPost } = await import('@/app/api/printers/bambu-profiles/route');

describe('parseBambuFilamentData', () => {
  it('unwraps HA service_response, clamps temperatures to 160-300C, and sorts by name', () => {
    const parsed = parseBambuFilamentData({
      changed_states: [],
      service_response: {
        GFB60: {
          name: 'PolyLite ABS',
          filament_vendor: 'Polymaker',
          filament_type: 'ABS',
          nozzle_temperature_range_low: 245,
          nozzle_temperature_range_high: 265,
        },
        GFA00: {
          name: 'Bambu PLA Basic',
          filament_vendor: 'Bambu Lab',
          filament_type: 'PLA',
          nozzle_temperature_range_low: 190,
          nozzle_temperature_range_high: 240,
        },
        CUSTOM_PPS: {
          name: 'Custom PPS-CF',
          filament_vendor: 'User',
          filament_type: 'PPS-CF',
          nozzle_temperature_range_low: 310,
          nozzle_temperature_range_high: 330,
        },
        'bad id!': {
          name: 'Ignored',
        },
      },
    });

    expect(parsed).toEqual([
      {
        id: 'GFA00',
        name: 'Bambu PLA Basic',
        vendor: 'Bambu Lab',
        type: 'PLA',
        minTemp: 190,
        maxTemp: 240,
      },
      {
        id: 'CUSTOM_PPS',
        name: 'Custom PPS-CF',
        vendor: 'User',
        type: 'PPS-CF',
        minTemp: 300,
        maxTemp: 300,
      },
      {
        id: 'GFB60',
        name: 'PolyLite ABS',
        vendor: 'Polymaker',
        type: 'ABS',
        minTemp: 245,
        maxTemp: 265,
      },
    ]);
  });

  it('handles flat maps and string-only entries safely', () => {
    const parsed = parseBambuFilamentData({
      GFL99: 'Generic PLA',
      empty: null,
    });
    expect(parsed).toEqual([{ id: 'GFL99', name: 'Generic PLA', vendor: '', type: '' }]);
    expect(FALLBACK_BAMBU_PROFILES.length).toBeGreaterThan(10);
  });

  it('never falls back to scanning root when service_response property exists', () => {
    expect(parseBambuFilamentData({
      service_response: null,
      GFL99: 'Should Not Be Scanned',
    })).toEqual([]);

    expect(parseBambuFilamentData({
      service_response: 'not-valid-json',
      GFL99: 'Should Not Be Scanned',
    })).toEqual([]);
  });

  it('parses JSON strings inside service_response and unwraps filaments, data, or single deviceId containers', () => {
    const jsonStringWrapped = parseBambuFilamentData({
      service_response: JSON.stringify({
        GFA00: { name: 'Bambu PLA Basic', filament_vendor: 'Bambu Lab', filament_type: 'PLA' },
      }),
    });
    expect(jsonStringWrapped).toEqual([
      { id: 'GFA00', name: 'Bambu PLA Basic', vendor: 'Bambu Lab', type: 'PLA' },
    ]);

    const filamentsWrapped = parseBambuFilamentData({
      service_response: {
        filaments: {
          GFG99: { name: 'Generic PETG', type: 'PETG' },
        },
      },
    });
    expect(filamentsWrapped).toEqual([
      { id: 'GFG99', name: 'Generic PETG', vendor: '', type: 'PETG' },
    ]);

    const dataWrapped = parseBambuFilamentData({
      service_response: {
        data: {
          GFB99: { name: 'Generic ABS', type: 'ABS' },
        },
      },
    });
    expect(dataWrapped).toEqual([
      { id: 'GFB99', name: 'Generic ABS', vendor: '', type: 'ABS' },
    ]);

    const deviceWrapped = parseBambuFilamentData({
      service_response: {
        dev_x1c_123: {
          GFA00: { name: 'Bambu PLA Basic', type: 'PLA' },
          GFB60: { name: 'PolyLite ABS', type: 'ABS' },
        },
      },
    });
    expect(deviceWrapped.map((p) => p.id)).toEqual(['GFA00', 'GFB60']);
  });

  it('rejects envelope and error keys instead of turning them into fake profiles', () => {
    const parsed = parseBambuFilamentData({
      service_response: {
        error: 'Printer offline',
        message: 'Could not reach printer',
        status: 'failed',
        changed_states: 'none',
        service_response: 'nested',
      },
    });
    expect(parsed).toEqual([]);
  });

  it('unwraps 1-element string and number arrays for name (filament_settings_id), vendor, type, and temps', () => {
    const parsed = parseBambuFilamentData({
      service_response: {
        P4d64437: {
          filament_settings_id: ['Custom Matte PLA @BBL X1C'],
          filament_vendor: ['Polymaker'],
          filament_type: ['PLA'],
          nozzle_temperature_range_low: ['190'],
          nozzle_temperature_range_high: [230],
        },
      },
    });
    expect(parsed).toEqual([
      {
        id: 'P4d64437',
        name: 'Custom Matte PLA @BBL X1C',
        vendor: 'Polymaker',
        type: 'PLA',
        minTemp: 190,
        maxTemp: 230,
      },
    ]);
  });

  it('does not unwrap a single malformed profile object into fake vendor/type profiles', () => {
    expect(parseBambuFilamentData({
      GFA00: { vendor: 'Generic', type: 'PLA' },
    })).toEqual([]);
  });
});

describe('/api/printers/bambu-profiles route validation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 400 on GET when deviceId is provided but not a valid path segment', async () => {
    const req = new NextRequest('http://localhost/api/printers/bambu-profiles?deviceId=../bad/path');
    const res = await profilesGet(req);
    expect(res.status).toBe(400);
  });

  it('returns 400 on POST for malformed JSON, non-object body, or invalid filamentId', async () => {
    const badJson = new NextRequest('http://localhost/api/printers/bambu-profiles', {
      method: 'POST',
      body: 'not-json',
    });
    expect((await profilesPost(badJson)).status).toBe(400);

    const floatId = new NextRequest('http://localhost/api/printers/bambu-profiles', {
      method: 'POST',
      body: JSON.stringify({ filamentId: 1.5, profileId: 'GFA00' }),
    });
    expect((await profilesPost(floatId)).status).toBe(400);

    const zeroId = new NextRequest('http://localhost/api/printers/bambu-profiles', {
      method: 'POST',
      body: JSON.stringify({ filamentId: 0, profileId: 'GFA00' }),
    });
    expect((await profilesPost(zeroId)).status).toBe(400);
  });
});
