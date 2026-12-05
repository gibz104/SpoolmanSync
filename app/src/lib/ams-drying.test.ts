import { describe, it, expect } from 'vitest';
import { recommendDryingSettings, validateStartDrying } from './ams-drying';

describe('recommendDryingSettings', () => {
  it('caps a mixed PLA + PETG AMS at PLA temperature to avoid softening PLA', () => {
    const rec = recommendDryingSettings(['PETG', 'PLA Basic'], 65);
    expect(rec.temp).toBe(50);
    expect(rec.safeMaxTemp).toBe(55);
    expect(rec.limitedByMaterial).toBe('PLA');
    expect(rec.hardwareLimited).toBeUndefined();
  });

  it('caps high-temp materials at 65C on AMS 2 Pro and allows 80C on AMS HT', () => {
    const pro = recommendDryingSettings(['PA-CF'], 65);
    expect(pro.temp).toBe(65);
    expect(pro.duration).toBe(12);
    expect(pro.hardwareLimited).toBe(true);

    const ht = recommendDryingSettings(['PA-CF'], 85);
    expect(ht.temp).toBe(80);
    expect(ht.duration).toBe(12);
    expect(ht.hardwareLimited).toBeUndefined();
  });

  it('returns safe defaults for an empty or unknown-material AMS', () => {
    const rec = recommendDryingSettings([], 65);
    expect(rec.temp).toBe(55);
    expect(rec.duration).toBe(8);
  });
});

describe('validateStartDrying', () => {
  it('validates ranges and rejects temps above hardware max', () => {
    const ok = validateStartDrying({ deviceId: 'dev_ams1', temp: 55, duration: 8, rotateTray: true, maxHardwareTemp: 65 });
    expect(ok).toEqual({
      ok: true,
      payload: { device_id: 'dev_ams1', temp: 55, duration: 8, rotate_tray: true },
    });

    const tooHot = validateStartDrying({ deviceId: 'dev_ams1', temp: 80, duration: 8, rotateTray: false, maxHardwareTemp: 65 });
    expect(tooHot.ok).toBe(false);

    const badDur = validateStartDrying({ deviceId: 'dev_ams1', temp: 50, duration: 30, rotateTray: false, maxHardwareTemp: 65 });
    expect(badDur.ok).toBe(false);
  });
});
