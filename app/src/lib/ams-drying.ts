/**
 * Safe Bambu Lab AMS drying presets and request validation for
 * `bambu_lab.start_filament_drying` and `bambu_lab.stop_filament_drying`.
 *
 * Kept browser-safe (no DB/Node imports) so both the drying dialog and API
 * route share the exact same material safety rules.
 */
import { baseMaterialToken } from '@/lib/tray-mismatch';

export const DRYING_MIN_TEMP = 45;
export const DRYING_MIN_HOURS = 1;
export const DRYING_MAX_HOURS = 24;

export interface DryingRecommendation {
  temp: number;
  duration: number;
  maxHardwareTemp: number;
  safeMaxTemp: number;
  /** Set when mixed spools in the same AMS forced a lower temperature (e.g. PLA with PETG). */
  limitedByMaterial?: string;
  /** True when the material wants a higher temp than this AMS model supports (e.g. PA on AMS 2 Pro 65C). */
  hardwareLimited?: boolean;
}

interface MaterialDryingPreset {
  temp: number;
  duration: number;
  maxSafeTemp: number;
}

const MATERIAL_DRYING_PRESETS: Record<string, MaterialDryingPreset> = {
  PLA: { temp: 50, duration: 8, maxSafeTemp: 55 },
  'PLA-CF': { temp: 50, duration: 8, maxSafeTemp: 55 },
  'PLA-AERO': { temp: 50, duration: 8, maxSafeTemp: 55 },
  PVA: { temp: 50, duration: 8, maxSafeTemp: 55 },
  BVOH: { temp: 50, duration: 8, maxSafeTemp: 55 },
  TPU: { temp: 55, duration: 8, maxSafeTemp: 60 },
  'TPU-AMS': { temp: 55, duration: 8, maxSafeTemp: 60 },
  TPE: { temp: 55, duration: 8, maxSafeTemp: 60 },
  PETG: { temp: 65, duration: 8, maxSafeTemp: 65 },
  'PETG-HF': { temp: 65, duration: 8, maxSafeTemp: 65 },
  'PETG-CF': { temp: 65, duration: 8, maxSafeTemp: 65 },
  ABS: { temp: 80, duration: 8, maxSafeTemp: 80 },
  'ABS-GF': { temp: 80, duration: 8, maxSafeTemp: 80 },
  ASA: { temp: 80, duration: 8, maxSafeTemp: 80 },
  'ASA-CF': { temp: 80, duration: 8, maxSafeTemp: 80 },
  HIPS: { temp: 70, duration: 8, maxSafeTemp: 75 },
  PC: { temp: 80, duration: 12, maxSafeTemp: 85 },
  PA: { temp: 80, duration: 12, maxSafeTemp: 85 },
  NYLON: { temp: 80, duration: 12, maxSafeTemp: 85 },
  'PA-CF': { temp: 80, duration: 12, maxSafeTemp: 85 },
  'PA6-CF': { temp: 80, duration: 12, maxSafeTemp: 85 },
  'PAHT-CF': { temp: 80, duration: 12, maxSafeTemp: 85 },
  'PET-CF': { temp: 80, duration: 12, maxSafeTemp: 85 },
  'PPS-CF': { temp: 85, duration: 12, maxSafeTemp: 85 },
};

const DEFAULT_PRESET: MaterialDryingPreset = { temp: 55, duration: 8, maxSafeTemp: 65 };

/**
 * Pick a safe starting temperature and duration for an AMS holding one or more
 * spools. Always respects the lowest-temperature filament loaded so a mixed
 * AMS (for example PLA + PETG) never softens lower-temp spools.
 */
export function recommendDryingSettings(
  materials: Array<string | null | undefined>,
  maxHardwareTemp: number = 65
): DryingRecommendation {
  const hwMax = maxHardwareTemp >= 85 ? 85 : 65;
  const recognized: Array<{ label: string; preset: MaterialDryingPreset }> = [];

  for (const raw of materials) {
    const token = baseMaterialToken(raw);
    if (!token) continue;
    const preset = MATERIAL_DRYING_PRESETS[token];
    if (preset) {
      recognized.push({ label: token, preset });
    }
  }

  if (recognized.length === 0) {
    return {
      temp: Math.min(hwMax, DEFAULT_PRESET.temp),
      duration: DEFAULT_PRESET.duration,
      maxHardwareTemp: hwMax,
      safeMaxTemp: Math.min(hwMax, DEFAULT_PRESET.maxSafeTemp),
    };
  }

  let lowest = recognized[0];
  let highestWantedTemp = recognized[0].preset.temp;
  let longestDuration = recognized[0].preset.duration;

  for (const item of recognized) {
    if (item.preset.temp < lowest.preset.temp) lowest = item;
    if (item.preset.temp > highestWantedTemp) highestWantedTemp = item.preset.temp;
    if (item.preset.duration > longestDuration) longestDuration = item.preset.duration;
  }

  const hardwareLimited = lowest.preset.temp > hwMax;
  const temp = Math.min(hwMax, Math.max(DRYING_MIN_TEMP, lowest.preset.temp));
  const safeMaxTemp = Math.min(hwMax, Math.max(DRYING_MIN_TEMP, lowest.preset.maxSafeTemp));
  const limitedByMaterial = highestWantedTemp > lowest.preset.temp ? lowest.label : undefined;

  return {
    temp,
    duration: Math.min(DRYING_MAX_HOURS, Math.max(DRYING_MIN_HOURS, longestDuration)),
    maxHardwareTemp: hwMax,
    safeMaxTemp,
    ...(limitedByMaterial ? { limitedByMaterial } : {}),
    ...(hardwareLimited ? { hardwareLimited: true } : {}),
  };
}

export interface StartDryingPayload {
  device_id: string;
  temp: number;
  duration: number;
  rotate_tray: boolean;
}

/** Validate drying parameters against hardware limits before calling Home Assistant. */
export function validateStartDrying(input: {
  deviceId: unknown;
  temp: unknown;
  duration: unknown;
  rotateTray: unknown;
  maxHardwareTemp: number;
}): { ok: true; payload: StartDryingPayload } | { ok: false; error: string } {
  if (typeof input.deviceId !== 'string' || !input.deviceId.trim()) {
    return { ok: false, error: 'AMS device ID is required' };
  }
  const hwMax = input.maxHardwareTemp >= 85 ? 85 : 65;
  const temp = Number(input.temp);
  if (!Number.isFinite(temp) || temp < DRYING_MIN_TEMP || temp > hwMax) {
    return { ok: false, error: `Temperature must be between ${DRYING_MIN_TEMP}C and ${hwMax}C for this AMS` };
  }
  const duration = Number(input.duration);
  if (!Number.isFinite(duration) || duration < DRYING_MIN_HOURS || duration > DRYING_MAX_HOURS) {
    return { ok: false, error: `Duration must be between ${DRYING_MIN_HOURS} and ${DRYING_MAX_HOURS} hours` };
  }
  return {
    ok: true,
    payload: {
      device_id: input.deviceId.trim(),
      temp: Math.round(temp),
      duration: Math.round(duration),
      rotate_tray: input.rotateTray === true,
    },
  };
}
