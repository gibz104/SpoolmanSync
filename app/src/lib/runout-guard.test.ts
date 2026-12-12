import './usage/test-fixtures';
import { describe, it, expect, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import prisma from '@/lib/db';
import {
  evaluateRunoutRisk,
  evaluateRunoutRiskWithScope,
  spoolsMatchForBackup,
  formatRunoutMessage,
  normalizeRunoutConfig,
  reportRunoutWarnings,
  clearRunoutWarnings,
  clearAllRunoutWarnings,
  getActiveRunoutWarnings,
  DEFAULT_RUNOUT_CONFIG,
  type RunoutGuardConfig,
  type RunoutWarning,
} from './runout-guard';
import {
  ACTIVE_HUMIDITY_ALERTS_KEY,
  getActiveHumidityAlerts,
  getMoistureConfig,
  saveMoistureConfig,
} from './moisture';
import { POST as postAlertsRoute } from '@/app/api/alerts/route';
import type { Spool } from './api/spoolman';
import type { PrinterWatch } from './usage/printers';
import type { SessionState } from './usage/session';

function makeSpool(id: number, overrides: {
  tray?: string;
  remaining?: number;
  material?: string;
  color?: string | null;
  name?: string;
  vendor?: string;
  archived?: boolean;
} = {}): Spool {
  return {
    id,
    remaining_weight: overrides.remaining ?? 500,
    used_weight: 500,
    initial_weight: 1000,
    registered: '2026-01-01T00:00:00Z',
    archived: overrides.archived ?? false,
    extra: overrides.tray ? { active_tray: JSON.stringify(overrides.tray) } : {},
    filament: {
      id: id * 10,
      name: overrides.name ?? 'Matte Charcoal',
      material: overrides.material ?? 'PLA',
      color_hex: overrides.color === undefined ? '222222' : overrides.color,
      multi_color_hexes: null,
      multi_color_direction: null,
      density: 1.24,
      diameter: 1.75,
      vendor: overrides.vendor ? { id: 1, name: overrides.vendor, registered: '2026-01-01' } : null,
    },
  };
}

function makeBambuWatch(): PrinterWatch {
  return {
    prefix: 'x1c',
    name: 'Bambu X1C',
    brand: 'bambu_lab',
    status: 'sensor.x1c_print_status',
    trays: [
      { key: 'x1c_ams1_tray_1', entityId: 'sensor.x1c_ams_1_tray_1', label: 'AMS 1 Tray 1', external: false },
      { key: 'x1c_ams1_tray_2', entityId: 'sensor.x1c_ams_1_tray_2', label: 'AMS 1 Tray 2', external: false },
      { key: 'x1c_ext', entityId: 'sensor.x1c_external_spool', label: 'External', external: true },
    ],
    slicerNames: {},
  };
}

function makeCrealityWatch(): PrinterWatch {
  return {
    prefix: 'k2',
    name: 'Creality K2 Plus',
    brand: 'creality',
    status: 'sensor.k2_print_status',
    trays: [
      { key: 'k2_cfs1_slot_1', entityId: 'sensor.k2_cfs_box_1_slot_1', label: 'CFS Box 1 Slot 1', external: false },
      { key: 'k2_cfs1_slot_2', entityId: 'sensor.k2_cfs_box_1_slot_2', label: 'CFS Box 1 Slot 2', external: false },
    ],
    slicerNames: {},
  };
}

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    startedAt: 1000,
    sawStart: true,
    job: { name: 'Gridfinity Bin', file: 'gridfinity.3mf' },
    statusAt: 1000,
    runningSince: 1000,
    progress: 0,
    plate: null,
    counter: null,
    counterAt: null,
    restarted: false,
    used: {},
    lastTray: null,
    idleSince: null,
    seenAt: 1000,
    ...overrides,
  };
}

describe('spoolsMatchForBackup', () => {
  it('matches spools with same base material and color across vendors', () => {
    const a = makeSpool(1, { material: 'PLA Matte', color: '#112233', vendor: 'Polymaker' });
    const b = makeSpool(2, { material: 'PLA', color: '112233ff', vendor: 'Bambu Lab' });
    expect(spoolsMatchForBackup(a, b)).toBe(true);
  });

  it('rejects different composite material or color', () => {
    const pla = makeSpool(1, { material: 'PLA', color: '112233' });
    const plaCf = makeSpool(2, { material: 'PLA-CF', color: '112233' });
    const diffColor = makeSpool(3, { material: 'PLA', color: 'ffffff' });
    expect(spoolsMatchForBackup(pla, plaCf)).toBe(false);
    expect(spoolsMatchForBackup(pla, diffColor)).toBe(false);
  });
});

