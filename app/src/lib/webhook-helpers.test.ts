import { describe, it, expect } from 'vitest';
import { classifyTrayState, filamentWeight, isValidTrayUuid, isActivePrintState, isPhantomSerialReport, isLiveTrayEmpty, MATERIAL_DENSITY } from './webhook-helpers';

describe('classifyTrayState (issue #65 — never clear on transient states)', () => {
  it('treats unavailable/unknown/missing as transient (must NOT clear assignment)', () => {
    expect(classifyTrayState(undefined)).toBe('transient');
    expect(classifyTrayState(null)).toBe('transient');
    expect(classifyTrayState('unavailable')).toBe('transient');
    expect(classifyTrayState('unknown')).toBe('transient');
    expect(classifyTrayState('Unavailable')).toBe('transient'); // case-insensitive
    expect(classifyTrayState('UNKNOWN')).toBe('transient');
  });

  it('treats "?" as a spool the printer has not identified, never as empty', () => {
    // ha-bambulab: a spool with no material set, while its tag is read or for good.
    expect(classifyTrayState('?')).toBe('unidentified');
  });

  it('treats literal Empty and blank name as empty', () => {
    expect(classifyTrayState('Empty')).toBe('empty');
    expect(classifyTrayState('empty')).toBe('empty');
    expect(classifyTrayState('')).toBe('empty'); // Creality empty slot
    expect(classifyTrayState('', '')).toBe('empty');
  });

  it('treats a blank name with a real material as present, and transient/unidentified material accordingly', () => {
    expect(classifyTrayState('', 'PLA')).toBe('present');
    expect(classifyTrayState('Empty', 'PLA')).toBe('empty');
    expect(classifyTrayState('', 'unknown')).toBe('transient');
    expect(classifyTrayState('', 'unavailable')).toBe('transient');
    expect(classifyTrayState('', '?')).toBe('unidentified');
  });

  it('treats a real filament name as present', () => {
    expect(classifyTrayState('PLA')).toBe('present');
    expect(classifyTrayState('Matte Dark Blue')).toBe('present');
    expect(classifyTrayState('PETG-CF')).toBe('present');
  });
});

describe('filamentWeight (Creality cm → g conversion)', () => {
  it('uses the density and diameter Spoolman has for the filament', () => {
    // volume = π * 0.0875^2 * 100 = 2.40528 cm³; * 1.24 = 2.9825 g
    expect(filamentWeight(100, { density: 1.24, diameter: 1.75 })).toBeCloseTo(2.9825, 3);
    expect(filamentWeight(100, { density: 1.24, diameter: 2.85 })).toBeCloseTo(Math.PI * 0.1425 ** 2 * 100 * 1.24, 3);
  });

  it('falls back to the material table, then PLA, and to 1.75mm', () => {
    const vol100 = Math.PI * (1.75 / 20) ** 2 * 100;
    expect(filamentWeight(100, { material: 'abs' })).toBeCloseTo(vol100 * MATERIAL_DENSITY.ABS, 3);
    expect(filamentWeight(100, { material: 'WoodFill' })).toBeCloseTo(2.9825, 3);
    expect(filamentWeight(100)).toBeCloseTo(2.9825, 3);
  });

  it('normalizes finish-first, composite, numbered PA/TPU, and hyphen-prefixed materials for density fallback', () => {
    const vol100 = Math.PI * (1.75 / 20) ** 2 * 100;
    expect(filamentWeight(100, { material: 'Matte ABS' })).toBeCloseTo(vol100 * MATERIAL_DENSITY.ABS, 4);
    expect(filamentWeight(100, { material: 'Matte-ABS' })).toBeCloseTo(vol100 * MATERIAL_DENSITY.ABS, 4);
    expect(filamentWeight(100, { material: 'ABS+' })).toBeCloseTo(vol100 * MATERIAL_DENSITY.ABS, 4);
    expect(filamentWeight(100, { material: 'ABS-Plus' })).toBeCloseTo(vol100 * MATERIAL_DENSITY.ABS, 4);
    expect(filamentWeight(100, { material: 'PETG Matte' })).toBeCloseTo(vol100 * MATERIAL_DENSITY.PETG, 4);
    expect(filamentWeight(100, { material: 'Silk-PETG' })).toBeCloseTo(vol100 * MATERIAL_DENSITY.PETG, 4);
    expect(filamentWeight(100, { material: 'PA6-CF' })).toBeCloseTo(vol100 * MATERIAL_DENSITY['PA-CF'], 4);
    expect(filamentWeight(100, { material: 'PAHT-CF' })).toBeCloseTo(vol100 * MATERIAL_DENSITY['PA-CF'], 4);
    expect(filamentWeight(100, { material: 'PA12-GF' })).toBeCloseTo(vol100 * MATERIAL_DENSITY['PA-GF'], 4);
    expect(filamentWeight(100, { material: 'PA12' })).toBeCloseTo(vol100 * MATERIAL_DENSITY.PA, 4);
    expect(filamentWeight(100, { material: 'TPU95A' })).toBeCloseTo(vol100 * MATERIAL_DENSITY.TPU, 4);
    expect(filamentWeight(100, { material: 'TPU-95A' })).toBeCloseTo(vol100 * MATERIAL_DENSITY.TPU, 4);
    // Explicit Spoolman density still wins over material table
    expect(filamentWeight(100, { material: 'Matte-ABS', density: 1.5 })).toBeCloseTo(vol100 * 1.5, 4);
  });

  it('scales linearly with length and is zero at zero', () => {
    expect(filamentWeight(0)).toBe(0);
    expect(filamentWeight(200)).toBeCloseTo(2 * filamentWeight(100), 6);
  });
});

