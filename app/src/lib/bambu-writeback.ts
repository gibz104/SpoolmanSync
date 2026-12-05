/**
 * Bambu Lab AMS / External Spool write-back (`bambu_lab.set_filament`).
 *
 * Pushes material, color, nozzle temperatures, and Bambu preset index from
 * Spoolman back to a non-RFID Bambu tray so third-party filament users don't
 * have to enter spool details twice (once in Spoolman and again on the printer).
 *
 * Never overwrites trays holding an authentic Bambu RFID spool (the printer
 * locks those to the encrypted tag) and refuses to write while a print is active.
 */
import type { HAPrinter, HATray, HomeAssistantClient } from '@/lib/api/homeassistant';
import { parseExtraValue, type Spool } from '@/lib/api/spoolman';
import { baseMaterialToken, normalizeHexColor } from '@/lib/tray-mismatch';
import { isValidTrayUuid } from '@/lib/webhook-helpers';

export const BAMBU_WRITEBACK_KEY = 'bambu_filament_writeback';

export interface BambuFilamentPayload {
  entity_id: string;
  tray_info_idx: string;
  tray_type: string;
  tray_color: string;
  nozzle_temp_min: number;
  nozzle_temp_max: number;
}

export interface WritebackResult {
  attempted: boolean;
  ok: boolean;
  skippedReason?: string;
  error?: string;
  payload?: BambuFilamentPayload;
}

interface GenericPreset {
  tray_info_idx: string;
  tray_type: string;
  minTemp: number;
  maxTemp: number;
}

/**
 * Bambu Lab generic filament preset IDs (same codes used by Bambu Studio and
 * ha-bambulab's pybambu consts). Keyed by normalized base material token.
 */
const GENERIC_PRESETS: Record<string, GenericPreset> = {
  PLA: { tray_info_idx: 'GFL99', tray_type: 'PLA', minTemp: 190, maxTemp: 230 },
  'PLA-CF': { tray_info_idx: 'GFL98', tray_type: 'PLA-CF', minTemp: 210, maxTemp: 240 },
  'PLA-AERO': { tray_info_idx: 'GFL99', tray_type: 'PLA', minTemp: 210, maxTemp: 250 },
  PETG: { tray_info_idx: 'GFG99', tray_type: 'PETG', minTemp: 220, maxTemp: 260 },
  'PETG-CF': { tray_info_idx: 'GFG98', tray_type: 'PETG-CF', minTemp: 240, maxTemp: 270 },
  'PETG-HF': { tray_info_idx: 'GFG99', tray_type: 'PETG', minTemp: 230, maxTemp: 260 },
  ABS: { tray_info_idx: 'GFB99', tray_type: 'ABS', minTemp: 240, maxTemp: 280 },
  'ABS-GF': { tray_info_idx: 'GFB99', tray_type: 'ABS', minTemp: 240, maxTemp: 280 },
  ASA: { tray_info_idx: 'GFB98', tray_type: 'ASA', minTemp: 240, maxTemp: 280 },
  'ASA-CF': { tray_info_idx: 'GFB98', tray_type: 'ASA', minTemp: 250, maxTemp: 280 },
  TPU: { tray_info_idx: 'GFU99', tray_type: 'TPU', minTemp: 200, maxTemp: 240 },
  'TPU-AMS': { tray_info_idx: 'GFU99', tray_type: 'TPU', minTemp: 220, maxTemp: 240 },
  PA: { tray_info_idx: 'GFN99', tray_type: 'PA', minTemp: 260, maxTemp: 300 },
  NYLON: { tray_info_idx: 'GFN99', tray_type: 'PA', minTemp: 260, maxTemp: 300 },
  'PA-CF': { tray_info_idx: 'GFN98', tray_type: 'PA-CF', minTemp: 260, maxTemp: 300 },
  'PA6-CF': { tray_info_idx: 'GFN98', tray_type: 'PA-CF', minTemp: 260, maxTemp: 300 },
  'PAHT-CF': { tray_info_idx: 'GFN98', tray_type: 'PA-CF', minTemp: 260, maxTemp: 300 },
  PC: { tray_info_idx: 'GFC99', tray_type: 'PC', minTemp: 250, maxTemp: 290 },
  PVA: { tray_info_idx: 'GFS99', tray_type: 'PVA', minTemp: 210, maxTemp: 240 },
  HIPS: { tray_info_idx: 'GFS98', tray_type: 'HIPS', minTemp: 220, maxTemp: 250 },
  'PET-CF': { tray_info_idx: 'GFT97', tray_type: 'PET-CF', minTemp: 260, maxTemp: 300 },
  'PPS-CF': { tray_info_idx: 'GFT98', tray_type: 'PPS-CF', minTemp: 280, maxTemp: 300 },
};