describe('evaluateRunoutRisk (Bambu)', () => {
  const cfg: RunoutGuardConfig = { ...DEFAULT_RUNOUT_CONFIG, safetyMarginPercent: 10 };

  it('warns when a Bambu tray does not have enough filament including margin', () => {
    const spools = [makeSpool(1, { tray: 'x1c_ams1_tray_1', remaining: 100, vendor: 'Polymaker' })];
    const session = makeSession({
      plate: { grams: 100, trays: { x1c_ams1_tray_1: 100 }, fresh: true },
    });

    const warnings = evaluateRunoutRisk(makeBambuWatch(), session, spools, cfg, 2000);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      trayKey: 'x1c_ams1_tray_1',
      spoolId: 1,
      neededGrams: 110,
      slicerGrams: 100,
      remainingGrams: 100,
      shortfallGrams: 10,
      backupGrams: 0,
      reason: 'insufficient_for_print',
    });
    expect(formatRunoutMessage(warnings).message).toContain('No matching backup spool.');
  });

  it('suppresses warning when a matching backup spool in another AMS tray covers the shortfall', () => {
    const spools = [
      makeSpool(1, { tray: 'x1c_ams1_tray_1', remaining: 60, material: 'PLA', color: '222222' }),
      makeSpool(2, { tray: 'x1c_ams1_tray_2', remaining: 400, material: 'PLA Matte', color: '222222' }),
    ];
    const session = makeSession({
      plate: { grams: 120, trays: { x1c_ams1_tray_1: 120 }, fresh: true },
    });

    const warnings = evaluateRunoutRisk(makeBambuWatch(), session, spools, cfg);
    expect(warnings).toHaveLength(0);
  });

  it('subtracts a backup tray own print requirement before counting its spare grams', () => {
    // Tray 1 needs 100g (110g w/ margin), has 60g (50g short).
    // Tray 2 needs 100g (110g w/ margin), has 120g -> only 10g spare! Still 40g short.
    const spools = [
      makeSpool(1, { tray: 'x1c_ams1_tray_1', remaining: 60, material: 'PLA', color: '222222' }),
      makeSpool(2, { tray: 'x1c_ams1_tray_2', remaining: 120, material: 'PLA', color: '222222' }),
    ];
    const session = makeSession({
      plate: { grams: 200, trays: { x1c_ams1_tray_1: 100, x1c_ams1_tray_2: 100 }, fresh: true },
    });

    const warnings = evaluateRunoutRisk(makeBambuWatch(), session, spools, cfg);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].trayKey).toBe('x1c_ams1_tray_1');
    expect(warnings[0].backupGrams).toBe(10);
    expect(warnings[0].shortfallGrams).toBe(40);
  });

  it('does not treat AMS trays as auto-refill backup for an external spool print', () => {
    const spools = [
      makeSpool(1, { tray: 'x1c_ext', remaining: 30, material: 'PLA', color: '222222' }),
      makeSpool(2, { tray: 'x1c_ams1_tray_1', remaining: 800, material: 'PLA', color: '222222' }),
    ];
    const session = makeSession({
      plate: { grams: 80, trays: { x1c_ext: 80 }, fresh: true },
    });

    const warnings = evaluateRunoutRisk(makeBambuWatch(), session, spools, cfg);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].trayKey).toBe('x1c_ext');
    expect(warnings[0].backupGrams).toBe(0);
  });

  it('returns nothing when disabled', () => {
    const spools = [makeSpool(1, { tray: 'x1c_ams1_tray_1', remaining: 10 })];
    const session = makeSession({
      plate: { grams: 100, trays: { x1c_ams1_tray_1: 100 }, fresh: true },
    });
    expect(evaluateRunoutRisk(makeBambuWatch(), session, spools, { ...cfg, enabled: false })).toEqual([]);
  });

  it('does not double-count one backup spool across multiple short trays in the same print', () => {
    const watch: PrinterWatch = {
      ...makeBambuWatch(),
      trays: [
        { key: 'x1c_ams1_tray_1', entityId: 'sensor.x1c_ams_1_tray_1', label: 'AMS 1 Tray 1', external: false },
        { key: 'x1c_ams1_tray_2', entityId: 'sensor.x1c_ams_1_tray_2', label: 'AMS 1 Tray 2', external: false },
        { key: 'x1c_ams1_tray_3', entityId: 'sensor.x1c_ams_1_tray_3', label: 'AMS 1 Tray 3', external: false },
      ],
    };
    // 50 + 50 + 60 = 160g loaded for a 200g print (0% margin) -> 40g guaranteed shortfall.
    const spools = [
      makeSpool(1, { tray: 'x1c_ams1_tray_1', remaining: 50, material: 'PLA', color: '222222' }),
      makeSpool(2, { tray: 'x1c_ams1_tray_2', remaining: 50, material: 'PLA', color: '222222' }),
      makeSpool(3, { tray: 'x1c_ams1_tray_3', remaining: 60, material: 'PLA', color: '222222' }),
    ];
    const session = makeSession({
      plate: { grams: 200, trays: { x1c_ams1_tray_1: 100, x1c_ams1_tray_2: 100 }, fresh: true },
    });

    const warnings = evaluateRunoutRisk(watch, session, spools, { ...cfg, safetyMarginPercent: 0 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      trayKey: 'x1c_ams1_tray_2',
      backupGrams: 10,
      shortfallGrams: 40,
    });
  });

  it('scales Bambu slicer grams by remaining share for power-loss resumed prints', () => {
    // 200g plate resumed at 60% -> only 40% (80g) remains; with 10% margin = 88g.
    const spools = [makeSpool(1, { tray: 'x1c_ams1_tray_1', remaining: 95, material: 'PLA', color: '222222' })];
    const resumed = makeSession({
      resumedFrom: 60,
      plate: { grams: 200, trays: { x1c_ams1_tray_1: 200 }, fresh: true },
    });
    expect(evaluateRunoutRisk(makeBambuWatch(), resumed, spools, cfg)).toHaveLength(0);

    // With warmup printingFrom=20 and resumedFrom=60: resumedShare = 40/80 = 0.5 -> 100g remains (110g w/ margin).
    const resumedWarmup = makeSession({
      printingFrom: 20,
      resumedFrom: 60,
      plate: { grams: 200, trays: { x1c_ams1_tray_1: 200 }, fresh: true },
    });
    const warnings = evaluateRunoutRisk(makeBambuWatch(), resumedWarmup, spools, cfg);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      slicerGrams: 100,
      neededGrams: 110,
      shortfallGrams: 15,
    });
  });

  it('matches spools assigned by pre-migration entity_id when unique_id is not set on the spool', () => {
    const spools = [
      makeSpool(1, { tray: 'sensor.x1c_ams_1_tray_1', remaining: 40, material: 'PLA', color: '222222' }),
    ];
    const session = makeSession({
      plate: { grams: 100, trays: { x1c_ams1_tray_1: 100 }, fresh: true },
    });
    const warnings = evaluateRunoutRisk(makeBambuWatch(), session, spools, cfg);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].spoolId).toBe(1);
    expect(warnings[0].trayKey).toBe('x1c_ams1_tray_1');
  });

  it('avoids false urgent alerts on 95% auto-refill onto Tray B for unsplit plates', () => {
    // 200g unsplit plate: Tray 1 ran out at 95% (190g used) and auto-refilled onto Tray 2
    // which has 50g remaining (plenty for the remaining 5% = 10g / 11g with 10% margin).
    const spools = [
      makeSpool(1, { tray: 'x1c_ams1_tray_1', remaining: 0, material: 'PLA', color: '222222' }),
      makeSpool(2, { tray: 'x1c_ams1_tray_2', remaining: 50, material: 'PLA', color: '222222' }),
    ];
    const session = makeSession({
      progress: 95,
      lastTray: 'x1c_ams1_tray_2',
      used: { x1c_ams1_tray_1: 190 },
      plate: { grams: 200, trays: null, fresh: true },
    });

    const result = evaluateRunoutRiskWithScope(makeBambuWatch(), session, spools, cfg);
    expect(result.scope).toEqual({ kind: 'tray', trayKey: 'x1c_ams1_tray_2' });
    expect(result.warnings).toEqual([]);
  });

  it('still warns on genuine low filament on unsplit plates without double-subtracting session.used', () => {
    // 200g unsplit plate at 60% progress -> 40% (80g, 88g w/ 10% margin) remains.
    // Even though session.used already recorded 120g on Tray 1, Tray 1 only has 50g left
    // and must still warn for the 38g shortfall (no double subtraction of session.used).
    const spools = [
      makeSpool(1, { tray: 'x1c_ams1_tray_1', remaining: 50, material: 'PLA', color: '222222' }),
    ];
    const session = makeSession({
      progress: 60,
      lastTray: 'x1c_ams1_tray_1',
      used: { x1c_ams1_tray_1: 120 },
      plate: { grams: 200, trays: null, fresh: true },
    });

    const warnings = evaluateRunoutRisk(makeBambuWatch(), session, spools, cfg);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      trayKey: 'x1c_ams1_tray_1',
      slicerGrams: 80,
      neededGrams: 88,
      remainingGrams: 50,
      shortfallGrams: 38,
    });

    // Late auto-refill at 95% onto Tray 2 with only 5g left (needs 10g * 1.1 = 11g) still fires
    const lateShortSpools = [
      makeSpool(1, { tray: 'x1c_ams1_tray_1', remaining: 0, material: 'PLA', color: '222222' }),
      makeSpool(2, { tray: 'x1c_ams1_tray_2', remaining: 5, material: 'PLA', color: '222222' }),
    ];
    const lateSession = makeSession({
      progress: 95,
      lastTray: 'x1c_ams1_tray_2',
      used: { x1c_ams1_tray_1: 190 },
      plate: { grams: 200, trays: null, fresh: true },
    });
    const lateWarnings = evaluateRunoutRisk(makeBambuWatch(), lateSession, lateShortSpools, cfg);
    expect(lateWarnings).toHaveLength(1);
    expect(lateWarnings[0]).toMatchObject({
      trayKey: 'x1c_ams1_tray_2',
      slicerGrams: 10,
      neededGrams: 11,
      shortfallGrams: 6,
    });
  });

  it('evaluates full plate at 4-color AMS 3H start (unsplit plate at 0% / preparing)', () => {
    const ams3hWatch: PrinterWatch = {
      ...makeBambuWatch(),
      trays: [1, 2, 3, 4].map((n) => ({
        key: `h3c_ams3h_tray_${n}`,
        entityId: `sensor.h3c_ams_3h_tray_${n}`,
        label: `AMS 3H Tray ${n}`,
        external: false,
      })),
    };
    const spools = [
      makeSpool(1, { tray: 'h3c_ams3h_tray_1', remaining: 40, material: 'PLA', color: 'aa0000' }),
      makeSpool(2, { tray: 'h3c_ams3h_tray_2', remaining: 800, material: 'PLA', color: '00aa00' }),
      makeSpool(3, { tray: 'h3c_ams3h_tray_3', remaining: 700, material: 'PLA', color: '0000aa' }),
      makeSpool(4, { tray: 'h3c_ams3h_tray_4', remaining: 600, material: 'PLA', color: 'aaaa00' }),
    ];
    // Preparing (printingFrom: null, progress: 2 during leveling) must still demand 100% of plate
    const session = makeSession({
      progress: 2,
      printingFrom: null,
      lastTray: 'h3c_ams3h_tray_1',
      plate: { grams: 120, trays: null, fresh: true },
    });

    const result = evaluateRunoutRiskWithScope(ams3hWatch, session, spools, cfg);
    expect(result.scope).toEqual({ kind: 'tray', trayKey: 'h3c_ams3h_tray_1' });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({
      trayKey: 'h3c_ams3h_tray_1',
      slicerGrams: 120,
      neededGrams: 132,
      shortfallGrams: 92,
    });
  });
});

