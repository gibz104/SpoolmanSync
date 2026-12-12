import { describe, it, expect } from 'vitest';
import { detectTrayMismatch, baseMaterialToken, namedMaterialToken, normalizeHexColor } from './tray-mismatch';
import type { HATray } from './api/homeassistant';
import type { Spool } from './api/spoolman';

/**
 * The "possible wrong spool" dashboard banner. False positives matter: a warning
 * users learn to ignore stops working as a warning, and two of the comparisons
 * here previously flagged correctly-assigned spools — a '#'-prefixed Spoolman
 * colour (compared against a stripped RFID colour) and common material variants
 * like "PLA+" / "PLA_Basic" against ha-bambulab's "PLA".
 */

const REAL_UUID = 'A1B2C3D4E5F60718';

function tray(overrides: Partial<HATray> = {}): HATray {
  return {
    entity_id: 'sensor.x1c_ams_1_tray_1',
    unique_id: 'x1c_ams_1_tray_1',
    tray_number: 1,
    tray_uuid: REAL_UUID,
    name: 'Bambu PLA Basic',
    material: 'PLA',
    color: '#042f56ff',
    ...overrides,
  } as HATray;
}

function spool(material: string, colorHex: string | null): Spool {
  return {
    id: 1,
    filament: { id: 1, name: 'F', material, color_hex: colorHex },
    extra: {},
  } as unknown as Spool;
}

describe('normalizeHexColor', () => {
  it('strips a leading # and an RFID alpha channel, and case-folds', () => {
    expect(normalizeHexColor('#042f56ff')).toBe('042f56');
    expect(normalizeHexColor('042F56')).toBe('042f56');
    expect(normalizeHexColor('#042F56')).toBe('042f56');
  });

  it('returns empty for missing values', () => {
    expect(normalizeHexColor(undefined)).toBe('');
    expect(normalizeHexColor(null)).toBe('');
    expect(normalizeHexColor('')).toBe('');
  });

  it('treats an unrecognisable value as unknown rather than truncating it', () => {
    // Truncating invents a colour that can never match, so the mismatch banner
    // could never be cleared. Creality's 7-char form is decoded upstream (see
    // normalizeCrealityColorHex); if one ever reaches here it must not compare.
    expect(normalizeHexColor('#0ffffff')).toBe('');
    expect(normalizeHexColor('#fff')).toBe('');
    expect(normalizeHexColor('not-a-color')).toBe('');
    expect(normalizeHexColor('#042f56ffff')).toBe('');
  });
});

describe('baseMaterialToken', () => {
  it('reduces common Spoolman variants to the printer-reported base', () => {
    expect(baseMaterialToken('PLA Matte')).toBe('PLA');
    expect(baseMaterialToken('PLA Silk+')).toBe('PLA');
    expect(baseMaterialToken('PLA+')).toBe('PLA');
    expect(baseMaterialToken('PLA_Basic')).toBe('PLA');
    expect(baseMaterialToken('  pla  ')).toBe('PLA');
    // SpoolmanDB's name for Bambu PLA Wood (#108)
    expect(baseMaterialToken('PLA+WOOD')).toBe('PLA');
  });

  it('skips a leading finish word to reach the plastic', () => {
    expect(baseMaterialToken('Silk PLA')).toBe('PLA');
    expect(baseMaterialToken('Matte PETG')).toBe('PETG');
    expect(baseMaterialToken('Glow PLA+')).toBe('PLA');
    expect(baseMaterialToken('Silk Marble PLA')).toBe('PLA');
    expect(baseMaterialToken('Silk PLA-CF')).toBe('PLA-CF');
  });

  it('strips repeated leading hyphenated finish prefixes without breaking composites or bare suffixes', () => {
    expect(baseMaterialToken('Matte-ABS')).toBe('ABS');
    expect(baseMaterialToken('Silk-PETG')).toBe('PETG');
    expect(baseMaterialToken('Silk-PLA-CF')).toBe('PLA-CF');
    expect(baseMaterialToken('Silk-Marble-PLA')).toBe('PLA');
    expect(baseMaterialToken('Silk-Matte PLA')).toBe('PLA');
    expect(baseMaterialToken('Matte-ABS-GF')).toBe('ABS-GF');
    // Preserves bare reinforcement suffixes, trailing finish words, empty remainders, and lone finish words
    expect(baseMaterialToken('Silk-CF')).toBe('SILK-CF');
    expect(baseMaterialToken('Matte-GF')).toBe('MATTE-GF');
    expect(baseMaterialToken('Silk-Matte-CF')).toBe('SILK-MATTE-CF');
    expect(baseMaterialToken('Matte-')).toBe('MATTE-');
    expect(baseMaterialToken('Silk-Matte')).toBe('SILK-MATTE');
    expect(baseMaterialToken('PLA-Matte')).toBe('PLA-MATTE');
    expect(baseMaterialToken('PLA-CF')).toBe('PLA-CF');
  });

  it('keeps a lone finish word rather than returning nothing', () => {
    expect(baseMaterialToken('Silk')).toBe('SILK');
  });

  it('keeps compound materials distinct (deliberate)', () => {
    expect(baseMaterialToken('PLA-CF')).toBe('PLA-CF');
    expect(baseMaterialToken('PA-GF')).toBe('PA-GF');
  });

  it('returns empty for missing values', () => {
    expect(baseMaterialToken(undefined)).toBe('');
    expect(baseMaterialToken('')).toBe('');
  });
});

