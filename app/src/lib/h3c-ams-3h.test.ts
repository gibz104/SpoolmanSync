import { describe, expect, it, vi, afterEach } from 'vitest';

const mockSettingsFindUnique = vi.fn();
const mockSettingsUpsert = vi.fn();
vi.mock('@/lib/db', () => ({
  default: {
    settings: {
      findUnique: (...args: unknown[]) => mockSettingsFindUnique(...args),
      upsert: (...args: unknown[]) => mockSettingsUpsert(...args),
    },
  },
}));
vi.mock('@/lib/usage/tracker', () => ({
  refreshUsagePrinters: vi.fn(),
}));

const {
  HomeAssistantClient,
  AMS_3H_NAME,
  AMS_3H_NUMBER,
  AMS_3P_NAME,
  AMS_3P_NUMBER,
  AMS_LITE_MIXED_NUMBER,
  AMS_LITE_NAME,
  filterNonPrinterBambuEntries,
} = await import('./api/homeassistant');
const { watchFor, watchedEntities } = await import('./usage/printers');
const { legacyTraySuffixes } = await import('./spool-location');
const { GET: printerSetupGet, DELETE: printerSetupDelete } = await import('@/app/api/printers/setup/route');
import { NextRequest } from 'next/server';
import type { HAPrinter } from './api/homeassistant';

/**
 * The H3C uses ha-bambulab's nine-tray AMS 3H. It is a distinct device type
 * (model "AMS 3H", original device name suffix "_AMS_3H") and must be surfaced
 * as "AMS 3H" with the stable numeric id 33, never as "AMS 1" (which is what
 * parseAmsNumber would return for a name like "..._AMS_3H" because the "_AMS_3H"
 * suffix is not read as "_AMS_<digits>").
 *
 * These pin:
 *   - all nine trays are discovered, across the placeholder, unique_id fallback
 *     and legacy null-translation_key resolution paths, and sorted 1-9
 *   - the AMS 3H is recognized by model OR original-device-name suffix
 *   - invalid tray numbers (0, >9) are rejected
 *   - normal AMS and AMS HT discovery and naming are untouched
 *   - watchFor gives AMS 3H trays no slicer name, since ha-bambulab names none
 *     in print_weight's attributes, and keeps the AMS and AMS HT names
 *   - location labels written while the AMS 3H was listed as "AMS 1" are
 *     recognized as SpoolmanSync's own
 */

type Registry = { entities: Record<string, unknown>[]; devices: Record<string, unknown>[] };
type TrayMode = 'placeholder' | 'unique_id' | 'legacy';

const SERIAL = '01P00A000000001';
// ha-bambulab's upstream tray unique_ids are "_AMS_<AMS-serial>_tray_N", not the
// literal "_AMS_3H" that an early fixture used. The device name suffix "_AMS_3H"
// (set in amsRegistry below, not the unique_id) is what identifies the unit.
const AMS_SERIAL = '01P00A000000002';

function trayEntity(n: number, mode: TrayMode, deviceId: string): Record<string, unknown> {
  const base = {
    entity_id: `sensor.h3c_ams_3h_tray_${n}`,
    unique_id: `H3C_${SERIAL}_AMS_${AMS_SERIAL}_tray_${n}`,
    device_id: deviceId,
    platform: 'bambu_lab',
    translation_placeholders: null,
    disabled_by: null,
  };
  if (mode === 'placeholder') {
    // Newer ha-bambulab sets translation_key="tray" with tray_number placeholders.
    return { ...base, translation_key: 'tray', translation_placeholders: { tray_number: String(n) } };
  }
  if (mode === 'unique_id') {
    // translation_key="tray" but the placeholders are absent from the WS response;
    // getEffectiveTranslationKey falls back to parsing the tray number from unique_id.
    return { ...base, translation_key: 'tray' };
  }
  // Legacy ha-bambulab versions set no translation_key at all; the key is read
  // from the unique_id suffix, and that fallback must cover trays 5-9 too.
  return { ...base, translation_key: null };
}

function amsRegistry(opts: {
  printer?: { model?: string | null; name?: string };
  ams: { model?: string | null; name?: string; trays: Array<{ n: number; mode: TrayMode }> };
}): Registry {
  const printerModel = opts.printer?.model ?? 'H3C';
  const printerName = opts.printer?.name ?? 'H3C';
  const entities: Record<string, unknown>[] = [{
    entity_id: 'sensor.h3c_print_status',
    unique_id: `H3C_${SERIAL}_print_status`,
    device_id: 'devP',
    platform: 'bambu_lab',
    translation_key: 'print_status',
    translation_placeholders: null,
    disabled_by: null,
  }];
  const devices: Record<string, unknown>[] = [{
    id: 'devP', identifiers: [], via_device_id: null, manufacturer: 'Bambu Lab',
    model: printerModel, name: printerName, name_by_user: null, config_entry_id: 'entry_h3c',
  }];

  const amsDeviceId = 'devAMS';
  devices.push({
    id: amsDeviceId, identifiers: [], via_device_id: 'devP', manufacturer: 'Bambu Lab',
    model: opts.ams.model ?? null,
    name: opts.ams.name ?? '',
    name_by_user: null, config_entry_id: 'entry_h3c',
  });

  for (const tray of opts.ams.trays) {
    entities.push(trayEntity(tray.n, tray.mode, amsDeviceId));
  }

  return { entities, devices };
}

async function discover(registry: Registry) {
  const client = new HomeAssistantClient('http://ha.test', 'token');
  const stub = client as unknown as {
    getEntityAndDeviceRegistry: () => Promise<unknown>;
    getStates: () => Promise<unknown>;
  };
  stub.getEntityAndDeviceRegistry = async () => registry;
  stub.getStates = async () => registry.entities.map(e => ({ entity_id: e.entity_id, state: 'idle', attributes: {} }));
  return client.discoverPrinters();
}