describe('evaluateRunoutRisk (Creality)', () => {
  it('warns when feeding Creality CFS slot starts below floor with no backup', () => {
    const spools = [makeSpool(1, { tray: 'k2_cfs1_slot_1', remaining: 28, material: 'PETG', color: '0055ff' })];
    const session = makeSession({ lastTray: 'k2_cfs1_slot_1' });

    const warnings = evaluateRunoutRisk(makeCrealityWatch(), session, spools, DEFAULT_RUNOUT_CONFIG);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      reason: 'below_creality_floor',
      neededGrams: 50,
      remainingGrams: 28,
      shortfallGrams: 22,
    });
  });

  it('suppresses Creality floor warning when another CFS slot holds a matching backup', () => {
    const spools = [
      makeSpool(1, { tray: 'k2_cfs1_slot_1', remaining: 28, material: 'PETG', color: '0055ff' }),
      makeSpool(2, { tray: 'k2_cfs1_slot_2', remaining: 500, material: 'PETG', color: '0055ff' }),
    ];
    const session = makeSession({ lastTray: 'k2_cfs1_slot_1' });

    expect(evaluateRunoutRisk(makeCrealityWatch(), session, spools, DEFAULT_RUNOUT_CONFIG)).toHaveLength(0);
  });

  it('includes partial backup grams in Creality floor message instead of claiming no backup', () => {
    const spools = [
      makeSpool(1, { tray: 'k2_cfs1_slot_1', remaining: 20, material: 'PETG', color: '0055ff' }),
      makeSpool(2, { tray: 'k2_cfs1_slot_2', remaining: 15, material: 'PETG', color: '0055ff' }),
    ];
    const session = makeSession({ lastTray: 'k2_cfs1_slot_1' });

    const warnings = evaluateRunoutRisk(makeCrealityWatch(), session, spools, DEFAULT_RUNOUT_CONFIG);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].backupGrams).toBe(15);
    const formatted = formatRunoutMessage(warnings);
    expect(formatted.message).toContain('(+15g backup)');
    expect(formatted.message).not.toContain('No matching backup spool.');
  });
});

