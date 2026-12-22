import './usage/test-fixtures';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import prisma from '@/lib/db';
import {
  checkBackgroundHumidityAlerts,
  evaluateUnitMoisture,
  formatDriedAgo,
  getActiveHumidityAlerts,
  HUMIDITY_COOLDOWN_MS,
  maxSafeHumidityForMaterial,
  normalizeMoistureConfig,
  parseLastDried,
  resetHumidityCooldown,
  saveMoistureConfig,
  syncHumidityAlerts,
  type EnrichedPrinterForMoisture,
} from './moisture';
import { spoolEvents, HUMIDITY_ALERT_UPDATED } from '@/lib/events';
import { HomeAssistantClient } from './api/homeassistant';
import { SpoolmanClient, type Spool } from './api/spoolman';
import { saveVirtualPrinters, virtualSlotKey } from './virtual-printers';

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

  it('normalizes numbered PA/TPU variants and hyphenated material prefixes like bambu-writeback and ams-drying', () => {
    expect(maxSafeHumidityForMaterial('PA12')).toBe(20);
    expect(maxSafeHumidityForMaterial('PA6')).toBe(20);
    expect(maxSafeHumidityForMaterial('PA12-CF')).toBe(20);
    expect(maxSafeHumidityForMaterial('PA6-GF')).toBe(20);
    expect(maxSafeHumidityForMaterial('PAHT-GF')).toBe(20);
    expect(maxSafeHumidityForMaterial('TPU95A')).toBe(25);
    expect(maxSafeHumidityForMaterial('TPU-95A')).toBe(25);
    expect(maxSafeHumidityForMaterial('TPU90')).toBe(25);
    expect(maxSafeHumidityForMaterial('PLA-Matte')).toBe(50);
    expect(maxSafeHumidityForMaterial('PLA-Silk')).toBe(50);
    expect(maxSafeHumidityForMaterial('PLA-Wood')).toBe(50);
    expect(maxSafeHumidityForMaterial('PETG-Pro')).toBe(35);
    expect(maxSafeHumidityForMaterial('ABS-Plus')).toBe(35);
    // Exact composite entries still win over hyphen-prefix fallback
    expect(maxSafeHumidityForMaterial('PLA-CF')).toBe(45);
    expect(maxSafeHumidityForMaterial('PLA-AERO')).toBe(45);
    // Unknown materials still use the 40% default
    expect(maxSafeHumidityForMaterial('CustomBlend-X')).toBe(40);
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

  it('treats drying_blocked drying_in_progress as active drying even before drying_remaining_minutes reports', () => {
    const summary = evaluateUnitMoisture(
      { drying_blocked_reasons: ['drying_in_progress'] },
      [],
    );
    expect(summary).not.toBeNull();
    expect(summary!.dryingLabel).toBe('Drying');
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
    expect(normalizeMoistureConfig([])).toEqual({ enabled: false, overrideMaxHumidity: null });
    expect(normalizeMoistureConfig({ enabled: true, overrideMaxHumidity: '30' })).toEqual({
      enabled: true,
      overrideMaxHumidity: null,
    });
  });
});

