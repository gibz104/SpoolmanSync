import { describe, it, expect } from 'vitest';
import {
  evaluateRunoutRisk,
  spoolsMatchForBackup,
  formatRunoutMessage,
  DEFAULT_RUNOUT_CONFIG,
  type RunoutGuardConfig,
} from './runout-guard';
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
    expect(formatRunoutMessage(warnings).message).toContain('no matching backup loaded');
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
});
