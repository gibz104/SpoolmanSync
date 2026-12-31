import { describe, it, expect } from 'vitest';
import { HomeAssistantClient } from './api/homeassistant';

/**
 * Creality printers are found by entity_id pattern, so a pattern that misses an
 * id is a printer that silently does not exist. Home Assistant appends _2, _3
 * when an object_id is taken, e.g. two K1Cs that both fell back to "k1c".
 */
function printerEntities(object: string, device: string, suffix = '') {
  return [
    `sensor.${object}_print_status${suffix}`,
    `sensor.${object}_used_material_length${suffix}`,
    `sensor.${object}_print_progress${suffix}`,
    `sensor.${object}_cfs_box_1_slot_1_filament${suffix}`,
    `sensor.${object}_cfs_external_filament${suffix}`,
  ].map(entity_id => ({
    entity_id, platform: 'ha_creality_ws', device_id: device, translation_key: null,
    translation_placeholders: null, disabled_by: null, unique_id: `${device}-${entity_id}`,
  }));
}

async function discover(
  entities: ReturnType<typeof printerEntities>,
  stateOverrides: Record<string, { state: string; attributes?: Record<string, unknown> }> = {},
) {
  const ha = new HomeAssistantClient('http://ha.local:8123', 'token');
  const devices = [...new Set(entities.map(e => e.device_id))].map(id => ({
    id, identifiers: [], via_device_id: null, manufacturer: 'Creality', model: 'K1C', name: 'K1C', name_by_user: null,
  }));
  Object.assign(ha, {
    getEntityAndDeviceRegistry: async () => ({ entities, devices }),
    getStates: async () => entities.map(e => ({
      entity_id: e.entity_id,
      state: stateOverrides[e.entity_id]?.state ?? 'idle',
      attributes: stateOverrides[e.entity_id]?.attributes ?? {},
      last_changed: '',
      last_updated: '',
    })),
  });
  return ha.discoverPrinters();
}

describe('Creality discovery', () => {
  it('finds a printer whose entity ids carry a collision suffix, under its own prefix', async () => {
    const printers = await discover([...printerEntities('k1c', 'dev1'), ...printerEntities('k1c', 'dev2', '_2')]);
    expect(printers.map(p => p.prefix).sort()).toEqual(['k1c', 'k1c_2']);
    const second = printers.find(p => p.prefix === 'k1c_2')!;
    expect(second.used_material_entity).toBe('sensor.k1c_used_material_length_2');
    expect(second.print_progress_entity).toBe('sensor.k1c_print_progress_2');
    expect(second.ams_units[0].trays.map(t => t.entity_id)).toEqual(['sensor.k1c_cfs_box_1_slot_1_filament_2']);
  });

  it('prefers a live empty CFS slot (_2 with state unknown and attributes.state 0) over a stale unavailable duplicate (#123)', async () => {
    const base = printerEntities('k2', 'dev1');
    const duplicateLiveEmptySlot = {
      entity_id: 'sensor.k2_cfs_box_1_slot_1_filament_2',
      platform: 'ha_creality_ws',
      device_id: 'dev1',
      translation_key: null,
      translation_placeholders: null,
      disabled_by: null,
      unique_id: 'dev1-slot1-v2',
    };
    const printers = await discover([...base, duplicateLiveEmptySlot], {
      'sensor.k2_cfs_box_1_slot_1_filament': { state: 'unavailable', attributes: {} },
      'sensor.k2_cfs_box_1_slot_1_filament_2': {
        state: 'unknown',
        attributes: { state: 0, vendor: '', type: '', name: '', rfid: '', color_hex: '', spool_key: null, box_id: 1, slot_id: 0 },
      },
    });
    expect(printers).toHaveLength(1);
    expect(printers[0].ams_units[0].trays.map(t => t.entity_id)).toEqual(['sensor.k2_cfs_box_1_slot_1_filament_2']);
  });

  it('does not treat a Bambu entity with state unknown and attributes.state 0 as available in pickBestEntity', async () => {
    const ha = new HomeAssistantClient('http://ha.local:8123', 'token');
    const devices = [
      { id: 'dev_x1c', identifiers: [['bambu_lab', '01P00A000000001']], via_device_id: null, manufacturer: 'Bambu Lab', model: 'X1C', name: 'X1C', name_by_user: null },
      { id: 'dev_ams', identifiers: [['bambu_lab', 'AMS0001']], via_device_id: 'dev_x1c', manufacturer: 'Bambu Lab', model: 'AMS', name: 'AMS 1', name_by_user: null },
    ];
    const entities = [
      { entity_id: 'sensor.x1c_print_status', platform: 'bambu_lab', device_id: 'dev_x1c', translation_key: 'print_status', translation_placeholders: null, disabled_by: null, unique_id: 'x1c_status' },
      { entity_id: 'sensor.x1c_ams_1_tray_1', platform: 'bambu_lab', device_id: 'dev_ams', translation_key: 'tray_1', translation_placeholders: null, disabled_by: null, unique_id: 'x1c_tray_1' },
      { entity_id: 'sensor.x1c_ams_1_tray_1_2', platform: 'bambu_lab', device_id: 'dev_ams', translation_key: 'tray_1', translation_placeholders: null, disabled_by: null, unique_id: 'x1c_tray_1_v2' },
    ];
    Object.assign(ha, {
      getEntityAndDeviceRegistry: async () => ({ entities, devices }),
      getStates: async () => [
        { entity_id: 'sensor.x1c_print_status', state: 'idle', attributes: {}, last_changed: '', last_updated: '' },
        { entity_id: 'sensor.x1c_ams_1_tray_1', state: 'unavailable', attributes: {}, last_changed: '', last_updated: '' },
        { entity_id: 'sensor.x1c_ams_1_tray_1_2', state: 'unknown', attributes: { state: 0, vendor: '', type: '', name: '' }, last_changed: '', last_updated: '' },
      ],
    });
    const printers = await ha.discoverPrinters();
    expect(printers).toHaveLength(1);
    // Original entity (no _2 suffix) wins when both Bambu candidates are unavailable/unknown.
    expect(printers[0].ams_units[0].trays.map(t => t.entity_id)).toEqual(['sensor.x1c_ams_1_tray_1']);
  });
});
