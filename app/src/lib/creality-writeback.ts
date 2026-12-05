/**
 * Creality CFS filament write-back (`ha_creality_ws.set_cfs_material`).
 *
 * Pushes material, name, vendor, color, and nozzle temperatures from Spoolman
 * to a Creality CFS slot (or writable external slot) via Home Assistant.
 *
 * Opt-in only (off by default): Creality does not document `modifyMaterial`,
 * and ha_creality_ws marks writes experimental. Never sends `rfid` so existing
 * tag associations are preserved, and skips multi-color comma strings because
 * ha_creality_ws rejects anything other than a single 6-digit hex color.
 */
import type { HAPrinter, HATray, HomeAssistantClient } from '@/lib/api/homeassistant';
import type { Spool } from '@/lib/api/spoolman';
import { baseMaterialToken, normalizeHexColor } from '@/lib/tray-mismatch';

export const CREALITY_WRITEBACK_KEY = 'creality_filament_writeback';

export interface CrealityMaterialPayload {
  device_id: string;
  box_id: number;
  slot_id: number;
  type: string;
  name: string;
  vendor?: string;
  color?: string;
  min_temp?: number;
  max_temp?: number;
}

export interface CrealityWritebackResult {
  attempted: boolean;
  ok: boolean;
  skippedReason?: string;
  error?: string;
  payload?: CrealityMaterialPayload;
}

const BUSY_CREALITY_STATES = new Set([
  'printing',
  'running',
  'paused',
  'pause',
  'preparing',
  'prepare',
  'calibrating',
  'heating',
  'processing',
  'self_testing',
  'self-testing',
  'homing',
  'leveling',
]);

const OFFLINE_CREALITY_STATES = new Set([
  'unavailable',
  'unknown',
  'offline',
]);

const DEFAULT_TEMP_BY_MATERIAL: Record<string, { min: number; max: number }> = {
  PLA: { min: 190, max: 230 },
  'PLA-CF': { min: 210, max: 240 },
  'PLA-AERO': { min: 210, max: 250 },
  PETG: { min: 220, max: 260 },
  'PETG-CF': { min: 240, max: 270 },
  'PETG-HF': { min: 230, max: 260 },
  ABS: { min: 240, max: 280 },
  'ABS-GF': { min: 240, max: 280 },
  ASA: { min: 240, max: 280 },
  'ASA-CF': { min: 250, max: 280 },
  TPU: { min: 200, max: 240 },
  'TPU-AMS': { min: 220, max: 240 },
  PA: { min: 260, max: 300 },
  NYLON: { min: 260, max: 300 },
  'PA-CF': { min: 260, max: 300 },
  'PA6-CF': { min: 260, max: 300 },
  'PAHT-CF': { min: 260, max: 300 },
  PC: { min: 250, max: 290 },
  PVA: { min: 210, max: 240 },
  HIPS: { min: 220, max: 250 },
  'PET-CF': { min: 260, max: 300 },
  'PPS-CF': { min: 280, max: 320 },
};

function lookupCrealityDefaultTemps(material: string | null | undefined): { min: number; max: number } | undefined {
  const token = baseMaterialToken(material);
  if (!token) return undefined;
  if (DEFAULT_TEMP_BY_MATERIAL[token]) return DEFAULT_TEMP_BY_MATERIAL[token];
  if (/^PA\d*(?:HT)?-(?:CF|GF)$/.test(token)) return DEFAULT_TEMP_BY_MATERIAL['PA-CF'];
  if (/^PA\d+$/.test(token)) return DEFAULT_TEMP_BY_MATERIAL.PA;
  if (/^TPU\d+[A-Z]?$/.test(token)) return DEFAULT_TEMP_BY_MATERIAL.TPU;
  if (token.includes('-')) {
    const prefix = token.split('-')[0];
    if (DEFAULT_TEMP_BY_MATERIAL[prefix]) return DEFAULT_TEMP_BY_MATERIAL[prefix];
  }
  return undefined;
}

/** Whether a Creality tray has the required HA device, box_id, and slot_id for write-back. */
export function isCrealityTrayWritebackEligible(
  printer: Pick<HAPrinter, 'brand' | 'device_id' | 'is_virtual'>,
  tray: Pick<HATray, 'creality_box_id' | 'creality_slot_id'>
): boolean {
  if (printer.brand !== 'creality' || printer.is_virtual) return false;
  if (!printer.device_id) return false;
  if (typeof tray.creality_box_id !== 'number' || !Number.isInteger(tray.creality_box_id) || tray.creality_box_id < 0) {
    return false;
  }
  if (
    typeof tray.creality_slot_id !== 'number'
    || !Number.isInteger(tray.creality_slot_id)
    || tray.creality_slot_id < 0
    || tray.creality_slot_id > 3
  ) {
    return false;
  }
  return true;
}

