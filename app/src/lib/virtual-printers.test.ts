import { describe, it, expect } from 'vitest';
import {
  virtualSlotKey,
  nextSlotNumber,
  virtualPrintersToHAPrinters,
  rekeyVirtualAssignments,
  sanitizeSensorEntityId,
  findVirtualDryerForKey,
  VIRTUAL_KEY_PREFIX,
} from './virtual-printers';
import type { HAState } from './api/homeassistant';
import type { SpoolmanClient } from './api/spoolman';

/** Minimal fake SpoolmanClient that records updateSpool calls. */
function fakeClient(spools: Array<Record<string, unknown>>) {
  const updates: Array<{ id: number; data: Record<string, unknown> }> = [];
  const client = {
    getSpools: async () => spools,
    updateSpool: async (id: number, data: Record<string, unknown>) => {
      updates.push({ id, data });
      return {} as unknown;
    },
  } as unknown as SpoolmanClient;
  return { client, updates };
}

describe('virtualSlotKey (issue #70 — friendly key)', () => {
  it('builds a readable underscore-delimited key mirroring real AMS keys', () => {
    expect(virtualSlotKey('Dry Box A', 1)).toBe('virtual_Dry Box A_tray_1');
    expect(virtualSlotKey('Dryer', 3)).toBe('virtual_Dryer_tray_3');
  });

  it('never starts with sensor. (so it bypasses the entity_id resolver)', () => {
    const key = virtualSlotKey('Anything', 2);
    expect(key.startsWith('sensor.')).toBe(false);
    expect(key.startsWith(VIRTUAL_KEY_PREFIX)).toBe(true);
  });
});

describe('nextSlotNumber (stable, never reused)', () => {
  it('returns 1 for an empty printer', () => {
    expect(nextSlotNumber([])).toBe(1);
  });
  it('returns max+1, so removing a middle slot never reuses a number', () => {
    expect(nextSlotNumber([{ id: 'a', number: 1 }, { id: 'c', number: 3 }])).toBe(4);
  });
});

describe('virtualPrintersToHAPrinters (issue #67/#70)', () => {
  it('maps slots to "Tray N" trays keyed by the friendly key', () => {
    const [hp] = virtualPrintersToHAPrinters([
      { id: 'p1', name: 'Dry Box A', slots: [{ id: 's1', number: 1 }, { id: 's2', number: 2 }] },
    ]);
    expect(hp.brand).toBe('virtual');
    expect(hp.is_virtual).toBe(true);
    expect(hp.name).toBe('Dry Box A');
    expect(hp.external_spools).toEqual([]);
    expect(hp.ams_units).toHaveLength(1);
    expect(hp.ams_units[0].trays).toHaveLength(2);

    const t0 = hp.ams_units[0].trays[0];
    expect(t0.unique_id).toBe('virtual_Dry Box A_tray_1');
    expect(t0.entity_id).toBe('virtual_Dry Box A_tray_1');
    expect(t0.tray_number).toBe(1);
    // not flagged external → renders as "Tray 1", not "External"
    expect(t0.is_external).toBeUndefined();

    expect(hp.ams_units[0].trays[1].unique_id).toBe('virtual_Dry Box A_tray_2');
  });

  it('keeps a stable key when a non-final slot is removed (uses slot.number, not index)', () => {
    const [hp] = virtualPrintersToHAPrinters([
      { id: 'p1', name: 'Dryer', slots: [{ id: 's1', number: 1 }, { id: 's3', number: 3 }] },
    ]);
    expect(hp.ams_units[0].trays.map((t) => t.unique_id)).toEqual([
      'virtual_Dryer_tray_1',
      'virtual_Dryer_tray_3',
    ]);
  });

  it('produces no AMS group for a printer with zero slots', () => {
    const [hp] = virtualPrintersToHAPrinters([{ id: 'p2', name: 'Empty', slots: [] }]);
    expect(hp.ams_units).toEqual([]);
    expect(hp.external_spools).toEqual([]);
  });
});