describe('detectTrayMismatch — no warning when things actually agree', () => {
  it('matching material and colour', () => {
    expect(detectTrayMismatch(tray(), spool('PLA', '042f56'))).toBeNull();
  });

  it('Spoolman colour stored WITH a leading # (regression)', () => {
    expect(detectTrayMismatch(tray(), spool('PLA', '#042f56'))).toBeNull();
  });

  it('material variants: PLA+ / PLA_Basic / PLA Matte vs PLA', () => {
    expect(detectTrayMismatch(tray(), spool('PLA+', '042f56'))).toBeNull();
    expect(detectTrayMismatch(tray(), spool('PLA_Basic', '042f56'))).toBeNull();
    expect(detectTrayMismatch(tray(), spool('PLA Matte', '042f56'))).toBeNull();
  });

  it('a side with no value is unknown, not a disagreement', () => {
    expect(detectTrayMismatch(tray({ material: undefined }), spool('PLA', '042f56'))).toBeNull();
    expect(detectTrayMismatch(tray(), spool('', '042f56'))).toBeNull();
    expect(detectTrayMismatch(tray({ color: undefined }), spool('PLA', '042f56'))).toBeNull();
    expect(detectTrayMismatch(tray(), spool('PLA', null))).toBeNull();
  });
});

describe('detectTrayMismatch — a tag reporting a broader type than the filament it names (#102)', () => {
  // Bambu's PAHT-CF tag reports the type PA-CF; ha-bambulab names it from the tag's filament id.
  const pahtCf = tray({ name: 'Bambu PAHT-CF', material: 'PA-CF', color: '#000000ff' });

  it('takes the material from the second word of the name', () => {
    expect(namedMaterialToken('Bambu PAHT-CF')).toBe('PAHT-CF');
    expect(namedMaterialToken('Bambu PETG HF')).toBe('PETG');
    expect(namedMaterialToken('Bambu Support For PLA')).toBe('SUPPORT');
    expect(namedMaterialToken('PLA')).toBe('');
    expect(namedMaterialToken(undefined)).toBe('');
  });

  it('accepts a spool of the named filament, or of the reported type', () => {
    expect(detectTrayMismatch(pahtCf, spool('PAHT-CF', '000000'))).toBeNull();
    expect(detectTrayMismatch(pahtCf, spool('PA-CF', '000000'))).toBeNull();
  });

  it('still flags a spool of neither', () => {
    expect(detectTrayMismatch(pahtCf, spool('PA6-CF', '000000'))?.type).toBe('material');
    expect(detectTrayMismatch(pahtCf, spool('PETG', '000000'))?.type).toBe('material');
  });

  it('does not read a support filament as the material it supports', () => {
    const support = tray({ name: 'Bambu Support For PLA', material: 'PLA-S' });
    expect(detectTrayMismatch(support, spool('PLA', '042f56'))?.type).toBe('material');
  });
});

describe('detectTrayMismatch — a variant joined with "+" (#108)', () => {
  // SpoolmanDB names Bambu PLA Wood "PLA+WOOD"; its tag reports the type PLA.
  const plaWood = tray({ name: 'Bambu PLA Wood', material: 'PLA', color: '#3F231CFF' });

  it('accepts the spool as PLA', () => {
    expect(detectTrayMismatch(plaWood, spool('PLA+WOOD', '3f231c'))).toBeNull();
  });

  it('still compares the color', () => {
    // SpoolmanDB's Rosewood is #4c241c, the tag's #3f231c
    expect(detectTrayMismatch(plaWood, spool('PLA+WOOD', '4c241c'))?.type).toBe('color');
  });

  it('is still not another material', () => {
    const petg = tray({ name: 'Bambu PETG Basic', material: 'PETG' });
    expect(detectTrayMismatch(petg, spool('PLA+WOOD', '042f56'))?.type).toBe('material');
  });
});