/** Check whether Creality CFS write-back can run right now; returns a skip reason or null. */
export function crealityWritebackSkipReason(
  printer: Pick<HAPrinter, 'brand' | 'state' | 'device_id' | 'is_virtual'>,
  tray: Pick<HATray, 'creality_box_id' | 'creality_slot_id'>
): string | null {
  if (printer.brand !== 'creality' || printer.is_virtual) {
    return 'Only supported on Creality CFS printers';
  }
  if (!printer.device_id) {
    return 'Printer has no Home Assistant device ID';
  }
  if (!isCrealityTrayWritebackEligible(printer, tray)) {
    return 'This slot does not support CFS material write-back';
  }
  const state = (printer.state || '').trim().toLowerCase();
  if (OFFLINE_CREALITY_STATES.has(state)) {
    return 'Printer is offline or unavailable. Try again when connected.';
  }
  if (BUSY_CREALITY_STATES.has(state)) {
    return 'Printer is busy. Try again when idle.';
  }
  return null;
}

/**
 * Resolve a single lowercase `#rrggbb` hex color for Creality `set_cfs_material`.
 * Returns undefined for missing or multi-color filaments so the printer keeps its existing color.
 */
export function resolveCrealityColor(spool: Spool): string | undefined {
  if (spool.filament.multi_color_hexes && !spool.filament.color_hex) {
    return undefined;
  }
  const normalized = normalizeHexColor(spool.filament.color_hex);
  if (!normalized) return undefined;
  return `#${normalized.toLowerCase()}`;
}

/** Build the `ha_creality_ws.set_cfs_material` service payload. */
export function buildCrealityMaterialPayload(
  deviceId: string,
  boxId: number,
  slotId: number,
  spool: Spool
): CrealityMaterialPayload {
  const materialRaw = (spool.filament.material || '').trim();
  const type = materialRaw || 'PLA';
  const rawName = (spool.filament.name || '').trim();
  const name = (!rawName || rawName.toLowerCase() === 'empty') ? type : rawName;
  const vendor = (spool.filament.vendor?.name || '').trim();
  const color = resolveCrealityColor(spool);

  // ha_creality_ws bounds: min_temp 150..300, max_temp 150..350, min_temp <= max_temp.
  let minTemp: number | undefined;
  let maxTemp: number | undefined;
  const configured = spool.filament.settings_extruder_temp;
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 150 && configured <= 350) {
    minTemp = Math.min(300, Math.max(150, Math.round(configured - 15)));
    maxTemp = Math.min(350, Math.max(minTemp, Math.round(configured + 15)));
  } else {
    const preset = lookupCrealityDefaultTemps(materialRaw);
    if (preset) {
      minTemp = preset.min;
      maxTemp = preset.max;
    }
  }

  return {
    device_id: deviceId,
    box_id: boxId,
    slot_id: slotId,
    type,
    name,
    ...(vendor ? { vendor } : {}),
    ...(color ? { color } : {}),
    ...(minTemp !== undefined ? { min_temp: minTemp } : {}),
    ...(maxTemp !== undefined ? { max_temp: maxTemp } : {}),
  };
}

/**
 * Push spool filament details to a Creality CFS slot via Home Assistant's
 * `ha_creality_ws.set_cfs_material` service. Never throws.
 */
export async function syncSpoolToCrealitySlot(
  haClient: Pick<HomeAssistantClient, 'callService'>,
  printer: Pick<HAPrinter, 'brand' | 'state' | 'device_id' | 'is_virtual'>,
  tray: Pick<HATray, 'creality_box_id' | 'creality_slot_id'>,
  spool: Spool
): Promise<CrealityWritebackResult> {
  const skippedReason = crealityWritebackSkipReason(printer, tray);
  if (skippedReason) {
    return { attempted: false, ok: false, skippedReason };
  }

  const payload = buildCrealityMaterialPayload(
    printer.device_id!,
    tray.creality_box_id!,
    tray.creality_slot_id!,
    spool
  );
  try {
    await haClient.callService('ha_creality_ws', 'set_cfs_material', payload as unknown as Record<string, unknown>);
    return { attempted: true, ok: true, payload };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const hint = raw.includes('400') || raw.includes('404') || raw.includes('500')
      ? 'Printer rejected the update. Check ha_creality_ws is v0.9.9+ and the printer is idle.'
      : raw;
    return { attempted: true, ok: false, error: hint, payload };
  }
}