describe('rekeyVirtualAssignments — key + location remap on rename', () => {
  it('moves active_tray to the new key and follows location when it matches the old name', async () => {
    const { client, updates } = fakeClient([
      {
        id: 7,
        extra: { active_tray: JSON.stringify('virtual_Dry Box A_tray_1') },
        location: 'Dry Box A',
      },
    ]);

    await rekeyVirtualAssignments(client, [
      { oldKey: 'virtual_Dry Box A_tray_1', newKey: 'virtual_Dry Box B_tray_1', oldLocation: 'Dry Box A', newLocation: 'Dry Box B' },
    ]);

    expect(updates).toHaveLength(1);
    const data = updates[0].data as { extra: Record<string, string>; location?: string };
    expect(data.extra.active_tray).toBe(JSON.stringify('virtual_Dry Box B_tray_1'));
    expect(data.location).toBe('Dry Box B');
  });

  it('re-keys but leaves a manually-changed location alone', async () => {
    const { client, updates } = fakeClient([
      {
        id: 8,
        extra: { active_tray: JSON.stringify('virtual_Dry Box A_tray_1') },
        location: 'Somewhere else',
      },
    ]);

    await rekeyVirtualAssignments(client, [
      { oldKey: 'virtual_Dry Box A_tray_1', newKey: 'virtual_Dry Box B_tray_1', oldLocation: 'Dry Box A', newLocation: 'Dry Box B' },
    ]);

    const data = updates[0].data as { extra: Record<string, string>; location?: string };
    expect(data.extra.active_tray).toBe(JSON.stringify('virtual_Dry Box B_tray_1'));
    expect('location' in data).toBe(false);
  });

  it('does not send location when no location remap is provided (sync off)', async () => {
    const { client, updates } = fakeClient([
      { id: 9, extra: { active_tray: JSON.stringify('virtual_Dry Box A_tray_1') }, location: 'Dry Box A' },
    ]);

    await rekeyVirtualAssignments(client, [
      { oldKey: 'virtual_Dry Box A_tray_1', newKey: 'virtual_Dry Box B_tray_1' },
    ]);

    const data = updates[0].data as { extra: Record<string, string>; location?: string };
    expect(data.extra.active_tray).toBe(JSON.stringify('virtual_Dry Box B_tray_1'));
    expect('location' in data).toBe(false);
  });
});

describe('virtual printer sensors & dryer flag', () => {
  it('validates HA sensor entity IDs safely', () => {
    expect(sanitizeSensorEntityId('sensor.drybox_a_humidity')).toBe('sensor.drybox_a_humidity');
    expect(sanitizeSensorEntityId('  sensor.dryer_temp  ')).toBe('sensor.dryer_temp');
    expect(sanitizeSensorEntityId('switch.dryer')).toBeUndefined();
    expect(sanitizeSensorEntityId('sensor.bad/../path')).toBeUndefined();
    expect(sanitizeSensorEntityId('')).toBeUndefined();
  });

  it('hydrates linked HA humidity/temp sensors and passes is_dryer flag', () => {
    const states = new Map<string, HAState>([
      ['sensor.box_hum', { entity_id: 'sensor.box_hum', state: '22.4', attributes: { unit_of_measurement: '%' }, last_changed: '', last_updated: '' }],
      ['sensor.box_temp', { entity_id: 'sensor.box_temp', state: '48.5', attributes: { unit_of_measurement: '°C' }, last_changed: '', last_updated: '' }],
    ]);
    const haPrinters = virtualPrintersToHAPrinters([
      {
        id: 'vp1',
        name: 'Sunlu S4',
        slots: [{ id: 's1', number: 1 }],
        humidityEntityId: 'sensor.box_hum',
        temperatureEntityId: 'sensor.box_temp',
        isDryer: true,
      },
    ], states);

    expect(haPrinters[0].ams_units[0].is_dryer).toBe(true);
    expect(haPrinters[0].ams_units[0].environment).toEqual({
      humidity_percent: 22,
      humidity_entity_id: 'sensor.box_hum',
      temperature: 48.5,
      temperature_unit: '°C',
      temperature_entity_id: 'sensor.box_temp',
    });
  });

  it('identifies keys belonging to a virtual dryer', () => {
    const vps = [
      { id: 'vp1', name: 'Sunlu S4', slots: [{ id: 's1', number: 1 }], isDryer: true },
      { id: 'vp2', name: 'Shelf A', slots: [{ id: 's2', number: 1 }], isDryer: false },
    ];
    expect(findVirtualDryerForKey('virtual_Sunlu S4_tray_1', vps)?.name).toBe('Sunlu S4');
    expect(findVirtualDryerForKey('virtual_Shelf A_tray_1', vps)).toBeNull();
  });
});