describe('detectTrayMismatch — skipped entirely without usable RFID data', () => {
  it('all-zero tray_uuid (third-party spool)', () => {
    expect(detectTrayMismatch(
      tray({ tray_uuid: '0000000000000000' }), spool('PETG', 'ff0000'))).toBeNull();
  });

  it("literal 'unknown' tray_uuid", () => {
    expect(detectTrayMismatch(
      tray({ tray_uuid: 'unknown' }), spool('PETG', 'ff0000'))).toBeNull();
  });

  it('missing tray_uuid', () => {
    expect(detectTrayMismatch(
      tray({ tray_uuid: undefined }), spool('PETG', 'ff0000'))).toBeNull();
  });

  it('empty tray', () => {
    expect(detectTrayMismatch(tray({ name: 'Empty' }), spool('PETG', 'ff0000'))).toBeNull();
    expect(detectTrayMismatch(tray({ name: '' }), spool('PETG', 'ff0000'))).toBeNull();
  });
});

describe('detectTrayMismatch — still catches genuine mismatches', () => {
  it('different material', () => {
    const m = detectTrayMismatch(tray(), spool('PETG', '042f56'));
    expect(m?.type).toBe('material');
  });

  it('PLA-CF is not PLA', () => {
    expect(detectTrayMismatch(tray(), spool('PLA-CF', '042f56'))?.type).toBe('material');
  });

  it('different colour', () => {
    const m = detectTrayMismatch(tray(), spool('PLA', 'ff0000'));
    expect(m?.type).toBe('color');
    expect(m?.printerReports.color).toBe('#042f56');
    expect(m?.spoolmanHas.color).toBe('#ff0000');
  });

  it('both', () => {
    expect(detectTrayMismatch(tray(), spool('ABS', 'ff0000'))?.type).toBe('both');
  });
});

/**
 * Creality exposes no per-spool serial, so gating on one would disable the check
 * entirely for those printers (issue #79). The trust question is answered by
 * brand instead: Bambu requires a serial, Creality always compares.
 */
describe('detectTrayMismatch — brand decides whether a serial is required', () => {
  const noSerial = { tray_uuid: undefined, name: 'Hyper PLA', material: 'PLA', color: 'ffffff' };

  it('Creality compares without a serial', () => {
    const m = detectTrayMismatch(tray(noSerial), spool('PETG', 'ffffff'), { brand: 'creality' });
    expect(m?.type).toBe('material');
  });

  it('Bambu still skips a tray with no serial', () => {
    // Its material/color came from Bambu Studio, not a tag.
    expect(detectTrayMismatch(tray(noSerial), spool('PETG', 'ffffff'), { brand: 'bambu_lab' })).toBeNull();
    expect(detectTrayMismatch(
      tray({ ...noSerial, tray_uuid: '0000000000000000' }), spool('PETG', 'ffffff'), { brand: 'bambu_lab' },
    )).toBeNull();
  });

  it('defaults to the Bambu rule when no brand is given', () => {
    expect(detectTrayMismatch(tray(noSerial), spool('PETG', 'ffffff'))).toBeNull();
  });

  it('Creality still skips empty slots', () => {
    expect(detectTrayMismatch(
      tray({ ...noSerial, name: 'Empty' }), spool('PETG', 'ffffff'), { brand: 'creality' },
    )).toBeNull();
  });

  it('a Creality slot that agrees does not warn', () => {
    expect(detectTrayMismatch(tray(noSerial), spool('PLA', 'ffffff'), { brand: 'creality' })).toBeNull();
  });
});

/**
 * Opt-out for tags whose color doesn't describe the physical spool. No Spoolman
 * value can ever match one, so without this the warning is unclearable (#79).
 */
describe('detectTrayMismatch — ignoreColor', () => {
  it('drops a color-only mismatch to no warning at all', () => {
    expect(detectTrayMismatch(tray(), spool('PLA', 'ff0000'))?.type).toBe('color');
    expect(detectTrayMismatch(tray(), spool('PLA', 'ff0000'), { ignoreColor: true })).toBeNull();
  });

  it('keeps warning on material, and downgrades "both" to "material"', () => {
    expect(detectTrayMismatch(tray(), spool('ABS', 'ff0000'))?.type).toBe('both');
    expect(detectTrayMismatch(tray(), spool('ABS', 'ff0000'), { ignoreColor: true })?.type).toBe('material');
  });

  it('applies to Creality too', () => {
    const crealityTray = tray({ tray_uuid: undefined, material: 'PETG', color: 'ffffff' });
    expect(detectTrayMismatch(crealityTray, spool('PETG', '00ff00'), { brand: 'creality' })?.type).toBe('color');
    expect(detectTrayMismatch(crealityTray, spool('PETG', '00ff00'), { brand: 'creality', ignoreColor: true })).toBeNull();
  });
});
