import { describe, it, expect } from 'vitest';
import { suggestSpoolsForTray, serialSaveRefusal } from './spool-suggestions';
import { detectTrayMismatch } from './tray-mismatch';
import type { HATray } from './api/homeassistant';
import type { Spool } from './api/spoolman';

/**
 * Suggestions for a Bambu spool whose serial no spool has yet (#104). A wrong
 * suggestion is worse than none: picking it can save the serial to the wrong
 * spool, which then gets auto-assigned whenever the real one is loaded.
 */

const SERIAL = 'A1B2C3D4E5F60718';
const TRAY_KEY = 'p1s_ams_1_tray_1';

function tray(overrides: Partial<HATray> = {}): HATray {
  return {
    entity_id: 'sensor.p1s_ams_1_tray_1',
    unique_id: TRAY_KEY,
    tray_number: 1,
    tray_uuid: SERIAL,
    name: 'Bambu PLA Basic',
    material: 'PLA',
    color: '#042F56FF',
    ...overrides,
  } as HATray;
}

function spool(id: number, {
  material = 'PLA',
  color = '042f56' as string | null,
  vendor = 'Bambu Lab' as string | null,
  tag = undefined as string | undefined,
  activeTray = undefined as string | undefined,
  archived = false,
} = {}): Spool {
  const extra: Record<string, string> = {};
  if (tag !== undefined) extra.tag = tag;
  if (activeTray !== undefined) extra.active_tray = activeTray;
  return {
    id,
    archived,
    remaining_weight: 1000,
    filament: { id, name: `F${id}`, material, color_hex: color, vendor: vendor === null ? null : { id: 1, name: vendor } },
    extra,
  } as unknown as Spool;
}

const ids = (spools: Spool[]) => spools.map(s => s.id);

