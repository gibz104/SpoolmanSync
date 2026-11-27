/**
 * Likely spools for a Bambu spool SpoolmanSync hasn't seen yet (issue #104).
 *
 * A Bambu spool's RFID serial is learned on its first print, and from then on
 * the spool is assigned automatically whenever it is loaded. With the opt-in
 * setting on, a tray reporting a serial that no spool has yet lists the spools
 * that could be it first in its assignment dialog, and picking one of them can
 * save the serial to it right away.
 *
 * Kept pure so the dashboard's suggestions and the server's check before it
 * saves a serial always agree.
 */
import type { HATray, PrinterBrand } from './api/homeassistant';
import { normalizeTag, type Spool } from './api/spoolman';
import { baseMaterialToken, namedMaterialToken, normalizeHexColor } from './tray-mismatch';
import { isValidTrayUuid } from './webhook-helpers';

/** Settings key of the opt-in setting, off by default. */
export const SUGGEST_SPOOLS_KEY = 'suggest_spools_for_serial';

/**
 * The spools that could be the Bambu spool in a tray: none when the tray's
 * serial can't be trusted or a spool has it already.
 *
 * A spool qualifies when it agrees with what the tag reports: the same material
 * and color, by the rules of the "possible wrong spool" check so a suggestion
 * never raises that warning, and a Bambu or blank vendor. It must also be free
 * to take the serial: none of its own yet, not archived, and in no other tray.
 */
export function suggestSpoolsForTray(tray: HATray, trayKey: string, brand: PrinterBrand, spools: Spool[]): Spool[] {
  // Bambu only: Creality has no per-spool serial (see src/lib/creality.ts).
  if (brand !== 'bambu_lab' || !isValidTrayUuid(tray.tray_uuid)) return [];
  // A serial a spool has is matched when the spool is loaded (see the webhook).
  const serial = normalizeTag(tray.tray_uuid);
  if (spools.some(s => normalizeTag(s.extra?.['tag']) === serial)) return [];

  const trayName = tray.name?.trim().toLowerCase() || '';
  const color = normalizeHexColor(tray.color);
  // The reported type, or the narrower filament the tray names (#102).
  const materials = new Set([baseMaterialToken(tray.material), namedMaterialToken(tray.name)].filter(Boolean));
  if (!trayName || trayName === 'empty' || !color || materials.size === 0) return [];

  const thisTray = JSON.stringify(trayKey);
  return spools.filter(spool => {
    const activeTray = spool.extra?.['active_tray'];
    const vendor = spool.filament.vendor?.name?.trim() ?? '';
    return !spool.archived
      && normalizeTag(spool.extra?.['tag']) === ''
      && (!activeTray || activeTray === '""' || activeTray === 'null' || activeTray === thisTray)
      && (vendor === '' || /bambu/i.test(vendor))
      && materials.has(baseMaterialToken(spool.filament.material))
      && normalizeHexColor(spool.filament.color_hex) === color;
  });
}

/**
 * Why the serial of the spool in a tray may not be saved to the spool picked
 * for it, or null when it may. Only a suggested spool can take it, and only
 * while the setting is on: anything else keeps learning it on the first print.
 */
export function serialSaveRefusal(
  enabled: boolean,
  tray: HATray | undefined,
  trayKey: string,
  brand: PrinterBrand | undefined,
  spools: Spool[],
  spoolId: number,
): string | null {
  if (!enabled) return 'saving the serial on assignment is turned off in Settings';
  if (!tray || !brand) return 'the tray was not found in Home Assistant';
  if (brand !== 'bambu_lab' || !isValidTrayUuid(tray.tray_uuid)) return 'the tray reports no Bambu spool serial';
  const serial = normalizeTag(tray.tray_uuid);
  if (spools.some(s => normalizeTag(s.extra?.['tag']) === serial)) return 'a spool already has this serial';
  if (!suggestSpoolsForTray(tray, trayKey, brand, spools).some(s => s.id === spoolId)) {
    return 'the spool does not match what the tray reports';
  }
  return null;
}
