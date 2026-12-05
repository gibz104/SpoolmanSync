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

function clampTemp(val: unknown): number | undefined {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n) || n < 150 || n > 350) return undefined;
  return Math.min(300, Math.max(160, Math.round(n)));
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
  if (!raw || typeof raw !== 'object') return [];
  const root = raw as Record<string, unknown>;
  const mapObj = (
    root.service_response && typeof root.service_response === 'object'
      ? root.service_response
      : root
  ) as Record<string, unknown>;

  const profiles: BambuFilamentProfile[] = [];
  for (const [rawId, entry] of Object.entries(mapObj)) {
    const id = rawId.trim();
    if (!VALID_PROFILE_ID.test(id)) continue;

    if (typeof entry === 'string') {
      const name = entry.trim();
      if (!name) continue;
      profiles.push({ id, name, vendor: '', type: '' });
      continue;
    }

    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name) continue;

    const vendor = typeof obj.filament_vendor === 'string'
      ? obj.filament_vendor.trim()
      : typeof obj.vendor === 'string'
        ? obj.vendor.trim()
        : '';
    const type = typeof obj.filament_type === 'string'
      ? obj.filament_type.trim()
      : typeof obj.type === 'string'
        ? obj.type.trim()
        : '';

    const low = clampTemp(obj.nozzle_temperature_range_low ?? obj.nozzle_temp_min);
    const high = clampTemp(obj.nozzle_temperature_range_high ?? obj.nozzle_temp_max);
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
