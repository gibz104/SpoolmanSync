import { describe, it, expect } from 'vitest';
import { FALLBACK_BAMBU_PROFILES, parseBambuFilamentData } from './bambu-profiles';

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
});