const BUSY_PRINTER_STATES = new Set([
  'running',
  'printing',
  'prepare',
  'preparing',
  'pause',
  'paused',
  'slicing',
  'init',
]);
const OFFLINE_PRINTER_STATES = new Set(['unavailable', 'unknown', 'offline']);
const VALID_PROFILE_ID = /^[A-Za-z0-9_-]{2,32}$/;
const BAMBU_MIN_NOZZLE_TEMP = 160;
const BAMBU_MAX_NOZZLE_TEMP = 300;

export interface BambuProfileOverride {
  id: string;
  type?: string;
  minTemp?: number;
  maxTemp?: number;
}

export interface BambuWritebackOptions {
  ignoreSavedProfile?: boolean;
}

function clampBambuTemp(temp: number): number {
  return Math.min(BAMBU_MAX_NOZZLE_TEMP, Math.max(BAMBU_MIN_NOZZLE_TEMP, Math.round(temp)));
}

function lookupGenericPreset(material: string | null | undefined): GenericPreset | undefined {
  const token = baseMaterialToken(material);
  if (!token) return undefined;
  if (GENERIC_PRESETS[token]) return GENERIC_PRESETS[token];
  if (/^PA\d*(?:HT)?-(?:CF|GF)$/.test(token)) return GENERIC_PRESETS['PA-CF'];
  if (/^PA\d+$/.test(token)) return GENERIC_PRESETS.PA;
  if (/^TPU\d+[A-Z]?$/.test(token)) return GENERIC_PRESETS.TPU;
  if (token.includes('-')) {
    const prefix = token.split('-')[0];
    if (GENERIC_PRESETS[prefix]) return GENERIC_PRESETS[prefix];
  }
  return undefined;
}

/** Whether a tray is structurally eligible for Bambu filament write-back (UI button visibility). */
export function isTrayWritebackEligible(printer: Pick<HAPrinter, 'brand' | 'is_virtual'>, tray: Pick<HATray, 'entity_id' | 'tray_uuid'>): boolean {
  if (printer.brand !== 'bambu_lab' || printer.is_virtual) return false;
  if (!tray.entity_id || !tray.entity_id.startsWith('sensor.')) return false;
  if (isValidTrayUuid(tray.tray_uuid)) return false;
  return true;
}

/** Check whether write-back can be sent right now; returns a human-readable skip reason or null. */
export function writebackSkipReason(
  printer: Pick<HAPrinter, 'brand' | 'state' | 'is_virtual'>,
  tray: Pick<HATray, 'entity_id' | 'tray_uuid'>
): string | null {
  if (printer.brand !== 'bambu_lab' || printer.is_virtual) {
    return 'Only supported on Bambu Lab printers';
  }
  if (!tray.entity_id || !tray.entity_id.startsWith('sensor.')) {
    return 'Slot has no Home Assistant tray entity';
  }
  if (isValidTrayUuid(tray.tray_uuid)) {
    return 'Bambu RFID spools are managed by the printer';
  }
  const state = (printer.state || '').trim().toLowerCase();
  if (OFFLINE_PRINTER_STATES.has(state)) {
    return 'Printer is offline or unavailable. Try again when connected.';
  }
  if (BUSY_PRINTER_STATES.has(state)) {
    return 'Printer is busy. Try again when idle.';
  }
  return null;
}

/** Extract an 8-char RRGGBBAA hex color string for Bambu AMS from a Spoolman filament. */
export function resolveBambuTrayColor(spool: Spool): string {
  const direct = normalizeHexColor(spool.filament.color_hex);
  if (direct) return `${direct.toUpperCase()}FF`;

  if (spool.filament.multi_color_hexes) {
    const firstMulti = spool.filament.multi_color_hexes.split(',')[0];
    const parsed = normalizeHexColor(firstMulti);
    if (parsed) return `${parsed.toUpperCase()}FF`;
  }

  return 'FFFFFFFF';
}

