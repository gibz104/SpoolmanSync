import { describe, it, expect } from 'vitest';
import {
  evaluateUnitMoisture,
  formatDriedAgo,
  maxSafeHumidityForMaterial,
  normalizeMoistureConfig,
  parseLastDried,
} from './moisture';
import type { Spool } from './api/spoolman';

function makeSpool(id: number, material: string, lastDried?: string): Spool {
  return {
    id,
    remaining_weight: 800,
    used_weight: 200,
    initial_weight: 1000,
    registered: '2026-01-01T00:00:00Z',
    archived: false,
    extra: lastDried ? { last_dried: JSON.stringify(lastDried) } : {},
    filament: {
      id: id * 10,
      name: `${material} Spool`,
      material,
      color_hex: '112233',
      multi_color_hexes: null,
      multi_color_direction: null,
      density: 1.24,
      diameter: 1.75,
      vendor: null,
    },
  };
}

describe('maxSafeHumidityForMaterial', () => {
  it('applies stricter limits to hygroscopic engineering materials than PLA', () => {
    expect(maxSafeHumidityForMaterial('PA-CF')).toBe(20);
    expect(maxSafeHumidityForMaterial('TPU 95A')).toBe(25);
    expect(maxSafeHumidityForMaterial('PETG Matte')).toBe(35);
    expect(maxSafeHumidityForMaterial('PLA Basic')).toBe(50);
  });

  it('respects an explicit global override', () => {
    expect(maxSafeHumidityForMaterial('PLA', 28)).toBe(28);
  });
});

describe('evaluateUnitMoisture', () => {
  it('flags PETG and TPU in a 38% RH CFS box while leaving PLA unflagged', () => {
    const summary = evaluateUnitMoisture(
      { humidity_percent: 38, temperature: 25.4, temperature_unit: '°C' },
      [
        { trayKey: 't1', spool: makeSpool(1, 'PLA') },
        { trayKey: 't2', spool: makeSpool(2, 'PETG') },
        { trayKey: 't3', spool: makeSpool(3, 'TPU') },
      ]
    );
    expect(summary).not.toBeNull();
    expect(summary!.level).toBe('wet');
    expect(summary!.humidityLabel).toBe('38%');
    expect(summary!.temperatureLabel).toBe('25.4°C');
    expect(summary!.warnings.map((w) => w.spoolId)).toEqual([2, 3]);
  });

  it('maps Bambu classic humidity_index (1 = driest, 5 = wettest in ha-bambulab) cleanly', () => {
    const dry = evaluateUnitMoisture({ humidity_index: 1 }, [{ trayKey: 't1', spool: makeSpool(1, 'PA-CF') }]);
    expect(dry!.level).toBe('dry');
    expect(dry!.humidityLabel).toBe('Dry (1/5)');
    expect(dry!.warnings).toHaveLength(0);

    const wet = evaluateUnitMoisture({ humidity_index: 4 }, [{ trayKey: 't1', spool: makeSpool(1, 'PETG') }]);
    expect(wet!.level).toBe('wet');
    expect(wet!.humidityLabel).toBe('Humid (4/5)');
    expect(wet!.warnings).toHaveLength(1);
  });

  it('formats active drying remaining time for AMS 2 Pro / AMS HT', () => {
    const summary = evaluateUnitMoisture(
      { humidity_percent: 16, temperature: 55, temperature_unit: '°C', drying_active: true, drying_remaining_minutes: 145 },
      []
    );
    expect(summary!.dryingLabel).toBe('Drying (2h 25m left)');
    expect(summary!.level).toBe('dry');
  });

  it('preserves Fahrenheit temperature units from Home Assistant', () => {
    const summary = evaluateUnitMoisture({ humidity_percent: 20, temperature: 77.2, temperature_unit: '°F' }, []);
    expect(summary!.temperatureLabel).toBe('77.2°F');
  });
});

describe('parseLastDried & formatDriedAgo', () => {
  it('parses JSON-encoded Spoolman extra.last_dried and formats relative age', () => {
    const now = Date.parse('2026-11-30T12:00:00Z');
    const spool = makeSpool(1, 'PETG', '2026-11-26T10:00:00Z');
    const iso = parseLastDried(spool);
    expect(iso).toBe('2026-11-26T10:00:00.000Z');
    expect(formatDriedAgo(iso, now)).toBe('Dried 4d ago');
    expect(formatDriedAgo('2026-11-30T09:00:00Z', now)).toBe('Dried today');
    expect(formatDriedAgo('2026-09-15T09:00:00Z', now)).toBe('Dried 2mo ago');
  });

  it('normalizes moisture alert config safely', () => {
    expect(normalizeMoistureConfig({ enabled: true, overrideMaxHumidity: 30 })).toEqual({
      enabled: true,
      overrideMaxHumidity: 30,
    });
    expect(normalizeMoistureConfig({ enabled: false, overrideMaxHumidity: 200 })).toEqual({
      enabled: false,
      overrideMaxHumidity: null,
    });
  });
});