describe('normalizeRunoutConfig', () => {
  it('requires finite numbers and never coerces null, empty string, false, or [] to 0', () => {
    for (const bad of [null, '', false, [], NaN, Infinity, '50']) {
      const cfg = normalizeRunoutConfig({
        enabled: true,
        safetyMarginPercent: bad,
        crealityMinGrams: bad,
      });
      expect(cfg.safetyMarginPercent, String(bad)).toBe(DEFAULT_RUNOUT_CONFIG.safetyMarginPercent);
      expect(cfg.crealityMinGrams, String(bad)).toBe(DEFAULT_RUNOUT_CONFIG.crealityMinGrams);
    }
    expect(normalizeRunoutConfig([])).toEqual(DEFAULT_RUNOUT_CONFIG);
    expect(normalizeRunoutConfig({ enabled: false, safetyMarginPercent: 0, crealityMinGrams: 0 })).toEqual({
      enabled: false,
      safetyMarginPercent: 0,
      crealityMinGrams: 0,
    });
  });
});

describe('reportRunoutWarnings persistence, dedup, serialization & /api/alerts', () => {
  beforeEach(async () => {
    await prisma.settings.deleteMany();
    await prisma.activityLog.deleteMany();
    await prisma.hAConnection.deleteMany();
    await prisma.spoolmanConnection.deleteMany();
  });

  function makeWarning(overrides: Partial<RunoutWarning> = {}): RunoutWarning {
    return {
      printerPrefix: 'x1c',
      printerName: 'X1C',
      jobName: 'part.3mf',
      trayKey: 'x1c_ams1_tray_1',
      trayLabel: 'AMS 1 Tray 1',
      spoolId: 1,
      spoolName: 'PLA Black',
      material: 'PLA',
      colorHex: '222222',
      neededGrams: 100,
      slicerGrams: 95,
      remainingGrams: 40,
      shortfallGrams: 60,
      backupGrams: 0,
      reason: 'insufficient_for_print',
      timestamp: Date.now(),
      ...overrides,
    };
  }

  it('deduplicates notifications & activity logs for already-active (printerPrefix, trayKey, spoolId)', async () => {
    const w = makeWarning();
    await reportRunoutWarnings('x1c', [w]);
    await reportRunoutWarnings('x1c', [{ ...w, remainingGrams: 38, timestamp: Date.now() + 1000 }]);

    const logs = await prisma.activityLog.findMany({ where: { type: 'runout_warning' } });
    expect(logs).toHaveLength(1);
    const active = await getActiveRunoutWarnings();
    expect(active).toHaveLength(1);
    expect(active[0].remainingGrams).toBe(38);
  });

  it('serializes concurrent printer updates without clobbering each other and clears cleanly', async () => {
    await Promise.all([
      reportRunoutWarnings('x1c', [makeWarning({ printerPrefix: 'x1c', printerName: 'X1C' })]),
      reportRunoutWarnings('k2', [makeWarning({ printerPrefix: 'k2', printerName: 'K2 Plus', trayKey: 'k2_slot_1', spoolId: 2 })]),
    ]);

    const active = await getActiveRunoutWarnings();
    expect(active.map((w) => w.printerPrefix).sort()).toEqual(['k2', 'x1c']);

    await clearRunoutWarnings('x1c');
    expect((await getActiveRunoutWarnings()).map((w) => w.printerPrefix)).toEqual(['k2']);

    await clearAllRunoutWarnings();
    expect(await getActiveRunoutWarnings()).toEqual([]);
  });

  it('POST /api/alerts clears active runout & moisture alerts on disable and validates thresholdValue', async () => {
    await reportRunoutWarnings('x1c', [makeWarning()]);
    await saveMoistureConfig({ enabled: true, overrideMaxHumidity: null });
    await prisma.settings.upsert({
      where: { key: ACTIVE_HUMIDITY_ALERTS_KEY },
      create: {
        key: ACTIVE_HUMIDITY_ALERTS_KEY,
        value: JSON.stringify([{
          unitKey: 'x1c:ams_1',
          printerName: 'X1C',
          unitName: 'AMS 1',
          humidityLabel: '55%',
          effectiveHumidityPercent: 55,
          affectedSpools: [],
          timestamp: Date.now(),
        }]),
      },
      update: {},
    });

    const disableRunout = await postAlertsRoute(
      new NextRequest('http://localhost/api/alerts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'runout_guard', enabled: false, safetyMarginPercent: 5, crealityMinGrams: 50 }),
      })
    );
    expect(disableRunout.status).toBe(200);
    expect(await getActiveRunoutWarnings()).toEqual([]);

    const disableMoisture = await postAlertsRoute(
      new NextRequest('http://localhost/api/alerts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'moisture', enabled: false, overrideMaxHumidity: null }),
      })
    );
    expect(disableMoisture.status).toBe(200);
    expect(await getActiveHumidityAlerts()).toEqual([]);

    // Reject malformed JSON, arrays, and non-finite/non-number thresholdValue
    const badJson = await postAlertsRoute(
      new NextRequest('http://localhost/api/alerts', { method: 'POST', body: '{bad' })
    );
    expect(badJson.status).toBe(400);

    const arrBody = await postAlertsRoute(
      new NextRequest('http://localhost/api/alerts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '[]',
      })
    );
    expect(arrBody.status).toBe(400);

    for (const badThreshold of [null, '10', -5, true]) {
      const res = await postAlertsRoute(
        new NextRequest('http://localhost/api/alerts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true, thresholdType: 'percentage', thresholdValue: badThreshold }),
        })
      );
      expect(res.status, String(badThreshold)).toBe(400);
    }
  });

  it('rejects out-of-range or non-number overrideMaxHumidity in POST /api/alerts (moisture) with 400', async () => {
    await saveMoistureConfig({ enabled: true, overrideMaxHumidity: 30 });

    for (const badOverride of [4, 96, 0, -10, '30', '', true, []]) {
      const res = await postAlertsRoute(
        new NextRequest('http://localhost/api/alerts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'moisture', enabled: true, overrideMaxHumidity: badOverride }),
        })
      );
      expect(res.status, String(badOverride)).toBe(400);
    }
    // Existing saved override must remain untouched after rejected requests
    expect(await getMoistureConfig()).toEqual({ enabled: true, overrideMaxHumidity: 30 });

    // Valid boundaries (5, 95) and explicit null reset succeed
    for (const valid of [5, 95, null]) {
      const res = await postAlertsRoute(
        new NextRequest('http://localhost/api/alerts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'moisture', enabled: true, overrideMaxHumidity: valid }),
        })
      );
      expect(res.status, String(valid)).toBe(200);
      expect(await getMoistureConfig()).toEqual({ enabled: true, overrideMaxHumidity: valid });
    }
  });

  it('preserves other trays on incremental single-tray checks and clears only on tray resolve or full clear', async () => {
    const w1 = makeWarning({ printerPrefix: 'k2', printerName: 'K2 Plus', trayKey: 'k2_cfs1_slot_1', trayLabel: 'CFS Box 1 Slot 1', spoolId: 1, reason: 'below_creality_floor' });
    const w2 = makeWarning({ printerPrefix: 'k2', printerName: 'K2 Plus', trayKey: 'k2_cfs1_slot_2', trayLabel: 'CFS Box 1 Slot 2', spoolId: 2, reason: 'below_creality_floor' });

    // Slot 1 is short -> adds Slot 1 warning
    await reportRunoutWarnings('k2', [w1], { trayKey: 'k2_cfs1_slot_1' });
    expect((await getActiveRunoutWarnings()).map((w) => w.trayKey)).toEqual(['k2_cfs1_slot_1']);

    // Switch to healthy Slot 2 -> Slot 1 warning must NOT be wiped
    await reportRunoutWarnings('k2', [], { trayKey: 'k2_cfs1_slot_2' });
    expect((await getActiveRunoutWarnings()).map((w) => w.trayKey)).toEqual(['k2_cfs1_slot_1']);

    // Switch to also-short Slot 2 -> BOTH Slot 1 and Slot 2 warnings are active, and only Slot 2 is newly logged
    await reportRunoutWarnings('k2', [w2], { trayKey: 'k2_cfs1_slot_2' });
    expect((await getActiveRunoutWarnings()).map((w) => w.trayKey).sort()).toEqual(['k2_cfs1_slot_1', 'k2_cfs1_slot_2']);
    const logs = await prisma.activityLog.findMany({ where: { type: 'runout_warning' }, orderBy: { createdAt: 'asc' } });
    expect(logs).toHaveLength(2);
    expect(logs[1].message).toContain('CFS Box 1 Slot 2');
    expect(logs[1].message).not.toContain('CFS Box 1 Slot 1');

    // Resolving Slot 1 removes ONLY Slot 1, preserving Slot 2
    await reportRunoutWarnings('k2', [], { trayKey: 'k2_cfs1_slot_1' });
    expect((await getActiveRunoutWarnings()).map((w) => w.trayKey)).toEqual(['k2_cfs1_slot_2']);

    // Resolving the last remaining tray clears the printer completely
    await reportRunoutWarnings('k2', [], { trayKey: 'k2_cfs1_slot_2' });
    expect(await getActiveRunoutWarnings()).toEqual([]);

    // evaluateRunoutRiskWithScope distinguishes full-plate vs single-tray vs none
    const splitRes = evaluateRunoutRiskWithScope(
      makeBambuWatch(),
      makeSession({ plate: { grams: 100, trays: { x1c_ams1_tray_1: 100 }, fresh: true } }),
      [makeSpool(1, { tray: 'x1c_ams1_tray_1', remaining: 500 })],
      DEFAULT_RUNOUT_CONFIG
    );
    expect(splitRes.scope).toEqual({ kind: 'full' });

    const unsplitRes = evaluateRunoutRiskWithScope(
      makeBambuWatch(),
      makeSession({ plate: { grams: 100, trays: null, fresh: true }, lastTray: 'x1c_ams1_tray_2' }),
      [makeSpool(1, { tray: 'x1c_ams1_tray_1', remaining: 500 }), makeSpool(2, { tray: 'x1c_ams1_tray_2', remaining: 500 })],
      DEFAULT_RUNOUT_CONFIG
    );
    expect(unsplitRes.scope).toEqual({ kind: 'tray', trayKey: 'x1c_ams1_tray_2' });

    const crealityUnknownRes = evaluateRunoutRiskWithScope(
      makeCrealityWatch(),
      makeSession({ lastTray: null }),
      [makeSpool(1, { tray: 'k2_cfs1_slot_1', remaining: 20 }), makeSpool(2, { tray: 'k2_cfs1_slot_2', remaining: 500 })],
      DEFAULT_RUNOUT_CONFIG
    );
    expect(crealityUnknownRes.scope).toEqual({ kind: 'none' });
  });
});
