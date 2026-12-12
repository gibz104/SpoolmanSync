import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  buildBambuFilamentPayload,
  isTrayWritebackEligible,
  resolveBambuTrayColor,
  syncSpoolToBambuTray,
  writebackSkipReason,
} from './bambu-writeback';
import type { Spool } from './api/spoolman';

const mockSpoolmanConnFindFirst = vi.fn();
vi.mock('@/lib/db', () => ({
  default: {
    spoolmanConnection: {
      findFirst: (...args: unknown[]) => mockSpoolmanConnFindFirst(...args),
    },
  },
}));
const mockCreateActivityLog = vi.fn();
vi.mock('@/lib/activity-log', () => ({
  createActivityLog: (...args: unknown[]) => mockCreateActivityLog(...args),
}));

const { HomeAssistantClient } = await import('./api/homeassistant');
const { SpoolmanClient } = await import('./api/spoolman');
const { POST: syncFilamentPost } = await import('@/app/api/printers/sync-filament/route');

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

  it.each(['running', 'slicing', 'init', 'unavailable', 'unknown', 'offline'])(
    'skips write-back while printer state is %s',
    (state) => {
      const reason = writebackSkipReason(
        { brand: 'bambu_lab', state },
        { entity_id: 'sensor.x1c_ams_1_tray_2', tray_uuid: '' }
      );
      expect(reason).toBeTruthy();
    }
  );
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

  it('resolves hyphenated material prefix fallbacks (ABS-Plus, PETG-Pro, PA12-CF, TPU-95A)', () => {
    expect(buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'ABS-Plus' }))).toMatchObject({
      tray_info_idx: 'GFB99',
      tray_type: 'ABS',
      nozzle_temp_min: 240,
      nozzle_temp_max: 280,
    });
    expect(buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'PETG-Pro' }))).toMatchObject({
      tray_info_idx: 'GFG99',
      tray_type: 'PETG',
      nozzle_temp_min: 220,
      nozzle_temp_max: 260,
    });
    expect(buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'PA12-CF' }))).toMatchObject({
      tray_info_idx: 'GFN98',
      tray_type: 'PA-CF',
      nozzle_temp_min: 260,
      nozzle_temp_max: 300,
    });
    expect(buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'TPU-95A' }))).toMatchObject({
      tray_info_idx: 'GFU99',
      tray_type: 'TPU',
      nozzle_temp_min: 200,
      nozzle_temp_max: 240,
    });
  });

  it('resolves finish-first materials to their base plastic preset (Silk PLA, Matte PETG, Matte-ABS, Silk-PETG, Silk-PLA-CF)', () => {
    expect(buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'Silk PLA' }))).toMatchObject({
      tray_info_idx: 'GFL99',
      tray_type: 'PLA',
      nozzle_temp_min: 190,
      nozzle_temp_max: 230,
    });
    expect(buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'Matte PETG' }))).toMatchObject({
      tray_info_idx: 'GFG99',
      tray_type: 'PETG',
      nozzle_temp_min: 220,
      nozzle_temp_max: 260,
    });
    expect(buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'Matte-ABS' }))).toMatchObject({
      tray_info_idx: 'GFB99',
      tray_type: 'ABS',
      nozzle_temp_min: 240,
      nozzle_temp_max: 280,
    });
    expect(buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'Silk-PETG' }))).toMatchObject({
      tray_info_idx: 'GFG99',
      tray_type: 'PETG',
      nozzle_temp_min: 220,
      nozzle_temp_max: 260,
    });
    expect(buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'Silk-PLA-CF' }))).toMatchObject({
      tray_info_idx: 'GFL98',
      tray_type: 'PLA-CF',
      nozzle_temp_min: 210,
      nozzle_temp_max: 240,
    });
    expect(buildBambuFilamentPayload('sensor.t1', makeSpool({ material: 'PLA-Matte' }))).toMatchObject({
      tray_info_idx: 'GFL99',
      tray_type: 'PLA',
      nozzle_temp_min: 190,
      nozzle_temp_max: 230,
    });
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

  it('supports ignoreSavedProfile to revert back to generic auto preset', () => {
    const payload = buildBambuFilamentPayload(
      'sensor.x1c_ams_1_tray_1',
      makeSpool({ material: 'PETG', extra: { bambu_profile_id: JSON.stringify('CUSTOM01') } }),
      undefined,
      { ignoreSavedProfile: true }
    );
    expect(payload.tray_info_idx).toBe('GFG99');
    expect(payload.tray_type).toBe('PETG');
  });

  it('derives default temp preset from profileOverride.type when temps are omitted', () => {
    const payload = buildBambuFilamentPayload(
      'sensor.x1c_ams_1_tray_1',
      makeSpool({ material: 'PLA', settings_extruder_temp: 210 }),
      { id: 'GFB99', type: 'ABS' }
    );
    expect(payload.tray_info_idx).toBe('GFB99');
    expect(payload.tray_type).toBe('ABS');
    expect(payload.nozzle_temp_min).toBe(240);
    expect(payload.nozzle_temp_max).toBe(280);
  });

  it('swaps inverted minTemp and maxTemp before clamping to 160-300C', () => {
    const swapped = buildBambuFilamentPayload(
      'sensor.x1c_ams_1_tray_1',
      makeSpool({ material: 'PLA' }),
      { id: 'GFA00', type: 'PLA', minTemp: 250, maxTemp: 190 }
    );
    expect(swapped.nozzle_temp_min).toBe(190);
    expect(swapped.nozzle_temp_max).toBe(250);

    const swappedClamped = buildBambuFilamentPayload(
      'sensor.x1c_ams_1_tray_1',
      makeSpool({ material: 'PLA' }),
      { id: 'GFA00', type: 'PLA', minTemp: 350, maxTemp: 220 }
    );
    expect(swappedClamped.nozzle_temp_min).toBe(220);
    expect(swappedClamped.nozzle_temp_max).toBe(300);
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

describe('POST /api/printers/sync-filament route', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockSpoolmanConnFindFirst.mockReset();
    mockCreateActivityLog.mockReset();
  });

  it('returns 400 for malformed JSON, non-positive spoolId, or malformed profileOverride.id', async () => {
    const badJson = new NextRequest('http://localhost/api/printers/sync-filament', {
      method: 'POST',
      body: '{not-json',
    });
    expect((await syncFilamentPost(badJson)).status).toBe(400);

    const badSpoolId = new NextRequest('http://localhost/api/printers/sync-filament', {
      method: 'POST',
      body: JSON.stringify({ spoolId: -5, trayId: 'sensor.x1c_ams_1_tray_1' }),
    });
    expect((await syncFilamentPost(badSpoolId)).status).toBe(400);

    const badProfile = new NextRequest('http://localhost/api/printers/sync-filament', {
      method: 'POST',
      body: JSON.stringify({
        spoolId: 12,
        trayId: 'sensor.x1c_ams_1_tray_1',
        profileOverride: { id: 'bad id!' },
      }),
    });
    expect((await syncFilamentPost(badProfile)).status).toBe(400);
  });

  it('only saves bambu_profile_id in Spoolman after syncSpoolToBambuTray succeeds', async () => {
    mockSpoolmanConnFindFirst.mockResolvedValue({ url: 'http://spoolman.test' });
    const setProfileSpy = vi.spyOn(SpoolmanClient.prototype, 'setFilamentBambuProfile').mockResolvedValue({} as never);
    vi.spyOn(SpoolmanClient.prototype, 'getSpool').mockResolvedValue(makeSpool());

    // Busy printer -> write-back skipped (ok: false) -> Spoolman must NOT be updated
    const busyClient = {
      discoverPrinters: vi.fn().mockResolvedValue([
        {
          brand: 'bambu_lab',
          name: 'X1C',
          state: 'running',
          ams_units: [{ trays: [{ entity_id: 'sensor.x1c_ams_1_tray_1', unique_id: 'uid_tray_1', tray_uuid: '' }] }],
          external_spools: [],
        },
      ]),
      callService: vi.fn(),
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(busyClient as unknown as InstanceType<typeof HomeAssistantClient>);

    const failReq = new NextRequest('http://localhost/api/printers/sync-filament', {
      method: 'POST',
      body: JSON.stringify({
        spoolId: 12,
        trayId: 'uid_tray_1',
        profileOverride: { id: 'GFA01', type: 'PLA', minTemp: 190, maxTemp: 230 },
        saveProfile: true,
      }),
    });
    const failRes = await syncFilamentPost(failReq);
    expect(failRes.status).toBe(400);
    expect(setProfileSpy).not.toHaveBeenCalled();

    // Idle printer -> write-back succeeds -> Spoolman IS updated
    const idleClient = {
      discoverPrinters: vi.fn().mockResolvedValue([
        {
          brand: 'bambu_lab',
          name: 'X1C',
          state: 'idle',
          ams_units: [{ trays: [{ entity_id: 'sensor.x1c_ams_1_tray_1', unique_id: 'uid_tray_1', tray_uuid: '' }] }],
          external_spools: [],
        },
      ]),
      callService: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(idleClient as unknown as InstanceType<typeof HomeAssistantClient>);

    const okReq = new NextRequest('http://localhost/api/printers/sync-filament', {
      method: 'POST',
      body: JSON.stringify({
        spoolId: 12,
        trayId: 'uid_tray_1',
        profileOverride: { id: 'GFA01', type: 'PLA', minTemp: 190, maxTemp: 230 },
        saveProfile: true,
      }),
    });
    const okRes = await syncFilamentPost(okReq);
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.profileSaved).toBe(true);
    expect(setProfileSpy).toHaveBeenCalledWith(100, 'GFA01');
  });

  it('supports clearProfile by syncing with ignoreSavedProfile and clearing Spoolman after success', async () => {
    mockSpoolmanConnFindFirst.mockResolvedValue({ url: 'http://spoolman.test' });
    const setProfileSpy = vi.spyOn(SpoolmanClient.prototype, 'setFilamentBambuProfile').mockResolvedValue({} as never);
    vi.spyOn(SpoolmanClient.prototype, 'getSpool').mockResolvedValue(
      makeSpool({ material: 'PETG', extra: { bambu_profile_id: JSON.stringify('CUSTOM99') } })
    );

    const callService = vi.fn().mockResolvedValue(undefined);
    const idleClient = {
      discoverPrinters: vi.fn().mockResolvedValue([
        {
          brand: 'bambu_lab',
          name: 'X1C',
          state: 'idle',
          ams_units: [{ trays: [{ entity_id: 'sensor.x1c_ams_1_tray_1', unique_id: 'uid_tray_1', tray_uuid: '' }] }],
          external_spools: [],
        },
      ]),
      callService,
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(idleClient as unknown as InstanceType<typeof HomeAssistantClient>);

    const req = new NextRequest('http://localhost/api/printers/sync-filament', {
      method: 'POST',
      body: JSON.stringify({
        spoolId: 12,
        trayId: 'uid_tray_1',
        clearProfile: true,
      }),
    });
    const res = await syncFilamentPost(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.profileCleared).toBe(true);
    expect(callService).toHaveBeenCalledWith('bambu_lab', 'set_filament', expect.objectContaining({
      tray_info_idx: 'GFG99',
      tray_type: 'PETG',
    }));
    expect(setProfileSpy).toHaveBeenCalledWith(100, '');
  });
});