describe('isValidTrayUuid', () => {
  it('rejects empty / unknown / all-zero ids (non-Bambu spools)', () => {
    expect(isValidTrayUuid(undefined)).toBe(false);
    expect(isValidTrayUuid(null)).toBe(false);
    expect(isValidTrayUuid('')).toBe(false);
    expect(isValidTrayUuid('unknown')).toBe(false);
    expect(isValidTrayUuid('0000000000000000')).toBe(false);
  });

  it('accepts a real serial', () => {
    expect(isValidTrayUuid('A1B2C3D4')).toBe(true);
    expect(isValidTrayUuid('0000A0000')).toBe(true); // not all zeros
  });
});

describe('isActivePrintState', () => {
  it('treats terminal/unknown states as inactive', () => {
    for (const state of [
      undefined,
      null,
      '',
      'idle',
      'finish',
      'finished',
      'completed',
      'complete',
      'failed',
      'stopped',
      'cancelled',
      'canceled',
      'offline',
      'off',
      'none',
      'unknown',
      'unavailable',
    ]) {
      expect(isActivePrintState(state)).toBe(false);
    }
  });

  it('treats Bambu and Creality post-print states as inactive regardless of case/whitespace', () => {
    for (const state of ['finish', 'FINISH', ' failed ', 'stopped', 'cancelled', 'canceled']) {
      expect(isActivePrintState(state)).toBe(false);
    }
  });

  it('treats printing/pausing style states as active', () => {
    for (const state of ['printing', 'running', 'paused', 'pause', 'prepare', 'slicing', 'auto_bed_leveling']) {
      expect(isActivePrintState(state)).toBe(true);
    }
  });
});

describe('isPhantomSerialReport', () => {
  const UUID = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';

  it('rejects a serial on a slot that reports empty', () => {
    expect(isPhantomSerialReport(UUID, { attributes: { empty: true, tray_uuid: UUID } })).toBe(true);
  });

  it('rejects a serial the slot no longer reports', () => {
    expect(isPhantomSerialReport(UUID, { attributes: { empty: false, tray_uuid: '0000000000000000' } })).toBe(true);
  });

  it('accepts a serial the slot still reports, compared as serials are matched', () => {
    expect(isPhantomSerialReport(UUID, { attributes: { empty: false, tray_uuid: UUID.toLowerCase() } })).toBe(false);
    expect(isPhantomSerialReport(` ${UUID} `, { attributes: { empty: false, tray_uuid: JSON.stringify(UUID) } })).toBe(false);
  });

  it('fails open without live state', () => {
    expect(isPhantomSerialReport(UUID, null)).toBe(false);
    expect(isPhantomSerialReport(UUID, {})).toBe(false);
    expect(isPhantomSerialReport(UUID, { attributes: { tray_uuid: '' } })).toBe(false);
  });
});

