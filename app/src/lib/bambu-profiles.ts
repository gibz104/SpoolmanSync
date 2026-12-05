/**
 * Helpers for parsing Bambu Lab filament profile catalogs returned by
 * Home Assistant's `bambu_lab.get_filament_data` service (with built-in
 * generic fallback when a printer or older ha-bambulab lacks the service).
 */

export interface BambuFilamentProfile {
  id: string;
  name: string;
  vendor: string;
  type: string;
  minTemp?: number;
  maxTemp?: number;
}

const VALID_PROFILE_ID = /^[A-Za-z0-9_-]{2,32}$/;

const ENVELOPE_KEYS = new Set([
  'error',
  'message',
  'status',
  'service_response',
  'changed_states',
  'filaments',
  'data',
]);

function unwrapScalar(val: unknown): string | number | undefined {
  if (typeof val === 'string' || typeof val === 'number') return val;
  if (Array.isArray(val) && val.length === 1) {
    const first = val[0];
    if (typeof first === 'string' || typeof first === 'number') return first;
  }
  return undefined;
}

function extractString(val: unknown): string {
  const scalar = unwrapScalar(val);
  return typeof scalar === 'string' ? scalar.trim() : '';
}

function clampTemp(val: unknown): number | undefined {
  const scalar = unwrapScalar(val);
  if (scalar === undefined) return undefined;
  if (typeof scalar === 'string' && !scalar.trim()) return undefined;
  const n = typeof scalar === 'number' ? scalar : Number(scalar);
  if (!Number.isFinite(n) || n < 150 || n > 350) return undefined;
  return Math.min(300, Math.max(160, Math.round(n)));
}

function parsePlainObject(val: unknown): Record<string, unknown> | null {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
    return null;
  }
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return null;
}

function looksLikeProfileEntry(obj: Record<string, unknown>): boolean {
  return Boolean(
    extractString(obj.name) ||
    extractString(obj.filament_settings_id) ||
    extractString(obj.filament_type) ||
    extractString(obj.type) ||
    extractString(obj.filament_vendor) ||
    extractString(obj.vendor) ||
    clampTemp(obj.nozzle_temperature_range_low) !== undefined ||
    clampTemp(obj.nozzle_temperature_range_high) !== undefined ||
    clampTemp(obj.nozzle_temp_min) !== undefined ||
    clampTemp(obj.nozzle_temp_max) !== undefined
  );
}

function unwrapProfileContainer(obj: Record<string, unknown>, depth: number = 0): Record<string, unknown> | null {
  if (depth > 3) return obj;

  if (Object.prototype.hasOwnProperty.call(obj, 'filaments')) {
    const inner = parsePlainObject(obj.filaments);
    return inner ? unwrapProfileContainer(inner, depth + 1) : null;
  }
  if (Object.prototype.hasOwnProperty.call(obj, 'data')) {
    const inner = parsePlainObject(obj.data);
    return inner ? unwrapProfileContainer(inner, depth + 1) : null;
  }

  const keys = Object.keys(obj);
  if (keys.length === 1) {
    const onlyKey = keys[0];
    if (!ENVELOPE_KEYS.has(onlyKey.toLowerCase())) {
      const inner = parsePlainObject(obj[onlyKey]);
      if (inner && !looksLikeProfileEntry(inner)) {
        return unwrapProfileContainer(inner, depth + 1);
      }
    }
  }

  return obj;
}