/** Build the `bambu_lab.set_filament` service payload from a Spoolman spool and HA tray entity. */
export function buildBambuFilamentPayload(
  entityId: string,
  spool: Spool,
  profileOverride?: BambuProfileOverride,
  options?: BambuWritebackOptions
): BambuFilamentPayload {
  const materialToken = baseMaterialToken(spool.filament.material);
  const spoolPreset = lookupGenericPreset(spool.filament.material) ?? {
    tray_info_idx: 'GFL99',
    tray_type: materialToken || 'PLA',
    minTemp: 190,
    maxTemp: 240,
  };

  // Explicit profile selection (from Profile Picker) takes priority over Spoolman's saved
  // `bambu_profile_id` extra field (unless ignored/cleared), which overrides the generic preset.
  const explicitId = profileOverride?.id?.trim() ?? '';
  const customProfile = options?.ignoreSavedProfile
    ? ''
    : parseExtraValue(spool.filament.extra?.['bambu_profile_id']).trim();
  const trayInfoIdx = VALID_PROFILE_ID.test(explicitId)
    ? explicitId
    : VALID_PROFILE_ID.test(customProfile)
      ? customProfile
      : spoolPreset.tray_info_idx;

  const overrideType = profileOverride?.type?.trim() || '';
  const overridePreset = overrideType ? lookupGenericPreset(overrideType) : undefined;
  const trayType = (overrideType || spoolPreset.tray_type).slice(0, 32);

  // When a profile override provides a material type without temps, derive default temps
  // from that profile's material preset rather than the spool's original material.
  const tempPreset = overridePreset ?? spoolPreset;
  let rawMin = tempPreset.minTemp;
  let rawMax = tempPreset.maxTemp;

  const hasOverrideMin = typeof profileOverride?.minTemp === 'number' && Number.isFinite(profileOverride.minTemp);
  const hasOverrideMax = typeof profileOverride?.maxTemp === 'number' && Number.isFinite(profileOverride.maxTemp);

  if (hasOverrideMin && hasOverrideMax) {
    rawMin = profileOverride!.minTemp!;
    rawMax = profileOverride!.maxTemp!;
  } else if (hasOverrideMin) {
    rawMin = profileOverride!.minTemp!;
    rawMax = Math.max(rawMin, tempPreset.maxTemp);
  } else if (hasOverrideMax) {
    rawMax = profileOverride!.maxTemp!;
    rawMin = Math.min(tempPreset.minTemp, rawMax);
  } else {
    const switchedMaterial = Boolean(overridePreset && overridePreset.tray_type !== spoolPreset.tray_type);
    const configuredTemp = spool.filament.settings_extruder_temp;
    if (
      !switchedMaterial &&
      typeof configuredTemp === 'number' &&
      Number.isFinite(configuredTemp) &&
      configuredTemp >= 150 &&
      configuredTemp <= 350
    ) {
      rawMin = configuredTemp - 15;
      rawMax = configuredTemp + 15;
    }
  }

  // Swap inverted bounds before clamping to ha-bambulab's 160-300C schema.
  if (rawMin > rawMax) {
    [rawMin, rawMax] = [rawMax, rawMin];
  }

  const nozzleTempMin = clampBambuTemp(rawMin);
  const nozzleTempMax = clampBambuTemp(rawMax);

  return {
    entity_id: entityId,
    tray_info_idx: trayInfoIdx,
    tray_type: trayType,
    tray_color: resolveBambuTrayColor(spool),
    nozzle_temp_min: nozzleTempMin,
    nozzle_temp_max: nozzleTempMax,
  };
}

/**
 * Push spool filament details to a Bambu Lab tray via Home Assistant's
 * `bambu_lab.set_filament` service. Never throws; returns a structured result
 * so Spoolman assignments are never blocked by printer/firmware errors.
 */
export async function syncSpoolToBambuTray(
  haClient: Pick<HomeAssistantClient, 'callService'>,
  printer: Pick<HAPrinter, 'brand' | 'state' | 'is_virtual'>,
  tray: Pick<HATray, 'entity_id' | 'tray_uuid'>,
  spool: Spool,
  profileOverride?: BambuProfileOverride,
  options?: BambuWritebackOptions
): Promise<WritebackResult> {
  const skippedReason = writebackSkipReason(printer, tray);
  if (skippedReason) {
    return { attempted: false, ok: false, skippedReason };
  }

  const payload = buildBambuFilamentPayload(tray.entity_id, spool, profileOverride, options);
  try {
    await haClient.callService('bambu_lab', 'set_filament', payload as unknown as Record<string, unknown>);
    return { attempted: true, ok: true, payload };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const hint = raw.includes('400') || raw.includes('500')
      ? 'Printer rejected the update. Check ha-bambulab version and LAN/Developer Mode.'
      : raw;
    return { attempted: true, ok: false, error: hint, payload };
  }
}