describe('AMS 3H discovery', () => {
  it('discovers all nine trays by placeholder, unique-id fallback and legacy keys, sorted', async () => {
    const registry = amsRegistry({
      ams: {
        model: AMS_3H_NAME,
        name: `H3C_${SERIAL}_AMS_3H`,
        // Deliberately unsorted: discovery must order them by tray number.
        trays: [
          { n: 9, mode: 'legacy' },
          { n: 1, mode: 'placeholder' },
          { n: 7, mode: 'placeholder' },
          { n: 3, mode: 'unique_id' },
          { n: 5, mode: 'legacy' },
          { n: 2, mode: 'unique_id' },
          { n: 8, mode: 'placeholder' },
          { n: 4, mode: 'legacy' },
          { n: 6, mode: 'unique_id' },
        ],
      },
    });

    const printers = await discover(registry);
    expect(printers).toHaveLength(1);
    expect(printers[0].ams_units).toHaveLength(1);

    const ams = printers[0].ams_units[0];
    expect(ams.name).toBe(AMS_3H_NAME);
    expect(ams.name).toBe('AMS 3H');
    expect(ams.ams_number).toBe(AMS_3H_NUMBER);
    expect(ams.ams_number).toBe(33);

    expect(ams.trays.map(t => t.tray_number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // Every tray keeps its stable unique_id.
    expect(ams.trays.map(t => t.unique_id)).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `H3C_${SERIAL}_AMS_${AMS_SERIAL}_tray_${n}`),
    );
  });

  it('recognizes the AMS 3H by its device model even without the name suffix', async () => {
    const registry = amsRegistry({
      ams: {
        model: AMS_3H_NAME,
        // A name like this would parse as AMS 1; the model must win.
        name: `H3C_${SERIAL}_AMS_1`,
        trays: [{ n: 1, mode: 'placeholder' }, { n: 2, mode: 'legacy' }],
      },
    });

    const printers = await discover(registry);
    const ams = printers[0].ams_units[0];
    expect(ams.name).toBe('AMS 3H');
    expect(ams.ams_number).toBe(33);
  });

  it('recognizes the AMS 3H by the original device name suffix', async () => {
    const registry = amsRegistry({
      ams: {
        model: null,
        name: `H3C_${SERIAL}_AMS_3H`,
        trays: [{ n: 1, mode: 'placeholder' }, { n: 2, mode: 'unique_id' }, { n: 3, mode: 'legacy' }],
      },
    });

    const printers = await discover(registry);
    const ams = printers[0].ams_units[0];
    expect(ams.name).toBe('AMS 3H');
    expect(ams.ams_number).toBe(33);
  });

  it('rejects invalid tray numbers (0 and >9)', async () => {
    const registry = amsRegistry({
      ams: {
        model: AMS_3H_NAME,
        name: `H3C_${SERIAL}_AMS_3H`,
        trays: [
          ...Array.from({ length: 9 }, (_, i) => ({ n: i + 1, mode: 'placeholder' as TrayMode })),
          { n: 10, mode: 'placeholder' },
          { n: 0, mode: 'placeholder' },
          { n: 11, mode: 'legacy' },
        ],
      },
    });

    const printers = await discover(registry);
    const ams = printers[0].ams_units[0];
    expect(ams.trays.map(t => t.tray_number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('leaves a normal AMS numbered and named as before', async () => {
    const registry = amsRegistry({
      ams: {
        model: null,
        name: `H3C_${SERIAL}_AMS_1`,
        trays: [1, 2, 3, 4].map(n => ({ n, mode: 'legacy' as TrayMode })),
      },
    });

    const printers = await discover(registry);
    const ams = printers[0].ams_units[0];
    expect(ams.name).toBe('AMS 1');
    expect(ams.ams_number).toBe(1);
    expect(ams.trays.map(t => t.tray_number)).toEqual([1, 2, 3, 4]);
  });

  it('leaves an AMS HT numbered and named as before, never overridden', async () => {
    const registry = amsRegistry({
      ams: {
        model: null,
        name: `H3C_${SERIAL}_AMS_128`,
        trays: [{ n: 1, mode: 'placeholder' }],
      },
    });

    const printers = await discover(registry);
    const ams = printers[0].ams_units[0];
    expect(ams.name).toBe('AMS HT');
    expect(ams.ams_number).toBe(128);
  });
});

describe('watchFor / AMS 3H slicer names', () => {
  it('names AMS 3H trays as ha-bambulab does in print_weight ("AMS 3H Tray 7")', () => {
    const printer: HAPrinter = {
      brand: 'bambu_lab',
      entity_id: 'sensor.h3c_print_status',
      name: 'H3C',
      state: 'idle',
      prefix: 'h3c_serial',
      ams_units: [{
        entity_id: 'sensor.h3c_ams_3h_humidity',
        name: AMS_3H_NAME,
        ams_number: AMS_3H_NUMBER,
        trays: [1, 2, 3, 9].map(n => ({
          entity_id: `sensor.h3c_ams_3h_tray_${n}`,
          unique_id: `H3C_${SERIAL}_AMS_${AMS_SERIAL}_tray_${n}`,
          tray_number: n,
        })),
      }],
      external_spools: [],
    };

    const watch = watchFor(printer)!;
    expect(watch.trays.map(t => t.label)).toEqual(['AMS 3H Tray 1', 'AMS 3H Tray 2', 'AMS 3H Tray 3', 'AMS 3H Tray 9']);
    expect(watch.trays.map(t => t.key)).toEqual([1, 2, 3, 9].map(n => `H3C_${SERIAL}_AMS_${AMS_SERIAL}_tray_${n}`));
    expect(watch.slicerNames).toEqual(Object.fromEntries(
      [1, 2, 3, 9].map(n => [`AMS 3H Tray ${n}`, `H3C_${SERIAL}_AMS_${AMS_SERIAL}_tray_${n}`]),
    ));
  });

  it('names AMS 3P trays as ha-bambulab does in print_weight ("AMS 3P Tray 7")', () => {
    const printer: HAPrinter = {
      brand: 'bambu_lab',
      entity_id: 'sensor.p3c_print_status',
      name: 'P3C',
      state: 'idle',
      prefix: 'p3c_serial',
      ams_units: [{
        entity_id: 'sensor.p3c_ams_3p_humidity',
        name: AMS_3P_NAME,
        ams_number: AMS_3P_NUMBER,
        trays: [1, 4, 7].map(n => ({
          entity_id: `sensor.p3c_ams_3p_tray_${n}`,
          unique_id: `P3C_${SERIAL}_AMS_${AMS_SERIAL}_tray_${n}`,
          tray_number: n,
        })),
      }],
      external_spools: [],
    };

    const watch = watchFor(printer)!;
    expect(watch.trays.map(t => t.label)).toEqual(['AMS 3P Tray 1', 'AMS 3P Tray 4', 'AMS 3P Tray 7']);
    expect(watch.slicerNames).toEqual(Object.fromEntries(
      [1, 4, 7].map(n => [`AMS 3P Tray ${n}`, `P3C_${SERIAL}_AMS_${AMS_SERIAL}_tray_${n}`]),
    ));
  });

  it('keeps the normal AMS and AMS HT slicer names for other units', () => {
    const printer: HAPrinter = {
      brand: 'bambu_lab',
      entity_id: 'sensor.h2d_print_status',
      name: 'H2D',
      state: 'idle',
      prefix: 'h2d_serial',
      ams_units: [
        {
          entity_id: 'sensor.h2d_ams_1_humidity',
          name: 'AMS 1',
          ams_number: 1,
          trays: [1, 2].map(n => ({
            entity_id: `sensor.h2d_ams_1_tray_${n}`,
            unique_id: `H2D_SERIAL_AMS_1_tray_${n}`,
            tray_number: n,
          })),
        },
        {
          entity_id: 'sensor.h2d_ams_128_humidity',
          name: 'AMS HT',
          ams_number: 128,
          trays: [{ entity_id: 'sensor.h2d_ams_128_tray_1', unique_id: 'H2D_SERIAL_AMS_128_tray_1', tray_number: 1 }],
        },
      ],
      external_spools: [],
    };

    const watch = watchFor(printer)!;
    expect(watch.slicerNames).toEqual({
      'AMS 1 Tray 1': 'H2D_SERIAL_AMS_1_tray_1',
      'AMS 1 Tray 2': 'H2D_SERIAL_AMS_1_tray_2',
      'AMS HT 1': 'H2D_SERIAL_AMS_128_tray_1',
    });
  });
});

describe('AMS 3H location labels', () => {
  it('recognizes the "AMS 1" labels written for its first four trays before it was recognized', () => {
    expect(legacyTraySuffixes(AMS_3H_NAME, 2, false)).toEqual(['AMS 1 Tray 2']);
    expect(legacyTraySuffixes(AMS_3H_NAME, 4, false, undefined, 'ams', ['ams'])).toEqual(['AMS 1']);
    expect(legacyTraySuffixes(AMS_3H_NAME, 4, false, undefined, 'ams', ['tray', 'ams']))
      .toEqual(['AMS 1', 'AMS 1 Tray 4', 'AMS 3H Tray 4']);
  });

  it('claims no label for trays 5-9, which were never listed, or for a real AMS 1', () => {
    expect(legacyTraySuffixes(AMS_3H_NAME, 5, false)).toEqual([]);
    expect(legacyTraySuffixes(AMS_3H_NAME, 9, false, undefined, 'tray', ['tray', 'ams'])).toEqual(['AMS 3H']);
    expect(legacyTraySuffixes('AMS 1', 2, false)).toEqual([]);
  });

  it('recognizes the legacy "AMS 1" labels for AMS 3P trays 1-7 and ignores tray 8+', () => {
    expect(legacyTraySuffixes(AMS_3P_NAME, 1, false)).toEqual(['AMS 1 Tray 1']);
    expect(legacyTraySuffixes(AMS_3P_NAME, 7, false)).toEqual(['AMS 1 Tray 7']);
    expect(legacyTraySuffixes(AMS_3P_NAME, 5, false, undefined, 'ams', ['tray', 'ams']))
      .toEqual(['AMS 1', 'AMS 1 Tray 5', 'AMS 3P Tray 5']);
    expect(legacyTraySuffixes(AMS_3P_NAME, 8, false)).toEqual([]);
  });
});

describe('AMS 3P, zone sensors, drying capabilities, and non-printer entry filtering', () => {
  it('discovers P3C AMS 3P (7 trays) with worst-case zone humidity/temp and no built-in dryer', async () => {
    const registry = amsRegistry({
      printer: { model: 'P3C', name: 'P3C' },
      ams: {
        model: AMS_3P_NAME,
        name: `P3C_${SERIAL}_AMS_3P`,
        trays: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ n, mode: 'placeholder' as TrayMode })),
      },
    });
    registry.entities.push(
      {
        entity_id: 'sensor.p3c_ams_3p_zone_1_humidity',
        unique_id: `P3C_${SERIAL}_AMS_${AMS_SERIAL}_zone_1_humidity_raw`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: 'zone_humidity',
        translation_placeholders: { zone_number: '1' },
        disabled_by: null,
      },
      {
        entity_id: 'sensor.p3c_ams_3p_zone_2_humidity',
        unique_id: `P3C_${SERIAL}_AMS_${AMS_SERIAL}_zone_2_humidity_raw`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: 'zone_humidity',
        translation_placeholders: { zone_number: '2' },
        disabled_by: null,
      },
      {
        entity_id: 'sensor.p3c_ams_3p_zone_1_temp',
        unique_id: `P3C_${SERIAL}_AMS_${AMS_SERIAL}_zone_1_temp`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: 'zone_temperature',
        translation_placeholders: { zone_number: '1' },
        disabled_by: null,
      },
    );

    const client = new HomeAssistantClient('http://ha.test', 'token');
    const stub = client as unknown as {
      getEntityAndDeviceRegistry: () => Promise<unknown>;
      getStates: () => Promise<unknown>;
    };
    stub.getEntityAndDeviceRegistry = async () => registry;
    stub.getStates = async () => [
      ...registry.entities.map(e => ({ entity_id: e.entity_id, state: 'idle', attributes: {} })),
      { entity_id: 'sensor.p3c_ams_3p_zone_1_humidity', state: '22', attributes: { device_class: 'humidity' } },
      { entity_id: 'sensor.p3c_ams_3p_zone_2_humidity', state: '39', attributes: { device_class: 'humidity' } },
      { entity_id: 'sensor.p3c_ams_3p_zone_1_temp', state: '26.4', attributes: { device_class: 'temperature', unit_of_measurement: '°C' } },
    ];

    const printers = await client.discoverPrinters();
    expect(printers).toHaveLength(1);
    const ams = printers[0].ams_units[0];
    expect(ams.name).toBe(AMS_3P_NAME);
    expect(ams.ams_number).toBe(AMS_3P_NUMBER);
    expect(ams.trays).toHaveLength(7);
    expect(ams.can_dry).toBeUndefined();
    expect(ams.environment?.humidity_percent).toBe(39);
    expect(ams.environment?.temperature).toBe(26.4);
  });

  it('marks AMS 2 Pro (65C) and AMS HT (85C) as drying-capable with HA device_id', async () => {
    const reg2Pro = amsRegistry({
      ams: { model: 'AMS 2 Pro', name: `X1C_${SERIAL}_AMS_1`, trays: [{ n: 1, mode: 'placeholder' }] },
    });
    const p1 = await discover(reg2Pro);
    expect(p1[0].ams_units[0].device_id).toBe('devAMS');
    expect(p1[0].ams_units[0].can_dry).toBe(true);
    expect(p1[0].ams_units[0].max_drying_temp).toBe(65);

    const regHt = amsRegistry({
      ams: { model: 'AMS HT', name: `X1C_${SERIAL}_AMS_128`, trays: [{ n: 1, mode: 'placeholder' }] },
    });
    const p2 = await discover(regHt);
    expect(p2[0].ams_units[0].can_dry).toBe(true);
    expect(p2[0].ams_units[0].max_drying_temp).toBe(85);
  });

  it('filters standalone MakerWorld and Filament Inventory bambu_lab config entries', () => {
    const entries = [
      { entry_id: 'e_x1c', domain: 'bambu_lab', title: 'Bambu X1C' },
      { entry_id: 'e_mw', domain: 'bambu_lab', title: 'MakerWorld (user@example.com)' },
      { entry_id: 'e_fi', domain: 'bambu_lab', title: 'Filament Inventory' },
      { entry_id: 'e_new', domain: 'bambu_lab', title: 'New P1S' },
      { entry_id: 'e_k2', domain: 'ha_creality_ws', title: 'Creality K2 Plus' },
    ];
    const devices = [
      { id: 'd_x1c', model: 'X1C', config_entry_id: 'e_x1c' },
      { id: 'd_mw', model: 'MakerWorld', config_entry_id: 'e_mw' },
      { id: 'd_fi', model: 'Filament Inventory', config_entry_id: 'e_fi' },
    ];
    const entities = [
      { platform: 'bambu_lab', device_id: 'd_x1c', translation_key: 'print_status', unique_id: 'x1c_print_status' },
      { platform: 'bambu_lab', device_id: 'd_mw', translation_key: 'points', unique_id: 'mw_points' },
      { platform: 'bambu_lab', device_id: 'd_fi', translation_key: 'spools', unique_id: 'fi_spools' },
    ];

    const filtered = filterNonPrinterBambuEntries(entries, entities, devices);
    expect(filtered.map((e) => e.entry_id)).toEqual(['e_x1c', 'e_new', 'e_k2']);
  });

  it('handles null unique_id, case-insensitive helper models, broader printer entities, and never hides real printers missing print_status', () => {
    const entries = [
      { entry_id: 'e_no_status', domain: 'bambu_lab', title: 'P1S Workshop' },
      { entry_id: 'e_stage_only', domain: 'bambu_lab', title: 'MakerWorld Named Printer' },
      { entry_id: 'e_renamed_mw', domain: 'bambu_lab', title: 'My Cloud Account' },
      { entry_id: 'e_mixed_devs', domain: 'bambu_lab', title: 'Mixed Entry' },
      { entry_id: 'e_fi_case', domain: 'bambu_lab', title: 'Spools Helper' },
    ];
    const devices = [
      { id: 'd_p1s', model: 'P1S', config_entry_id: 'e_no_status' },
      { id: 'd_stage', model: 'X1C', config_entry_id: 'e_stage_only' },
      { id: 'd_mw', model: 'MAKERWORLD', config_entry_id: 'e_renamed_mw' },
      { id: 'd_mix_p', model: 'A1', config_entry_id: 'e_mixed_devs' },
      { id: 'd_mix_mw', model: 'MakerWorld', config_entry_id: 'e_mixed_devs' },
      { id: 'd_fi', model: 'FILAMENT INVENTORY', config_entry_id: 'e_fi_case' },
    ];
    const entities = [
      // Real printer with missing print_status and null unique_id
      { platform: 'bambu_lab', device_id: 'd_p1s', translation_key: null, unique_id: null },
      // Printer with stage entity (no print_status) even though title starts with MakerWorld
      { platform: 'bambu_lab', device_id: 'd_stage', translation_key: 'current_stage', unique_id: undefined },
      // Helper device with null unique_id
      { platform: 'bambu_lab', device_id: 'd_mw', translation_key: 'points', unique_id: null },
      { platform: 'bambu_lab', device_id: 'd_fi', translation_key: 'spools', unique_id: null },
    ];

    const filtered = filterNonPrinterBambuEntries(entries, entities, devices);
    expect(filtered.map((e) => e.entry_id)).toEqual(['e_no_status', 'e_stage_only', 'e_mixed_devs']);
  });

  it('prunes hidden_printers and never_auto_clear_printers against raw HA config entries and on DELETE', async () => {
    vi.restoreAllMocks();
    mockSettingsUpsert.mockReset().mockResolvedValue({});
    mockSettingsFindUnique.mockImplementation(async ({ where }: { where: { key: string } }) => {
      if (where.key === 'hidden_printers') {
        return {
          key: 'hidden_printers',
          value: JSON.stringify([
            { entryId: 'e_mw', title: 'MakerWorld' },
            { entryId: 'e_deleted', title: 'Old Deleted Printer' },
          ]),
        };
      }
      if (where.key === 'never_auto_clear_printers') {
        return {
          key: 'never_auto_clear_printers',
          value: JSON.stringify(['e_x1c', 'e_deleted']),
        };
      }
      return null;
    });

    const mockClient = {
      getConfigEntries: vi.fn(async (domain: string) => {
        if (domain === 'bambu_lab') {
          return [
            { entry_id: 'e_x1c', title: 'Bambu X1C' },
            { entry_id: 'e_mw', title: 'MakerWorld' },
          ];
        }
        return [];
      }),
      getEntityAndDeviceRegistry: vi.fn().mockResolvedValue({
        devices: [
          { id: 'd_x1c', model: 'X1C', config_entry_id: 'e_x1c' },
          { id: 'd_mw', model: 'MakerWorld', config_entry_id: 'e_mw' },
        ],
        entities: [
          { platform: 'bambu_lab', device_id: 'd_x1c', translation_key: 'print_status', unique_id: 'x1c_print_status' },
        ],
      }),
      discoverPrinters: vi.fn().mockResolvedValue([]),
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(mockClient as unknown as InstanceType<typeof HomeAssistantClient>);

    const res = await printerSetupGet();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.neverAutoClearPrinters).toEqual(['e_x1c']);
    // Only e_deleted (missing from raw HA entries) should be pruned from both hidden_printers and never_auto_clear_printers
    const hiddenCall = mockSettingsUpsert.mock.calls.find((c) => c[0].where.key === 'hidden_printers');
    expect(hiddenCall).toBeDefined();
    expect(JSON.parse(hiddenCall![0].update.value)).toEqual([{ entryId: 'e_mw', title: 'MakerWorld' }]);

    const optOutCall = mockSettingsUpsert.mock.calls.find((c) => c[0].where.key === 'never_auto_clear_printers');
    expect(optOutCall).toBeDefined();
    expect(JSON.parse(optOutCall![0].update.value)).toEqual(['e_x1c']);

    // Hiding e_x1c via DELETE also removes it from never_auto_clear_printers
    mockSettingsUpsert.mockClear();
    const delRes = await printerSetupDelete(new NextRequest('http://localhost/api/printers/setup', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryId: 'e_x1c' }),
    }));
    expect(delRes.status).toBe(200);
    const delOptOutCall = mockSettingsUpsert.mock.calls.find((c) => c[0].where.key === 'never_auto_clear_printers');
    expect(delOptOutCall).toBeDefined();
    expect(JSON.parse(delOptOutCall![0].update.value)).toEqual(['e_deleted']);
  });

  it('excludes drying_temperature from cabinet temperature, converts drying time units, and falls back to zone sensors when cabinet is unavailable', async () => {
    const registry = amsRegistry({
      ams: { model: 'AMS 2 Pro', name: `X1C_${SERIAL}_AMS_1`, trays: [{ n: 1, mode: 'placeholder' }] },
    });
    registry.entities.push(
      {
        entity_id: 'sensor.x1c_ams_1_drying_temperature',
        unique_id: `X1C_${SERIAL}_AMS_${AMS_SERIAL}_drying_temperature`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: 'drying_temperature',
        translation_placeholders: null,
        disabled_by: null,
      },
      {
        entity_id: 'sensor.x1c_ams_1_temp',
        unique_id: `X1C_${SERIAL}_AMS_${AMS_SERIAL}_ams_temp`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: 'ams_temp',
        translation_placeholders: null,
        disabled_by: null,
      },
      {
        entity_id: 'sensor.x1c_ams_1_remaining_drying_time',
        unique_id: `X1C_${SERIAL}_AMS_${AMS_SERIAL}_remaining_drying_time`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: 'remaining_drying_time',
        translation_placeholders: null,
        disabled_by: null,
      },
    );

    const client = new HomeAssistantClient('http://ha.test', 'token');
    const stub = client as unknown as {
      getEntityAndDeviceRegistry: () => Promise<unknown>;
      getStates: () => Promise<unknown>;
    };
    stub.getEntityAndDeviceRegistry = async () => registry;
    stub.getStates = async () => [
      ...registry.entities.map(e => ({ entity_id: e.entity_id, state: 'idle', attributes: {} })),
      { entity_id: 'sensor.x1c_ams_1_drying_temperature', state: '65', attributes: { device_class: 'temperature', unit_of_measurement: '°C' } },
      { entity_id: 'sensor.x1c_ams_1_temp', state: '28.5', attributes: { device_class: 'temperature', unit_of_measurement: '°C' } },
      { entity_id: 'sensor.x1c_ams_1_remaining_drying_time', state: '2.5', attributes: { unit_of_measurement: 'h' } },
    ];

    const [printer] = await client.discoverPrinters();
    const ams = printer.ams_units[0];
    expect(ams.environment?.temperature).toBe(28.5);
    expect(ams.environment?.temperature_entity_id).toBe('sensor.x1c_ams_1_temp');
    expect(ams.environment?.drying_active).toBe(true);
    expect(ams.environment?.drying_remaining_minutes).toBe(150);

    // If ONLY drying_temperature exists (no ams_temp), cabinet temperature must NOT pick drying_temperature
    const onlyDryingTempReg = amsRegistry({
      ams: { model: 'AMS 2 Pro', name: `X1C_${SERIAL}_AMS_1`, trays: [{ n: 1, mode: 'placeholder' }] },
    });
    onlyDryingTempReg.entities.push({
      entity_id: 'sensor.x1c_ams_1_drying_temperature',
      unique_id: `X1C_${SERIAL}_AMS_${AMS_SERIAL}_drying_temperature`,
      device_id: 'devAMS',
      platform: 'bambu_lab',
      translation_key: 'drying_temperature',
      translation_placeholders: null,
      disabled_by: null,
    });
    stub.getEntityAndDeviceRegistry = async () => onlyDryingTempReg;
    stub.getStates = async () => [
      ...onlyDryingTempReg.entities.map(e => ({ entity_id: e.entity_id, state: 'idle', attributes: {} })),
      { entity_id: 'sensor.x1c_ams_1_drying_temperature', state: '65', attributes: { device_class: 'temperature', unit_of_measurement: '°C' } },
    ];
    const [pNoCabinet] = await client.discoverPrinters();
    expect(pNoCabinet.ams_units[0].environment?.temperature).toBeUndefined();

    // Unavailable cabinet sensors fall back to zone_* entities (including unique_id suffix fallback when translation_key is null)
    // and multiple zone drying timers take the max active reading with unit conversion
    const zoneFallbackReg = amsRegistry({
      ams: { model: AMS_3H_NAME, name: `H3C_${SERIAL}_AMS_3H`, trays: [{ n: 1, mode: 'placeholder' }] },
    });
    zoneFallbackReg.entities.push(
      {
        entity_id: 'sensor.h3c_ams_humidity',
        unique_id: `H3C_${SERIAL}_AMS_${AMS_SERIAL}_humidity`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: 'humidity',
        translation_placeholders: null,
        disabled_by: null,
      },
      {
        entity_id: 'sensor.h3c_ams_temp',
        unique_id: `H3C_${SERIAL}_AMS_${AMS_SERIAL}_ams_temp`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: 'ams_temp',
        translation_placeholders: null,
        disabled_by: null,
      },
      {
        entity_id: 'sensor.h3c_ams_zone_1_humidity',
        unique_id: `H3C_${SERIAL}_AMS_${AMS_SERIAL}_zone_1_humidity_raw`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: null,
        translation_placeholders: null,
        disabled_by: null,
      },
      {
        entity_id: 'sensor.h3c_ams_zone_1_temp',
        unique_id: `H3C_${SERIAL}_AMS_${AMS_SERIAL}_zone_1_temp`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: null,
        translation_placeholders: null,
        disabled_by: null,
      },
      {
        entity_id: 'sensor.h3c_ams_zone_1_dry_time',
        unique_id: `H3C_${SERIAL}_AMS_${AMS_SERIAL}_zone_1_dry_time`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: 'zone_dry_time',
        translation_placeholders: null,
        disabled_by: null,
      },
      {
        entity_id: 'sensor.h3c_ams_zone_2_remaining_drying_time',
        unique_id: `H3C_${SERIAL}_AMS_${AMS_SERIAL}_zone_2_remaining_drying_time`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: 'zone_remaining_drying_time',
        translation_placeholders: null,
        disabled_by: null,
      },
    );
    stub.getEntityAndDeviceRegistry = async () => zoneFallbackReg;
    stub.getStates = async () => [
      ...zoneFallbackReg.entities.map(e => ({ entity_id: e.entity_id, state: 'idle', attributes: {} })),
      { entity_id: 'sensor.h3c_ams_humidity', state: 'unavailable', attributes: { device_class: 'humidity' } },
      { entity_id: 'sensor.h3c_ams_temp', state: 'unknown', attributes: { device_class: 'temperature' } },
      { entity_id: 'sensor.h3c_ams_zone_1_humidity', state: '44', attributes: { device_class: 'humidity' } },
      { entity_id: 'sensor.h3c_ams_zone_1_temp', state: '31.2', attributes: { device_class: 'temperature', unit_of_measurement: '°C' } },
      { entity_id: 'sensor.h3c_ams_zone_1_dry_time', state: '120', attributes: { unit_of_measurement: 's' } },
      { entity_id: 'sensor.h3c_ams_zone_2_remaining_drying_time', state: '3', attributes: { unit_of_measurement: 'hours' } },
    ];
    const [pZone] = await client.discoverPrinters();
    expect(pZone.ams_units[0].environment?.humidity_percent).toBe(44);
    expect(pZone.ams_units[0].environment?.temperature).toBe(31.2);
    expect(pZone.ams_units[0].environment?.drying_active).toBe(true);
    expect(pZone.ams_units[0].environment?.drying_remaining_minutes).toBe(180);
    expect(pZone.ams_units[0].environment?.drying_entity_id).toBe('sensor.h3c_ams_zone_2_remaining_drying_time');
    expect(pZone.ams_units[0].environment?.drying_entity_ids).toEqual([
      'sensor.h3c_ams_zone_1_dry_time',
      'sensor.h3c_ams_zone_2_remaining_drying_time',
    ]);

    // watchFor and watchedEntities subscribe to ALL multi-zone drying entities
    const watch = watchFor(pZone)!;
    expect(watch.amsDrying?.map((d) => d.entityId)).toEqual([
      'sensor.h3c_ams_zone_1_dry_time',
      'sensor.h3c_ams_zone_2_remaining_drying_time',
    ]);
    const watched = watchedEntities([watch]);
    expect(watched).toContain('sensor.h3c_ams_zone_1_dry_time');
    expect(watched).toContain('sensor.h3c_ams_zone_2_remaining_drying_time');
  });

  it('never marks AMS 3P, classic AMS, or AMS Lite as can_dry even with drying entities, and detects AMS HT by bus number', async () => {
    const withStrayDryer = (model: string | null, name: string) => {
      const reg = amsRegistry({ ams: { model, name, trays: [{ n: 1, mode: 'placeholder' }] } });
      reg.entities.push({
        entity_id: 'sensor.stray_dry_time',
        unique_id: `X1C_${SERIAL}_AMS_1_remaining_drying_time`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: 'remaining_drying_time',
        translation_placeholders: null,
        disabled_by: null,
      });
      return reg;
    };

    expect((await discover(withStrayDryer('AMS', `X1C_${SERIAL}_AMS_1`)))[0].ams_units[0].can_dry).toBeUndefined();
    expect((await discover(withStrayDryer('AMS Lite', `A1_${SERIAL}_AMS_1`)))[0].ams_units[0].can_dry).toBeUndefined();
    expect((await discover(withStrayDryer(AMS_3P_NAME, `P3C_${SERIAL}_AMS_3P`)))[0].ams_units[0].can_dry).toBeUndefined();

    // AMS HT with null model is still detected via amsNumber >= 128 with 85C max
    const htNoModel = await discover(amsRegistry({
      ams: { model: null, name: `X1C_${SERIAL}_AMS_128`, trays: [{ n: 1, mode: 'placeholder' }] },
    }));
    expect(htNoModel[0].ams_units[0].can_dry).toBe(true);
    expect(htNoModel[0].ams_units[0].max_drying_temp).toBe(85);
  });
});