describe('suggestSpoolsForTray', () => {
  it('suggests an untagged Bambu spool of the same material and color', () => {
    expect(ids(suggestSpoolsForTray(tray(), TRAY_KEY, 'bambu_lab', [spool(1)]))).toEqual([1]);
  });

  it('takes a spool with no vendor, but not one of another vendor', () => {
    const spools = [spool(1, { vendor: null }), spool(2, { vendor: 'BambuLab' }), spool(3, { vendor: 'Polymaker' })];
    expect(ids(suggestSpoolsForTray(tray(), TRAY_KEY, 'bambu_lab', spools))).toEqual([1, 2]);
  });

  it('leaves out a spool of another material or color, or with no color', () => {
    const spools = [spool(1, { material: 'PETG' }), spool(2, { color: 'ff0000' }), spool(3, { color: null }), spool(4, { material: 'PLA-CF' })];
    expect(suggestSpoolsForTray(tray(), TRAY_KEY, 'bambu_lab', spools)).toEqual([]);
  });

  it('leaves out a spool with a serial, an archived one, and one in another tray', () => {
    const spools = [
      spool(1, { tag: JSON.stringify('FFFF0000EEEE1111') }),
      spool(2, { archived: true }),
      spool(3, { activeTray: JSON.stringify('p1s_ams_1_tray_2') }),
      spool(4, { activeTray: JSON.stringify(TRAY_KEY) }),
      spool(5, { activeTray: '""', tag: '""' }),
    ];
    expect(ids(suggestSpoolsForTray(tray(), TRAY_KEY, 'bambu_lab', spools))).toEqual([4, 5]);
  });

  it('takes the filament the tray names (#102) and a variant joined with "+" (#108)', () => {
    const pahtCf = tray({ name: 'Bambu PAHT-CF', material: 'PA-CF', color: '#000000FF' });
    expect(ids(suggestSpoolsForTray(pahtCf, TRAY_KEY, 'bambu_lab', [spool(1, { material: 'PAHT-CF', color: '000000' })]))).toEqual([1]);
    const plaWood = tray({ name: 'Bambu PLA Wood', material: 'PLA', color: '#3F231CFF' });
    expect(ids(suggestSpoolsForTray(plaWood, TRAY_KEY, 'bambu_lab', [spool(1, { material: 'PLA+WOOD', color: '3f231c' })]))).toEqual([1]);
  });

  it('suggests nothing once a spool has the serial, however it was written', () => {
    for (const tag of [JSON.stringify(SERIAL), SERIAL.toLowerCase(), ` ${SERIAL} `]) {
      expect(suggestSpoolsForTray(tray(), TRAY_KEY, 'bambu_lab', [spool(1), spool(2, { tag, vendor: 'Polymaker' })])).toEqual([]);
    }
  });

  it('suggests nothing without a real Bambu serial', () => {
    for (const tray_uuid of ['0000000000000000', 'unknown', '', undefined]) {
      expect(suggestSpoolsForTray(tray({ tray_uuid }), TRAY_KEY, 'bambu_lab', [spool(1)])).toEqual([]);
    }
    expect(suggestSpoolsForTray(tray(), TRAY_KEY, 'creality', [spool(1)])).toEqual([]);
    expect(suggestSpoolsForTray(tray(), TRAY_KEY, 'virtual', [spool(1)])).toEqual([]);
  });

  it('suggests nothing for an empty tray, or one that reports no color or material', () => {
    expect(suggestSpoolsForTray(tray({ name: 'Empty' }), TRAY_KEY, 'bambu_lab', [spool(1)])).toEqual([]);
    expect(suggestSpoolsForTray(tray({ color: undefined }), TRAY_KEY, 'bambu_lab', [spool(1)])).toEqual([]);
    expect(suggestSpoolsForTray(tray({ material: undefined, name: 'PLA' }), TRAY_KEY, 'bambu_lab', [spool(1)])).toEqual([]);
  });

  it('never suggests a spool the "possible wrong spool" check would flag', () => {
    const trays = [
      tray(),
      tray({ name: 'Bambu PAHT-CF', material: 'PA-CF', color: '#000000FF' }),
      tray({ name: 'Bambu PLA Wood', material: 'PLA', color: '#3F231CFF' }),
    ];
    const spools = ['PLA', 'PLA Matte', 'PLA+WOOD', 'PA-CF', 'PAHT-CF', 'PETG', 'PLA-CF'].flatMap((material, i) =>
      ['042f56', '000000', '3f231c', 'ff0000'].map((color, j) => spool(i * 10 + j, { material, color })));
    for (const t of trays) {
      const suggested = suggestSpoolsForTray(t, TRAY_KEY, 'bambu_lab', spools);
      expect(suggested.length).toBeGreaterThan(0);
      for (const s of suggested) expect(detectTrayMismatch(t, s, { brand: 'bambu_lab' })).toBeNull();
    }
  });
});

describe('serialSaveRefusal', () => {
  const spools = [spool(1), spool(2, { vendor: 'Polymaker' })];

  it('lets a suggested spool take the serial', () => {
    expect(serialSaveRefusal(true, tray(), TRAY_KEY, 'bambu_lab', spools, 1)).toBeNull();
  });

  it('refuses while the setting is off', () => {
    expect(serialSaveRefusal(false, tray(), TRAY_KEY, 'bambu_lab', spools, 1)).toMatch(/turned off/);
  });

  it('refuses a spool that was not suggested', () => {
    expect(serialSaveRefusal(true, tray(), TRAY_KEY, 'bambu_lab', spools, 2)).toMatch(/does not match/);
    expect(serialSaveRefusal(true, tray(), TRAY_KEY, 'bambu_lab', spools, 99)).toMatch(/does not match/);
  });

  it('refuses rather than move a serial another spool has', () => {
    const held = [...spools, spool(3, { tag: JSON.stringify(SERIAL), material: 'PETG' })];
    expect(serialSaveRefusal(true, tray(), TRAY_KEY, 'bambu_lab', held, 1)).toMatch(/already has/);
  });

  it('refuses without a Bambu serial, or a tray Home Assistant does not know', () => {
    expect(serialSaveRefusal(true, tray({ tray_uuid: '0000000000000000' }), TRAY_KEY, 'bambu_lab', spools, 1)).toMatch(/no Bambu/);
    expect(serialSaveRefusal(true, tray(), TRAY_KEY, 'creality', spools, 1)).toMatch(/no Bambu/);
    expect(serialSaveRefusal(true, undefined, TRAY_KEY, undefined, spools, 1)).toMatch(/not found/);
  });
});
