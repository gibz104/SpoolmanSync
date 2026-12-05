import { describe, it, expect, vi } from 'vitest';
import {
  buildBambuFilamentPayload,
  isTrayWritebackEligible,
  resolveBambuTrayColor,
  syncSpoolToBambuTray,
  writebackSkipReason,
} from './bambu-writeback';
import type { Spool } from './api/spoolman';

function makeSpool(overrides: Partial<Spool['filament']> = {}): Spool {
  return {
    id: 12,
    remaining_weight: 750,
    used_weight: 250,
    initial_weight: 1000,
    registered: '2026-01-01T00:00:00Z',
    archived: false,
    extra: {},
    filament: {
      id: 100,
      name: 'PolyLite Matte Charcoal',
      material: 'PLA Matte',
      color_hex: '2c2f33',
      multi_color_hexes: null,
      multi_color_direction: null,
      density: 1.24,
      diameter: 1.75,
      vendor: { id: 2, name: 'Polymaker', registered: '2026-01-01' },
      ...overrides,
    },
  };
}

describe('isTrayWritebackEligible & writebackSkipReason', () => {
  it('allows non-RFID Bambu AMS and external trays when idle', () => {
    const printer = { brand: 'bambu_lab' as const, state: 'idle' };
    const thirdPartyTray = { entity_id: 'sensor.x1c_ams_1_tray_2', tray_uuid: '00000000000000000000000000000000' };
    const extTray = { entity_id: 'sensor.x1c_external_spool', tray_uuid: undefined };

    expect(isTrayWritebackEligible(printer, thirdPartyTray)).toBe(true);
    expect(isTrayWritebackEligible(printer, extTray)).toBe(true);
    expect(writebackSkipReason(printer, thirdPartyTray)).toBeNull();
    expect(writebackSkipReason(printer, extTray)).toBeNull();
  });

  it('skips trays holding a valid Bambu RFID serial', () => {
    const printer = { brand: 'bambu_lab' as const, state: 'idle' };
    const rfidTray = { entity_id: 'sensor.x1c_ams_1_tray_1', tray_uuid: 'A1B2C3D4E5F60708090A0B0C0D0E0F10' };

    expect(isTrayWritebackEligible(printer, rfidTray)).toBe(false);
    expect(writebackSkipReason(printer, rfidTray)).toMatch(/RFID/i);
  });

  it('skips Creality and virtual printers', () => {
    expect(isTrayWritebackEligible({ brand: 'creality', is_virtual: false }, { entity_id: 'sensor.k2_cfs_box_1_slot_1' })).toBe(false);
    expect(isTrayWritebackEligible({ brand: 'virtual', is_virtual: true }, { entity_id: 'virtual_drybox_tray_1' })).toBe(false);
  });

  it('skips write-back while printer is actively printing', () => {
    const reason = writebackSkipReason(
      { brand: 'bambu_lab', state: 'running' },
      { entity_id: 'sensor.x1c_ams_1_tray_2', tray_uuid: '' }
    );
    expect(reason).toMatch(/busy|idle/i);
  });
});

describe('buildBambuFilamentPayload & resolveBambuTrayColor', () => {
  it('maps generic materials cleanly and appends FF alpha to hex colors', () => {
    const payload = buildBambuFilamentPayload('sensor.x1c_ams_1_tray_2', makeSpool({
      material: 'PETG Transparent',
      color_hex: '#00aaff',
    }));
    expect(payload).toEqual({
      entity_id: 'sensor.x1c_ams_1_tray_2',
      tray_info_idx: 'GFG99',
      tray_type: 'PETG',
      tray_color: '00AAFFFF',
      nozzle_temp_min: 220,
      nozzle_temp_max: 260,
    });
  });

  it('keeps hyphenated composite presets distinct (PLA-CF, PAHT-CF)', () => {
    expect(buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'PLA-CF' })).tray_info_idx).toBe('GFL98');
    expect(buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'PAHT-CF' })).tray_info_idx).toBe('GFN98');
  });

  it('uses Spoolman filament extra.bambu_profile_id override and settings_extruder_temp when provided', () => {
    const payload = buildBambuFilamentPayload('sensor.x1c_ams_1_tray_1', makeSpool({
      material: 'PLA',
      settings_extruder_temp: 215,
      extra: { bambu_profile_id: JSON.stringify('GFL00') },
    }));
    expect(payload.tray_info_idx).toBe('GFL00');
    expect(payload.nozzle_temp_min).toBe(200);
    expect(payload.nozzle_temp_max).toBe(230);
  });

  it('clamps high extruder temps and PPS-CF presets strictly to ha-bambulab 160-300C bounds', () => {
    const pps = buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'PPS-CF', settings_extruder_temp: 325 }));
    expect(pps.nozzle_temp_min).toBe(300);
    expect(pps.nozzle_temp_max).toBe(300);

    const low = buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'PLA', settings_extruder_temp: 165 }));
    expect(low.nozzle_temp_min).toBe(160);
    expect(low.nozzle_temp_max).toBe(180);
  });

  it('prefers explicit profile override from the profile picker over extra.bambu_profile_id', () => {
    const payload = buildBambuFilamentPayload(
      'sensor.x1c_ams_1_tray_1',
      makeSpool({ material: 'PLA', extra: { bambu_profile_id: JSON.stringify('GFL99') } }),
      { id: 'GFA01', type: 'PLA', minTemp: 190, maxTemp: 230 }
    );
    expect(payload.tray_info_idx).toBe('GFA01');
    expect(payload.nozzle_temp_min).toBe(190);
    expect(payload.nozzle_temp_max).toBe(230);
  });

  it('falls back to first multi-color hex and then FFFFFFFF when color_hex is null', () => {
    expect(resolveBambuTrayColor(makeSpool({ color_hex: null, multi_color_hexes: 'ff0088,00ffcc' }))).toBe('FF0088FF');
    expect(resolveBambuTrayColor(makeSpool({ color_hex: null, multi_color_hexes: null }))).toBe('FFFFFFFF');
  });
});

describe('syncSpoolToBambuTray', () => {
  it('calls bambu_lab.set_filament via HA client and reports success', async () => {
    const callService = vi.fn().mockResolvedValue(undefined);
    const res = await syncSpoolToBambuTray(
      { callService },
      { brand: 'bambu_lab', state: 'idle' },
      { entity_id: 'sensor.x1c_ams_1_tray_3', tray_uuid: '' },
      makeSpool()
    );
    expect(res.attempted).toBe(true);
    expect(res.ok).toBe(true);
    expect(callService).toHaveBeenCalledWith('bambu_lab', 'set_filament', {
      entity_id: 'sensor.x1c_ams_1_tray_3',
      tray_info_idx: 'GFL99',
      tray_type: 'PLA',
      tray_color: '2C2F33FF',
      nozzle_temp_min: 190,
      nozzle_temp_max: 230,
    });
  });

  it('returns non-throwing error result when HA rejects the service call', async () => {
    const callService = vi.fn().mockRejectedValue(new Error('HA API error: 500 Internal Server Error'));
    const res = await syncSpoolToBambuTray(
      { callService },
      { brand: 'bambu_lab', state: 'idle' },
      { entity_id: 'sensor.x1c_ams_1_tray_3', tray_uuid: '' },
      makeSpool()
    );
    expect(res.attempted).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/LAN\/Developer Mode/i);
  });
});