describe('HomeAssistantClient HTTP timeouts and Creality _2 deduplication', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('applies default 15s timeout in fetch() and 10s timeout in callServiceWithResponse()', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
      text: async () => '{}',
    }) as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);

    const client = new HomeAssistantClient('http://ha.test:8123', 'token');
    await client.getStates();
    expect(timeoutSpy).toHaveBeenCalledWith(15_000);
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]?.signal).toBeInstanceOf(AbortSignal);

    timeoutSpy.mockClear();
    await client.callServiceWithResponse('bambu_lab', 'get_filament_data', { device_id: 'dev1' });
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    expect(timeoutSpy).not.toHaveBeenCalledWith(15_000);
  });

  it('deduplicates Creality CFS slots and sensors so active _2 entities beat stale unavailable ones', async () => {
    const entities = [
      'sensor.k2_print_status',
      'sensor.k2_print_status_2',
      'sensor.k2_cfs_box_1_slot_1_filament',
      'sensor.k2_cfs_box_1_slot_1_filament_2',
      'sensor.k2_cfs_box_1_humidity',
      'sensor.k2_cfs_box_1_humidity_2',
      'sensor.k2_cfs_box_1_temp',
      'sensor.k2_cfs_box_1_temp_2',
      'sensor.k2_cfs_external_filament',
      'sensor.k2_cfs_external_filament_2',
      'sensor.k2_used_material_length',
      'sensor.k2_used_material_length_2',
      'sensor.k2_print_progress',
      'sensor.k2_print_progress_2',
    ].map((entity_id) => ({
      entity_id,
      platform: 'ha_creality_ws',
      device_id: 'dev_k2',
      translation_key: null,
      translation_placeholders: null,
      disabled_by: null,
      unique_id: `uid_${entity_id}`,
    }));

    const devices = [
      { id: 'dev_k2', identifiers: [], via_device_id: null, manufacturer: 'Creality', model: 'K2 Plus', name: 'K2 Plus', name_by_user: null },
    ];

    const states = [
      { entity_id: 'sensor.k2_print_status', state: 'unavailable', attributes: {} },
      { entity_id: 'sensor.k2_print_status_2', state: 'idle', attributes: {} },
      { entity_id: 'sensor.k2_cfs_box_1_slot_1_filament', state: 'unavailable', attributes: {} },
      { entity_id: 'sensor.k2_cfs_box_1_slot_1_filament_2', state: 'PLA', attributes: { name: 'Hyper PLA', type: 'PLA', color_hex: '#0ff0000', box_id: 1, slot_id: 0 } },
      { entity_id: 'sensor.k2_cfs_box_1_humidity', state: 'unavailable', attributes: {} },
      { entity_id: 'sensor.k2_cfs_box_1_humidity_2', state: '24', attributes: {} },
      { entity_id: 'sensor.k2_cfs_box_1_temp', state: 'unavailable', attributes: {} },
      { entity_id: 'sensor.k2_cfs_box_1_temp_2', state: '27.5', attributes: { unit_of_measurement: '°C' } },
      { entity_id: 'sensor.k2_cfs_external_filament', state: 'unavailable', attributes: {} },
      { entity_id: 'sensor.k2_cfs_external_filament_2', state: 'PETG', attributes: { name: 'Ext PETG', type: 'PETG' } },
      { entity_id: 'sensor.k2_used_material_length', state: 'unavailable', attributes: {} },
      { entity_id: 'sensor.k2_used_material_length_2', state: '12.5', attributes: {} },
      { entity_id: 'sensor.k2_print_progress', state: 'unavailable', attributes: {} },
      { entity_id: 'sensor.k2_print_progress_2', state: '42', attributes: {} },
    ];

    const client = new HomeAssistantClient('http://ha.test', 'token');
    Object.assign(client, {
      getEntityAndDeviceRegistry: async () => ({ entities, devices }),
      getStates: async () => states,
    });

    const printers = await client.discoverPrinters();
    expect(printers).toHaveLength(1);
    const k2 = printers[0];
    expect(k2.entity_id).toBe('sensor.k2_print_status_2');
    expect(k2.state).toBe('idle');
    expect(k2.ams_units).toHaveLength(1);
    expect(k2.ams_units[0].trays).toHaveLength(1);
    expect(k2.ams_units[0].trays[0].entity_id).toBe('sensor.k2_cfs_box_1_slot_1_filament_2');
    expect(k2.ams_units[0].environment?.humidity_percent).toBe(24);
    expect(k2.ams_units[0].environment?.humidity_entity_id).toBe('sensor.k2_cfs_box_1_humidity_2');
    expect(k2.ams_units[0].environment?.temperature).toBe(27.5);
    expect(k2.ams_units[0].environment?.temperature_entity_id).toBe('sensor.k2_cfs_box_1_temp_2');
    expect(k2.external_spools).toHaveLength(1);
    expect(k2.external_spools[0].entity_id).toBe('sensor.k2_cfs_external_filament_2');
    expect(k2.used_material_entity).toBe('sensor.k2_used_material_length_2');
    expect(k2.print_progress_entity).toBe('sensor.k2_print_progress_2');
  });

  it('discovers A2L AMS Lite (_AMS_17) as "AMS Lite", maps slicer names, and leaves A1 AMS Lite (_AMS_1) unchanged', async () => {
    const a2lRegistry = amsRegistry({
      printer: { model: 'A2L', name: 'A2L' },
      ams: {
        model: 'AMS Lite',
        name: `A2L_${SERIAL}_AMS_17`,
        trays: [1, 2, 3, 4].map((n) => ({ n, mode: 'placeholder' as TrayMode })),
      },
    });
    const a2lPrinters = await discover(a2lRegistry);
    expect(a2lPrinters).toHaveLength(1);
    const a2lAms = a2lPrinters[0].ams_units[0];
    expect(a2lAms.name).toBe(AMS_LITE_NAME);
    expect(a2lAms.ams_number).toBe(AMS_LITE_MIXED_NUMBER);
    expect(a2lAms.can_dry).toBeUndefined();

    const a2lWatch = watchFor(a2lPrinters[0])!;
    expect(a2lWatch.slicerNames).toEqual({
      'AMS Lite Tray 1': `H3C_${SERIAL}_AMS_${AMS_SERIAL}_tray_1`,
      'AMS Lite Tray 2': `H3C_${SERIAL}_AMS_${AMS_SERIAL}_tray_2`,
      'AMS Lite Tray 3': `H3C_${SERIAL}_AMS_${AMS_SERIAL}_tray_3`,
      'AMS Lite Tray 4': `H3C_${SERIAL}_AMS_${AMS_SERIAL}_tray_4`,
    });
    expect(legacyTraySuffixes(AMS_LITE_NAME, 2, false)).toContain('AMS 17 Tray 2');

    // A1 / A1 mini AMS Lite sits on unit 0 (_AMS_1) and stays "AMS 1" so existing locations/slicer names never break
    const a1Registry = amsRegistry({
      printer: { model: 'A1', name: 'A1' },
      ams: {
        model: 'AMS Lite',
        name: `A1_${SERIAL}_AMS_1`,
        trays: [1, 2, 3, 4].map((n) => ({ n, mode: 'placeholder' as TrayMode })),
      },
    });
    const a1Printers = await discover(a1Registry);
    expect(a1Printers[0].ams_units[0].name).toBe('AMS 1');
    expect(a1Printers[0].ams_units[0].ams_number).toBe(1);
    expect(watchFor(a1Printers[0])!.slicerNames['AMS 1 Tray 1']).toBe(`H3C_${SERIAL}_AMS_${AMS_SERIAL}_tray_1`);
  });

  it('caps AMS 3H drying at 85C and surfaces drying_blocked reasons from ha-bambulab 3.0.2+', async () => {
    const registry = amsRegistry({
      ams: {
        model: AMS_3H_NAME,
        name: `H3C_${SERIAL}_AMS_3H`,
        trays: [{ n: 1, mode: 'placeholder' }],
      },
    });
    registry.entities.push({
      entity_id: 'sensor.h3c_ams_3h_drying_blocked',
      unique_id: `H3C_${SERIAL}_AMS_${AMS_SERIAL}_drying_blocked`,
      device_id: 'devAMS',
      platform: 'bambu_lab',
      translation_key: 'drying_blocked',
      translation_placeholders: null,
      disabled_by: null,
    });

    const client = new HomeAssistantClient('http://ha.test', 'token');
    Object.assign(client, {
      getEntityAndDeviceRegistry: async () => registry,
      getStates: async () => [
        { entity_id: 'sensor.h3c_print_status', state: 'idle', attributes: {} },
        { entity_id: 'sensor.h3c_ams_3h_tray_1', state: 'PLA', attributes: {} },
        {
          entity_id: 'sensor.h3c_ams_3h_drying_blocked',
          state: 'insufficient_power_need_plugin_power',
          attributes: { reasons: ['insufficient_power_need_plugin_power', 'filament_at_ams_outlet', 'none'] },
        },
      ],
    });

    const printers = await client.discoverPrinters();
    const ams = printers[0].ams_units[0];
    expect(ams.can_dry).toBe(true);
    expect(ams.max_drying_temp).toBe(85);
    expect(ams.environment?.drying_blocked_reasons).toEqual([
      'insufficient_power_need_plugin_power',
      'filament_at_ams_outlet',
    ]);

    // When drying_blocked reads "none" with empty reasons, drying_blocked_reasons is omitted
    Object.assign(client, {
      getStates: async () => [
        { entity_id: 'sensor.h3c_print_status', state: 'idle', attributes: {} },
        { entity_id: 'sensor.h3c_ams_3h_tray_1', state: 'PLA', attributes: {} },
        {
          entity_id: 'sensor.h3c_ams_3h_drying_blocked',
          state: 'none',
          attributes: { reasons: [] },
        },
      ],
    });
    const unblocked = await client.discoverPrinters();
    expect(unblocked[0].ams_units[0].environment?.drying_blocked_reasons).toBeUndefined();

    // Unavailable drying_blocked entity ignores stale attributes.reasons
    Object.assign(client, {
      getStates: async () => [
        { entity_id: 'sensor.h3c_print_status', state: 'idle', attributes: {} },
        { entity_id: 'sensor.h3c_ams_3h_tray_1', state: 'PLA', attributes: {} },
        {
          entity_id: 'sensor.h3c_ams_3h_drying_blocked',
          state: 'unavailable',
          attributes: { reasons: ['insufficient_power'] },
        },
      ],
    });
    const unavailable = await client.discoverPrinters();
    expect(unavailable[0].ams_units[0].environment?.drying_blocked_reasons).toBeUndefined();

    // State "none" ignores stale attributes.reasons
    Object.assign(client, {
      getStates: async () => [
        { entity_id: 'sensor.h3c_print_status', state: 'idle', attributes: {} },
        { entity_id: 'sensor.h3c_ams_3h_tray_1', state: 'PLA', attributes: {} },
        {
          entity_id: 'sensor.h3c_ams_3h_drying_blocked',
          state: 'none',
          attributes: { reasons: ['insufficient_power'] },
        },
      ],
    });
    const staleNone = await client.discoverPrinters();
    expect(staleNone[0].ams_units[0].environment?.drying_blocked_reasons).toBeUndefined();

    // Explicit "unknown" firmware blocker reason inside attributes.reasons is preserved
    Object.assign(client, {
      getStates: async () => [
        { entity_id: 'sensor.h3c_print_status', state: 'idle', attributes: {} },
        { entity_id: 'sensor.h3c_ams_3h_tray_1', state: 'PLA', attributes: {} },
        {
          entity_id: 'sensor.h3c_ams_3h_drying_blocked',
          state: 'unknown',
          attributes: { reasons: ['unknown'] },
        },
      ],
    });
    const unknownBit = await client.discoverPrinters();
    expect(unknownBit[0].ams_units[0].environment?.drying_blocked_reasons).toEqual(['unknown']);
  });

  it('never marks classic AMS or A1 AMS Lite as drying-capable even if a drying_blocked entity exists, and requires a real drying_blocked state for unknown models', async () => {
    for (const amsCase of [
      { model: 'AMS', name: `X1C_${SERIAL}_AMS_1` },
      { model: 'AMS Lite', name: `A1_${SERIAL}_AMS_1` },
    ]) {
      const reg = amsRegistry({
        ams: { ...amsCase, trays: [{ n: 1, mode: 'placeholder' }] },
      });
      reg.entities.push({
        entity_id: 'sensor.ams_drying_blocked',
        unique_id: `${amsCase.name}_drying_blocked`,
        device_id: 'devAMS',
        platform: 'bambu_lab',
        translation_key: 'drying_blocked',
        translation_placeholders: null,
        disabled_by: null,
      });
      const client = new HomeAssistantClient('http://ha.test', 'token');
      Object.assign(client, {
        getEntityAndDeviceRegistry: async () => reg,
        getStates: async () => [
          { entity_id: 'sensor.h3c_print_status', state: 'idle', attributes: {} },
          { entity_id: 'sensor.h3c_ams_3h_tray_1', state: 'PLA', attributes: {} },
          { entity_id: 'sensor.ams_drying_blocked', state: 'none', attributes: { reasons: [] } },
        ],
      });
      const discovered = await client.discoverPrinters();
      expect(discovered[0].ams_units[0].can_dry).toBeUndefined();
    }

    // A future model with a real drying_blocked state ('none') is detected, while missing or 'unknown' stays undefined
    const futureReg = amsRegistry({
      ams: { model: 'AMS 4 Pro', name: `X2_${SERIAL}_AMS_1`, trays: [{ n: 1, mode: 'placeholder' }] },
    });
    futureReg.entities.push({
      entity_id: 'sensor.ams4_drying_blocked',
      unique_id: `X2_${SERIAL}_AMS_1_drying_blocked`,
      device_id: 'devAMS',
      platform: 'bambu_lab',
      translation_key: 'drying_blocked',
      translation_placeholders: null,
      disabled_by: null,
    });
    const futureClient = new HomeAssistantClient('http://ha.test', 'token');
    Object.assign(futureClient, {
      getEntityAndDeviceRegistry: async () => futureReg,
      getStates: async () => [
        { entity_id: 'sensor.h3c_print_status', state: 'idle', attributes: {} },
        { entity_id: 'sensor.h3c_ams_3h_tray_1', state: 'PLA', attributes: {} },
        { entity_id: 'sensor.ams4_drying_blocked', state: 'none', attributes: { reasons: [] } },
      ],
    });
    expect((await futureClient.discoverPrinters())[0].ams_units[0].can_dry).toBe(true);

    for (const missingOrUnknown of [
      [{ entity_id: 'sensor.h3c_print_status', state: 'idle', attributes: {} }, { entity_id: 'sensor.h3c_ams_3h_tray_1', state: 'PLA', attributes: {} }],
      [{ entity_id: 'sensor.h3c_print_status', state: 'idle', attributes: {} }, { entity_id: 'sensor.h3c_ams_3h_tray_1', state: 'PLA', attributes: {} }, { entity_id: 'sensor.ams4_drying_blocked', state: 'unknown', attributes: {} }],
    ]) {
      Object.assign(futureClient, { getStates: async () => missingOrUnknown });
      expect((await futureClient.discoverPrinters())[0].ams_units[0].can_dry).toBeUndefined();
    }
  });

  it('excludes standalone Bambu Lab R1 and future laser engravers from discovery without touching hybrid FDM+laser printers', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const r1OnlyRegistry: Registry = {
        devices: [
          {
            id: 'devR1',
            identifiers: [['bambu_lab', 'R1_SERIAL_1']],
            via_device_id: null,
            manufacturer: 'Bambu Lab',
            model: 'R1',
            name: 'R1_R1_SERIAL_1',
            name_by_user: 'Workshop Laser',
            config_entry_id: 'e_r1',
          },
          {
            id: 'devPurifier',
            identifiers: [['bambu_lab', 'E1_SERIAL_1']],
            via_device_id: 'devR1',
            manufacturer: 'Bambu Lab',
            model: 'E1 Air Purifier',
            name: 'R1_R1_SERIAL_1_AirPurifier',
            name_by_user: null,
            config_entry_id: 'e_r1',
          },
        ],
        entities: [
          {
            entity_id: 'sensor.r1_print_status',
            unique_id: 'R1_R1_SERIAL_1_print_status',
            device_id: 'devR1',
            platform: 'bambu_lab',
            translation_key: 'print_status',
            translation_placeholders: null,
            disabled_by: null,
          },
          {
            entity_id: 'sensor.r1_print_progress',
            unique_id: 'R1_R1_SERIAL_1_print_progress',
            device_id: 'devR1',
            platform: 'bambu_lab',
            translation_key: 'print_progress',
            translation_placeholders: null,
            disabled_by: null,
          },
          {
            entity_id: 'sensor.r1_laser_task_type',
            unique_id: 'R1_R1_SERIAL_1_laser_task_type',
            device_id: 'devR1',
            platform: 'bambu_lab',
            translation_key: 'laser_task_type',
            translation_placeholders: null,
            disabled_by: null,
          },
        ],
      };

      // R1-only HA instance returns 0 printers (no fake virtual external spool) and
      // does not emit a misleading "none with print_status" warning.
      const r1Only = await discover(r1OnlyRegistry);
      expect(r1Only).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('none with translation_key="print_status"'));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Skipped 1 Bambu Lab laser engraver device(s)'));

      // R1 with all laser_* sensors removed/disabled is still excluded by model "R1".
      const r1ModelOnly: Registry = {
        devices: [r1OnlyRegistry.devices[0]],
        entities: [r1OnlyRegistry.entities[0]],
      };
      expect(await discover(r1ModelOnly)).toEqual([]);

      // R1-only HA instance with print_status disabled does not emit a misleading
      // "none with print_status" warning.
      warnSpy.mockClear();
      logSpy.mockClear();
      const r1DisabledStatus: Registry = {
        devices: [r1OnlyRegistry.devices[0]],
        entities: [
          { ...r1OnlyRegistry.entities[0], disabled_by: 'user' },
          r1OnlyRegistry.entities[2],
        ],
      };
      expect(await discover(r1DisabledStatus)).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('none with translation_key="print_status"'));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Skipped 1 Bambu Lab laser engraver device(s)'));

      // R1 alongside an FDM printer missing print_status still emits the diagnostic warning
      warnSpy.mockClear();
      logSpy.mockClear();
      const r1PlusBrokenFdm: Registry = {
        devices: [
          r1OnlyRegistry.devices[0],
          {
            id: 'devBrokenP1S',
            identifiers: [['bambu_lab', 'P1S_BROKEN']],
            via_device_id: null,
            manufacturer: 'Bambu Lab',
            model: 'P1S',
            name: 'P1S_P1S_BROKEN',
            name_by_user: null,
            config_entry_id: 'e_p1s',
          },
        ],
        entities: [
          ...r1OnlyRegistry.entities,
          {
            entity_id: 'sensor.p1s_print_progress',
            unique_id: 'P1S_P1S_BROKEN_print_progress',
            device_id: 'devBrokenP1S',
            platform: 'bambu_lab',
            translation_key: 'print_progress',
            translation_placeholders: null,
            disabled_by: null,
          },
        ],
      };
      expect(await discover(r1PlusBrokenFdm)).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('none with translation_key="print_status"'));

      // Future laser-only model (R2) with disabled laser_task_type is still excluded,
      // while an H2D Laser Edition (tool_module + processing_material) and a hypothetical
      // hybrid FDM+laser printer (stage + laser_task_type) are still discovered.
      const mixedRegistry: Registry = {
        devices: [
          r1OnlyRegistry.devices[0],
          {
            id: 'devR2',
            identifiers: [['bambu_lab', 'R2_SERIAL']],
            via_device_id: null,
            manufacturer: 'Bambu Lab',
            model: 'R2',
            name: 'R2_R2_SERIAL',
            name_by_user: null,
            config_entry_id: 'e_r2',
          },
          {
            id: 'devH2D',
            identifiers: [['bambu_lab', 'H2D_SERIAL']],
            via_device_id: null,
            manufacturer: 'Bambu Lab',
            model: 'H2D',
            name: 'H2D_H2D_SERIAL',
            name_by_user: 'H2D Laser Edition',
            config_entry_id: 'e_h2d',
          },
          {
            id: 'devHybrid',
            identifiers: [['bambu_lab', 'H4_SERIAL']],
            via_device_id: null,
            manufacturer: 'Bambu Lab',
            model: 'H4D',
            name: 'H4D_H4_SERIAL',
            name_by_user: 'Hybrid Printer',
            config_entry_id: 'e_h4d',
          },
        ],
        entities: [
          ...r1OnlyRegistry.entities,
          {
            entity_id: 'sensor.r2_print_status',
            unique_id: 'R2_R2_SERIAL_print_status',
            device_id: 'devR2',
            platform: 'bambu_lab',
            translation_key: 'print_status',
            translation_placeholders: null,
            disabled_by: null,
          },
          {
            entity_id: 'sensor.r2_laser_task_type',
            unique_id: 'R2_R2_SERIAL_laser_task_type',
            device_id: 'devR2',
            platform: 'bambu_lab',
            translation_key: 'laser_task_type',
            translation_placeholders: null,
            disabled_by: 'user',
          },
          {
            entity_id: 'sensor.h2d_print_status',
            unique_id: 'H2D_H2D_SERIAL_print_status',
            device_id: 'devH2D',
            platform: 'bambu_lab',
            translation_key: 'print_status',
            translation_placeholders: null,
            disabled_by: null,
          },
          {
            entity_id: 'sensor.h2d_tool_module',
            unique_id: 'H2D_H2D_SERIAL_tool_module',
            device_id: 'devH2D',
            platform: 'bambu_lab',
            translation_key: 'tool_module',
            translation_placeholders: null,
            disabled_by: null,
          },
          {
            entity_id: 'sensor.h2d_processing_material',
            unique_id: 'H2D_H2D_SERIAL_processing_material',
            device_id: 'devH2D',
            platform: 'bambu_lab',
            translation_key: 'processing_material',
            translation_placeholders: null,
            disabled_by: null,
          },
          {
            entity_id: 'sensor.h4d_print_status',
            unique_id: 'H4D_H4_SERIAL_print_status',
            device_id: 'devHybrid',
            platform: 'bambu_lab',
            translation_key: 'print_status',
            translation_placeholders: null,
            disabled_by: null,
          },
          {
            entity_id: 'sensor.h4d_stage',
            unique_id: 'H4D_H4_SERIAL_current_stage',
            device_id: 'devHybrid',
            platform: 'bambu_lab',
            translation_key: 'stage',
            translation_placeholders: null,
            disabled_by: null,
          },
          {
            entity_id: 'sensor.h4d_laser_task_type',
            unique_id: 'H4D_H4_SERIAL_laser_task_type',
            device_id: 'devHybrid',
            platform: 'bambu_lab',
            translation_key: 'laser_task_type',
            translation_placeholders: null,
            disabled_by: null,
          },
        ],
      };

      const discovered = await discover(mixedRegistry);
      expect(discovered.map((p) => p.name)).toEqual(['H2D Laser Edition', 'Hybrid Printer']);
    } finally {
      warnSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('filters Bambu Lab R1 and child laser accessory config entries while keeping H2D Laser Edition and printers titled R1', () => {
    const entries = [
      { entry_id: 'e_r1', domain: 'bambu_lab', title: 'Workshop Laser' },
      { entry_id: 'e_r2', domain: 'bambu_lab', title: 'Future Laser' },
      { entry_id: 'e_h2d', domain: 'bambu_lab', title: 'H2D Laser' },
      { entry_id: 'e_named_r1', domain: 'bambu_lab', title: 'R1' },
      { entry_id: 'e_empty_r1_title', domain: 'bambu_lab', title: 'R1' },
    ];
    const devices = [
      { id: 'd_r1', model: 'R1', via_device_id: null, config_entry_id: 'e_r1' },
      { id: 'd_r1_air', model: 'E1 Air Purifier', via_device_id: 'd_r1', config_entry_id: 'e_r1' },
      { id: 'd_r2', model: 'R2', via_device_id: null, config_entry_id: 'e_r2' },
      { id: 'd_h2d', model: 'H2D', via_device_id: null, config_entry_id: 'e_h2d' },
      { id: 'd_h2d_air', model: 'E1 Air Purifier', via_device_id: 'd_h2d', config_entry_id: 'e_h2d' },
      { id: 'd_x1c', model: 'X1C', via_device_id: null, config_entry_id: 'e_named_r1' },
    ];
    const entities = [
      // R1 has print_status and print_progress, which must NOT rescue it from filtering
      { platform: 'bambu_lab', device_id: 'd_r1', translation_key: 'print_status', unique_id: 'R1_1_print_status' },
      { platform: 'bambu_lab', device_id: 'd_r1', translation_key: 'print_progress', unique_id: 'R1_1_print_progress' },
      { platform: 'bambu_lab', device_id: 'd_r1', translation_key: 'laser_task_type', unique_id: 'R1_1_laser_task_type' },
      // R2 identified via laser_power_rating unique_id fallback with no FDM entities
      { platform: 'bambu_lab', device_id: 'd_r2', translation_key: 'print_status', unique_id: 'R2_1_print_status' },
      { platform: 'bambu_lab', device_id: 'd_r2', translation_key: null, unique_id: 'R2_1_laser_power_rating' },
      // H2D Laser Edition
      { platform: 'bambu_lab', device_id: 'd_h2d', translation_key: 'print_status', unique_id: 'H2D_1_print_status' },
      { platform: 'bambu_lab', device_id: 'd_h2d', translation_key: 'tool_module', unique_id: 'H2D_1_tool_module' },
      // Real X1C user happened to name "R1"
      { platform: 'bambu_lab', device_id: 'd_x1c', translation_key: 'print_status', unique_id: 'X1C_1_print_status' },
    ];

    const filtered = filterNonPrinterBambuEntries(entries, entities, devices);
    expect(filtered.map((e) => e.entry_id)).toEqual(['e_h2d', 'e_named_r1', 'e_empty_r1_title']);
  });
});
