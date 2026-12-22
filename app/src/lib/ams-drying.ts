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

/**
 * Human-readable labels for `ha-bambulab` `drying_blocked` reason codes
 * (matching upstream `AMS_DRYING_BLOCKED_REASONS` in PR #2524 / v3.0.2+).
 */
export const DRYING_BLOCKED_LABELS: Record<string, string> = {
  task_occupied: 'A print or other task is running',
  insufficient_power: 'Not enough power',
  ams_busy: 'AMS is busy',
  filament_at_ams_outlet: 'Filament is in the AMS outlet',
  initiating_drying: 'Drying is starting',
  not_supported_in_2d_mode: 'Not available in 2D mode',
  drying_in_progress: 'Already drying',
  upgrading: 'Firmware update in progress',
  insufficient_power_need_plugin_power: 'Not enough power: plug-in power needed',
  closing_drying: 'Drying is stopping',
  filament_at_ams_outlet_manual_unload: 'Filament is in the AMS outlet: unload it by hand',
  unknown: 'Drying is currently blocked by the printer',
};

/** Format a single `drying_blocked` reason code for display. */
export function formatDryingBlockedReason(code: string): string {
  const normalized = code.trim().toLowerCase();
  if (!normalized || normalized === 'none') return '';
  if (Object.hasOwn(DRYING_BLOCKED_LABELS, normalized)) return DRYING_BLOCKED_LABELS[normalized];
  const spaced = normalized.replace(/_/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Return human-readable active drying blockers (excluding empty/`none`/`drying_in_progress`). */
export function actionableDryingBlockers(reasons: string[] | undefined): string[] {
  if (!Array.isArray(reasons) || reasons.length === 0) return [];
  const out: string[] = [];
  for (const raw of reasons) {
    if (typeof raw !== 'string') continue;
    const normalized = raw.trim().toLowerCase();
    if (!normalized || normalized === 'none' || normalized === 'drying_in_progress') continue;
    const label = formatDryingBlockedReason(normalized);
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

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
const UNKNOWN_MATERIAL_PRESET: MaterialDryingPreset = { temp: 50, duration: 6, maxSafeTemp: 55 };

interface ResolvedDryingMaterial {
  label: string;
  preset: MaterialDryingPreset;
  recognized: boolean;
}

function resolveDryingMaterial(raw: string | null | undefined): ResolvedDryingMaterial | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;

  const upper = trimmed.toUpperCase();

  // Support filaments such as "Support for PLA" or "Bambu Support for PLA/PETG"
  if (/\bSUPPORT\b/.test(upper)) {
    if (/\bPLA\b/.test(upper)) {
      return { label: 'PLA', preset: MATERIAL_DRYING_PRESETS.PLA, recognized: true };
    }
    if (/\bPVA\b/.test(upper)) {
      return { label: 'PVA', preset: MATERIAL_DRYING_PRESETS.PVA, recognized: true };
    }
    if (/\bPETG\b/.test(upper)) {
      return { label: 'PETG', preset: MATERIAL_DRYING_PRESETS.PETG, recognized: true };
    }
  }

  const token = baseMaterialToken(trimmed);
  if (token) {
    const exact = MATERIAL_DRYING_PRESETS[token];
    if (exact) {
      return { label: token, preset: exact, recognized: true };
    }

    // Nylon / PA numbered variants (e.g. PA12-CF, PA11-CF, PA6-GF, PA12)
    if (/^PA\d*(?:HT)?-(?:CF|GF)$/.test(token)) {
      return { label: 'PA-CF', preset: MATERIAL_DRYING_PRESETS['PA-CF'], recognized: true };
    }
    if (/^PA\d+$/.test(token)) {
      return { label: 'PA', preset: MATERIAL_DRYING_PRESETS.PA, recognized: true };
    }

    // TPU shore-hardness without hyphen (e.g. TPU95A)
    if (/^TPU\d+[A-Z]?$/.test(token)) {
      return { label: 'TPU', preset: MATERIAL_DRYING_PRESETS.TPU, recognized: true };
    }

    // Hyphenated material prefixes (e.g. PLA-Silk, PLA-Matte, PLA-Wood, TPU-95A, PETG-Pro, ABS-Plus)
    if (token.includes('-')) {
      const prefix = token.split('-')[0];
      const prefixPreset = MATERIAL_DRYING_PRESETS[prefix];
      if (prefixPreset) {
        return { label: prefix, preset: prefixPreset, recognized: true };
      }
    }
  }

  // Conservative PLA-safe fallback so an unrecognized spool never gets softened
  // alongside hotter filaments in a mixed AMS.
  return {
    label: trimmed,
    preset: UNKNOWN_MATERIAL_PRESET,
    recognized: false,
  };
}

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
  const resolved: ResolvedDryingMaterial[] = [];

  for (const raw of materials) {
    const entry = resolveDryingMaterial(raw);
    if (entry) {
      resolved.push(entry);
    }
  }

  if (resolved.length === 0) {
    return {
      temp: Math.min(hwMax, DEFAULT_PRESET.temp),
      duration: DEFAULT_PRESET.duration,
      maxHardwareTemp: hwMax,
      safeMaxTemp: Math.min(hwMax, DEFAULT_PRESET.maxSafeTemp),
    };
  }

  let lowest = resolved[0];
  let lowestSafeMax = resolved[0].preset.maxSafeTemp;
  let highestWantedTemp = resolved[0].preset.temp;
  let longestDuration = resolved[0].preset.duration;

  for (const item of resolved) {
    if (
      item.preset.temp < lowest.preset.temp ||
      (item.preset.temp === lowest.preset.temp && item.preset.maxSafeTemp < lowest.preset.maxSafeTemp)
    ) {
      lowest = item;
    }
    if (item.preset.maxSafeTemp < lowestSafeMax) {
      lowestSafeMax = item.preset.maxSafeTemp;
    }
    if (item.preset.temp > highestWantedTemp) {
      highestWantedTemp = item.preset.temp;
    }
    if (item.preset.duration > longestDuration) {
      longestDuration = item.preset.duration;
    }
  }

  const hardwareLimited = lowest.preset.temp > hwMax;
  const safeMaxTemp = Math.min(hwMax, Math.max(DRYING_MIN_TEMP, lowestSafeMax));
  const temp = Math.min(hwMax, safeMaxTemp, Math.max(DRYING_MIN_TEMP, lowest.preset.temp));
  const limitedByMaterial = highestWantedTemp > lowest.preset.temp
    ? (lowest.recognized ? lowest.label : `${lowest.label} (unrecognized material)`)
    : undefined;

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
  if (
    typeof input.temp !== 'number' ||
    !Number.isFinite(input.temp) ||
    input.temp < DRYING_MIN_TEMP ||
    input.temp > hwMax
  ) {
    return { ok: false, error: `Temperature must be between ${DRYING_MIN_TEMP}C and ${hwMax}C for this AMS` };
  }
  if (
    typeof input.duration !== 'number' ||
    !Number.isFinite(input.duration) ||
    input.duration < DRYING_MIN_HOURS ||
    input.duration > DRYING_MAX_HOURS
  ) {
    return { ok: false, error: `Duration must be between ${DRYING_MIN_HOURS} and ${DRYING_MAX_HOURS} hours` };
  }
  return {
    ok: true,
    payload: {
      device_id: input.deviceId.trim(),
      temp: Math.round(input.temp),
      duration: Math.round(input.duration),
      rotate_tray: input.rotateTray === true,
    },
  };
}