describe('syncHumidityAlerts serialization, hysteresis, cooldown, missing sensor & live updates', () => {
  beforeEach(async () => {
    await prisma.settings.deleteMany();
    await prisma.activityLog.deleteMany();
    resetHumidityCooldown();
    await saveMoistureConfig({ enabled: true, overrideMaxHumidity: null });
  });

  function makePrinter(
    rh: number | null,
    spools: Spool[],
    opts: { sensorMissing?: boolean; overrideMax?: number | null } = {}
  ): EnrichedPrinterForMoisture {
    const assignedTrays = spools.map((spool, idx) => ({ trayKey: `k2_slot_${idx + 1}`, spool }));
    const moisture = rh === null
      ? null
      : evaluateUnitMoisture({ humidity_percent: rh }, assignedTrays, opts.overrideMax);
    return {
      name: 'K2 Plus',
      prefix: 'k2',
      ams_units: [
        {
          entity_id: 'sensor.k2_cfs_box_1_humidity',
          name: 'CFS Box 1',
          ams_number: 1,
          trays: assignedTrays.map((t, idx) => ({
            entity_id: `sensor.${t.trayKey}`,
            unique_id: t.trayKey,
            tray_number: idx + 1,
          })),
          moisture,
          assignedTrays,
          sensorMissing: opts.sensorMissing ?? (rh === null),
        },
      ],
    };
  }

  it('serializes concurrent polls and persists alerts before dispatching notifications', async () => {
    const petg = makeSpool(2, 'PETG');
    const printer = makePrinter(40, [petg]);
    let savedBeforeDispatch = false;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const dispatch = vi.fn().mockImplementation(async () => {
      const persisted = await getActiveHumidityAlerts();
      savedBeforeDispatch = persisted.length === 1 && persisted[0].humidityLabel === '40%';
      await gate;
      return [{ channel: 'ha:persistent', ok: true }];
    });
    const dismiss = vi.fn().mockResolvedValue(undefined);

    const p1 = syncHumidityAlerts([printer], { now: 1_000, dispatch, dismiss });
    const p2 = syncHumidityAlerts([printer], { now: 1_500, dispatch, dismiss });

    // Wait briefly for p1 to enter dispatch, then release
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    expect(savedBeforeDispatch).toBe(true);
    releaseFirst();

    await Promise.all([p1, p2]);
    // Second concurrent poll sees persisted alert from first poll -> zero duplicate notifications!
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await prisma.activityLog.count({ where: { type: 'high_humidity_alert' } })).toBe(1);
  });

  it('applies 3% clear hysteresis band, updates live banner content without re-notifying, and clears at <= limit - 3', async () => {
    const petg = makeSpool(2, 'PETG'); // max 35%
    const dispatch = vi.fn().mockResolvedValue([]);
    const dismiss = vi.fn().mockResolvedValue(undefined);
    const emitted: unknown[] = [];
    const off = spoolEvents.on(HUMIDITY_ALERT_UPDATED, (data) => emitted.push(data));

    try {
      // 36% (> 35%): triggers alert + notification
      let active = await syncHumidityAlerts([makePrinter(36, [petg])], { now: 10_000, dispatch, dismiss });
      expect(active).toHaveLength(1);
      expect(active[0].humidityLabel).toBe('36%');
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(emitted).toHaveLength(1);

      // Rises to 48%: updates stored alert and emits live banner event, NO duplicate push notification
      active = await syncHumidityAlerts([makePrinter(48, [petg])], { now: 20_000, dispatch, dismiss });
      expect(active).toHaveLength(1);
      expect(active[0].humidityLabel).toBe('48%');
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(emitted).toHaveLength(2);
      expect((await getActiveHumidityAlerts())[0].humidityLabel).toBe('48%');

      // Drops to 33% (> 35 - 3 = 32): stays active under hysteresis, updates label to 33%
      active = await syncHumidityAlerts([makePrinter(33, [petg])], { now: 30_000, dispatch, dismiss });
      expect(active).toHaveLength(1);
      expect(active[0].humidityLabel).toBe('33%');
      expect(dismiss).not.toHaveBeenCalled();

      // Drops to 32% (<= 35 - 3): resolves and dismisses HA notification
      active = await syncHumidityAlerts([makePrinter(32, [petg])], { now: 40_000, dispatch, dismiss });
      expect(active).toHaveLength(0);
      expect(dismiss).toHaveBeenCalledTimes(1);
      expect(await getActiveHumidityAlerts()).toEqual([]);
    } finally {
      off();
    }
  });

  it('clears hysteresis alert immediately when the affected spool is removed', async () => {
    const petg = makeSpool(2, 'PETG');
    const pla = makeSpool(1, 'PLA');
    const dispatch = vi.fn().mockResolvedValue([]);
    const dismiss = vi.fn().mockResolvedValue(undefined);

    await syncHumidityAlerts([makePrinter(38, [petg, pla])], { now: 10_000, dispatch, dismiss });
    expect(await getActiveHumidityAlerts()).toHaveLength(1);

    // Humidity still 34% (within PETG hysteresis band), but PETG spool was removed (only PLA left)
    const active = await syncHumidityAlerts([makePrinter(34, [pla])], { now: 20_000, dispatch, dismiss });
    expect(active).toHaveLength(0);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('preserves active alert when sensor reading is temporarily missing/unavailable', async () => {
    const petg = makeSpool(2, 'PETG');
    const dispatch = vi.fn().mockResolvedValue([]);
    const dismiss = vi.fn().mockResolvedValue(undefined);

    await syncHumidityAlerts([makePrinter(40, [petg])], { now: 10_000, dispatch, dismiss });
    expect(dispatch).toHaveBeenCalledTimes(1);

    // Sensor temporarily unavailable -> alert is preserved (no dismiss, no re-notify when back!)
    const duringOutage = await syncHumidityAlerts([makePrinter(null, [petg], { sensorMissing: true })], {
      now: 20_000,
      dispatch,
      dismiss,
    });
    expect(duringOutage).toHaveLength(1);
    expect(dismiss).not.toHaveBeenCalled();

    // Sensor returns at 40% -> already active, no duplicate notification!
    const afterOutage = await syncHumidityAlerts([makePrinter(40, [petg])], { now: 30_000, dispatch, dismiss });
    expect(afterOutage).toHaveLength(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('enforces 6-hour per-unitKey notification cooldown across resolve/re-trigger flaps', async () => {
    const petg = makeSpool(2, 'PETG');
    const dispatch = vi.fn().mockResolvedValue([]);
    const dismiss = vi.fn().mockResolvedValue(undefined);

    const t0 = 1_000_000;
    await syncHumidityAlerts([makePrinter(40, [petg])], { now: t0, dispatch, dismiss });
    expect(dispatch).toHaveBeenCalledTimes(1);

    // Resolve fully at 30%
    await syncHumidityAlerts([makePrinter(30, [petg])], { now: t0 + 60_000, dispatch, dismiss });
    expect(await getActiveHumidityAlerts()).toHaveLength(0);

    // Spike again 1 hour later (within 6h cooldown): banner updates, notification suppressed!
    const activeWithinCooldown = await syncHumidityAlerts([makePrinter(42, [petg])], {
      now: t0 + 60 * 60 * 1000,
      dispatch,
      dismiss,
    });
    expect(activeWithinCooldown).toHaveLength(1);
    expect(dispatch).toHaveBeenCalledTimes(1);

    // Resolve and spike again after 6 hours -> notification fires again!
    await syncHumidityAlerts([makePrinter(30, [petg])], { now: t0 + HUMIDITY_COOLDOWN_MS, dispatch, dismiss });
    await syncHumidityAlerts([makePrinter(44, [petg])], {
      now: t0 + HUMIDITY_COOLDOWN_MS + 1_000,
      dispatch,
      dismiss,
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});

describe('checkBackgroundHumidityAlerts targeted HA sensor reads', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await prisma.settings.deleteMany();
    await prisma.activityLog.deleteMany();
    await prisma.spoolmanConnection.deleteMany();
    resetHumidityCooldown();
    await saveMoistureConfig({ enabled: true, overrideMaxHumidity: null });
    await prisma.spoolmanConnection.create({ data: { url: 'http://spoolman.local:7912' } });
    await saveVirtualPrinters([
      {
        id: 'drybox1',
        name: 'Dry Box 1',
        humidityEntityId: 'sensor.drybox_humidity',
        temperatureEntityId: 'sensor.drybox_temp',
        slots: [{ id: 's1', number: 1 }],
      },
    ]);
  });

  it('uses getStatesForEntities for virtual printer sensors and preserves alerts on 404 or sensor fetch errors', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const petg = makeSpool(2, 'PETG');
    petg.extra = { active_tray: JSON.stringify(virtualSlotKey('Dry Box 1', 1)) };

    const getStates = vi.fn().mockRejectedValue(new Error('HA API error: 500 - broken global /api/states'));
    const getStatesForEntities = vi.fn();
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockImplementation(async () => {
      const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
      client.discoverPrinters = vi.fn().mockResolvedValue([]);
      client.getStates = getStates;
      client.getStatesForEntities = getStatesForEntities;
      client.callService = vi.fn().mockResolvedValue(undefined);
      return client;
    });
    vi.spyOn(SpoolmanClient.prototype, 'getSpools').mockResolvedValue([petg]);

    // 1. High humidity (42% > 35% PETG limit) triggers alert using targeted sensor read
    getStatesForEntities.mockResolvedValueOnce([
      {
        entity_id: 'sensor.drybox_humidity',
        state: '42',
        attributes: {},
        last_changed: '2026-12-13T00:00:00Z',
        last_updated: '2026-12-13T00:00:00Z',
      },
      {
        entity_id: 'sensor.drybox_temp',
        state: '24.5',
        attributes: { unit_of_measurement: '°C' },
        last_changed: '2026-12-13T00:00:00Z',
        last_updated: '2026-12-13T00:00:00Z',
      },
    ]);
    const initial = await checkBackgroundHumidityAlerts();
    expect(getStates).not.toHaveBeenCalled();
    expect(getStatesForEntities).toHaveBeenCalledWith(['sensor.drybox_humidity', 'sensor.drybox_temp']);
    expect(initial).toHaveLength(1);
    expect(initial[0].humidityLabel).toBe('42%');

    // 2. Sensor temporarily 404s (empty array) -> sensorMissing=true preserves alert without flapping
    getStatesForEntities.mockResolvedValueOnce([]);
    const onMissing = await checkBackgroundHumidityAlerts();
    expect(onMissing).toHaveLength(1);
    expect(onMissing[0].humidityLabel).toBe('42%');

    // 3. Sensor fetch throws (e.g. HA 503 outage) -> caught, sensorMissing=true preserves alert
    getStatesForEntities.mockRejectedValueOnce(new Error('HA API error: 503 - Service Unavailable'));
    const onError = await checkBackgroundHumidityAlerts();
    expect(onError).toHaveLength(1);
    expect(onError[0].humidityLabel).toBe('42%');
    expect(warnSpy).toHaveBeenCalledWith('[moisture] Could not read HA sensor states for virtual printers:', expect.any(Error));
    warnSpy.mockRestore();
  });
});