/** Built-in Bambu generic profiles used as fallback when get_filament_data is unavailable. */
export const FALLBACK_BAMBU_PROFILES: BambuFilamentProfile[] = [
  { id: 'GFL99', name: 'Generic PLA', vendor: 'Generic', type: 'PLA', minTemp: 190, maxTemp: 230 },
  { id: 'GFL96', name: 'Generic PLA Silk', vendor: 'Generic', type: 'PLA', minTemp: 210, maxTemp: 240 },
  { id: 'GFL98', name: 'Generic PLA-CF', vendor: 'Generic', type: 'PLA-CF', minTemp: 210, maxTemp: 240 },
  { id: 'GFG99', name: 'Generic PETG', vendor: 'Generic', type: 'PETG', minTemp: 220, maxTemp: 260 },
  { id: 'GFG98', name: 'Generic PETG-CF', vendor: 'Generic', type: 'PETG-CF', minTemp: 240, maxTemp: 270 },
  { id: 'GFB99', name: 'Generic ABS', vendor: 'Generic', type: 'ABS', minTemp: 240, maxTemp: 280 },
  { id: 'GFB98', name: 'Generic ASA', vendor: 'Generic', type: 'ASA', minTemp: 240, maxTemp: 280 },
  { id: 'GFU99', name: 'Generic TPU', vendor: 'Generic', type: 'TPU', minTemp: 200, maxTemp: 240 },
  { id: 'GFN99', name: 'Generic PA', vendor: 'Generic', type: 'PA', minTemp: 260, maxTemp: 300 },
  { id: 'GFN98', name: 'Generic PA-CF', vendor: 'Generic', type: 'PA-CF', minTemp: 260, maxTemp: 300 },
  { id: 'GFC99', name: 'Generic PC', vendor: 'Generic', type: 'PC', minTemp: 250, maxTemp: 290 },
  { id: 'GFS99', name: 'Generic PVA', vendor: 'Generic', type: 'PVA', minTemp: 210, maxTemp: 240 },
  { id: 'GFS98', name: 'Generic HIPS', vendor: 'Generic', type: 'HIPS', minTemp: 220, maxTemp: 250 },
  { id: 'GFT97', name: 'Generic PET-CF', vendor: 'Generic', type: 'PET-CF', minTemp: 260, maxTemp: 300 },
  { id: 'GFT98', name: 'Generic PPS-CF', vendor: 'Generic', type: 'PPS-CF', minTemp: 280, maxTemp: 300 },
];

/**
 * Parse the JSON response from `POST /api/services/bambu_lab/get_filament_data?return_response`.
 * Home Assistant wraps response data under `service_response`, and ha-bambulab returns a map
 * keyed by filament ID (`GFA00`, `GFL99`, custom slicer preset IDs, etc.).
 */
export function parseBambuFilamentData(raw: unknown): BambuFilamentProfile[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const root = raw as Record<string, unknown>;

  // If Home Assistant returned a `service_response` envelope, never fall back to
  // scanning `root` (e.g. when `service_response` is null or an error payload).
  let candidate: Record<string, unknown> | null;
  if (Object.prototype.hasOwnProperty.call(root, 'service_response')) {
    candidate = parsePlainObject(root.service_response);
  } else {
    candidate = root;
  }
  if (!candidate) return [];

  const mapObj = unwrapProfileContainer(candidate);
  if (!mapObj) return [];

  const profiles: BambuFilamentProfile[] = [];
  for (const [rawId, entry] of Object.entries(mapObj)) {
    const id = rawId.trim();
    if (!VALID_PROFILE_ID.test(id)) continue;
    if (ENVELOPE_KEYS.has(id.toLowerCase())) continue;

    if (typeof entry === 'string') {
      const name = entry.trim();
      if (!name) continue;
      profiles.push({ id, name, vendor: '', type: '' });
      continue;
    }

    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const name = extractString(obj.name) || extractString(obj.filament_settings_id);
    if (!name) continue;

    const vendor = extractString(obj.filament_vendor) || extractString(obj.vendor);
    const type = extractString(obj.filament_type) || extractString(obj.type);

    const low = clampTemp(obj.nozzle_temperature_range_low) ?? clampTemp(obj.nozzle_temp_min);
    const high = clampTemp(obj.nozzle_temperature_range_high) ?? clampTemp(obj.nozzle_temp_max);
    const minTemp = low !== undefined && high !== undefined ? Math.min(low, high) : low;
    const maxTemp = low !== undefined && high !== undefined ? Math.max(low, high) : high;

    profiles.push({
      id,
      name,
      vendor,
      type,
      ...(minTemp !== undefined ? { minTemp } : {}),
      ...(maxTemp !== undefined ? { maxTemp } : {}),
    });
  }

  profiles.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return profiles;
}