describe('isLiveTrayEmpty (#123)', () => {
  const crealityEmpty = {
    state: 'unknown',
    attributes: { state: 0, vendor: '', type: '', name: '', rfid: '', color_hex: '', spool_key: null, box_id: 1, slot_id: 0 },
  };

  it('accepts live empty Creality CFS slot (state unknown + attributes.state 0) and rejects offline/loaded', () => {
    expect(isLiveTrayEmpty(crealityEmpty, 'ha_creality_ws')).toBe(true);
    // Offline/zeroed printer returns empty attributes
    expect(isLiveTrayEmpty({ state: 'unknown', attributes: {} }, 'ha_creality_ws')).toBe(false);
    // Unavailable is never empty
    expect(isLiveTrayEmpty({ state: 'unavailable', attributes: { state: 0, name: '', type: '', vendor: '' } }, 'ha_creality_ws')).toBe(false);
    // Loaded spool
    expect(isLiveTrayEmpty({ state: 'Creality Hyper PLA', attributes: { state: 1, name: 'Hyper PLA', type: 'PLA', vendor: 'Creality' } }, 'ha_creality_ws')).toBe(false);
    // Generic loaded spool with blank name
    expect(isLiveTrayEmpty({ state: 'PLA', attributes: { state: 1, name: '', type: 'PLA', vendor: '' } }, 'ha_creality_ws')).toBe(false);
    // Legacy/custom Creality state without attributes.state: literal Empty still works, unknown and filament labels stay rejected
    expect(isLiveTrayEmpty({ state: 'Empty', attributes: { name: '', type: '', vendor: '' } }, 'ha_creality_ws')).toBe(true);
    expect(isLiveTrayEmpty({ state: 'unknown', attributes: { name: '', type: '', vendor: '' } }, 'ha_creality_ws')).toBe(false);
    expect(isLiveTrayEmpty({ state: 'Creality Hyper PLA', attributes: {} }, 'ha_creality_ws')).toBe(false);
  });

  it('keeps Bambu Lab strict: Empty is empty, unknown/unavailable/missing-name/empty:false are never empty', () => {
    expect(isLiveTrayEmpty({ state: 'Empty', attributes: { name: 'Empty' } }, 'bambu_lab')).toBe(true);
    expect(isLiveTrayEmpty({ state: 'unknown', attributes: { name: '' } }, 'bambu_lab')).toBe(false);
    expect(isLiveTrayEmpty({ state: 'unknown', attributes: { state: 0, name: '', type: '', vendor: '' } }, 'bambu_lab')).toBe(false);
    expect(isLiveTrayEmpty({ state: 'unavailable', attributes: { name: 'Empty' } }, 'bambu_lab')).toBe(false);
    expect(isLiveTrayEmpty({ state: 'PLA', attributes: { name: 'Bambu PLA Basic' } }, 'bambu_lab')).toBe(false);
    // Missing name attribute, explicit empty: false, or blank name with populated material must stay occupied
    expect(isLiveTrayEmpty({ state: 'PLA', attributes: {} }, 'bambu_lab')).toBe(false);
    expect(isLiveTrayEmpty({ state: 'PLA', attributes: { name: null } }, 'bambu_lab')).toBe(false);
    expect(isLiveTrayEmpty({ state: 'PLA', attributes: { name: '', type: 'PLA', empty: false } }, 'bambu_lab')).toBe(false);
    expect(isLiveTrayEmpty({ state: 'PLA', attributes: { name: '', type: 'PLA' } }, 'bambu_lab')).toBe(false);
  });

  it('falls back to Creality-specific attribute keys when entity registry platform is temporarily unknown', () => {
    expect(isLiveTrayEmpty(crealityEmpty, undefined)).toBe(true);
    // Loaded generic Creality filament (blank name, state 1, type PLA) must stay occupied even without platform
    expect(isLiveTrayEmpty({
      state: 'PLA',
      attributes: { state: 1, name: '', type: 'PLA', vendor: '', box_id: 1, slot_id: 0 },
    }, undefined)).toBe(false);
    expect(isLiveTrayEmpty({ state: 'unknown', attributes: { name: '' } }, undefined)).toBe(false);
    expect(isLiveTrayEmpty({ state: 'unknown', attributes: {} }, undefined)).toBe(false);
  });
});
