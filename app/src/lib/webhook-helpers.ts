/**
 * Pure helpers for the HA webhook. Kept dependency-free (no DB / no network) so
 * the deduction- and assignment-critical logic can be unit-tested in isolation.
 */
import { normalizeTag } from '@/lib/api/spoolman';
import { baseMaterialToken } from '@/lib/material';
import { isCrealityEmptySlot } from '@/lib/creality';

/** Returns true if tray_uuid is a real spool identifier (not empty, unknown, or all zeros). */
export function isValidTrayUuid(tray_uuid: string | undefined | null): boolean {
  if (!tray_uuid || tray_uuid === 'unknown' || tray_uuid === '') return false;
  // ha-bambulab reports all zeros for non-Bambu spools without RFID tags
  if (tray_uuid.replace(/0/g, '') === '') return false;
  return true;
}

/**
 * Material density lookup (g/cm³), for converting a Creality printer's
 * filament length to weight when Spoolman has no density for the filament.
 */
export const MATERIAL_DENSITY: Record<string, number> = {
  PLA: 1.24,
  'PLA+': 1.24,
  PETG: 1.27,
  ABS: 1.04,
  ASA: 1.07,
  TPU: 1.21,
  PC: 1.20,
  PA: 1.14,    // Nylon
  'PA-CF': 1.35,
  'PA-GF': 1.36,
  PVA: 1.23,
  HIPS: 1.04,
};

/**
 * Resolve fallback filament density (g/cm³) from a material string via exact
 * lookup, base material token, PA/TPU variant normalization, and hyphen-prefix
 * fallback, defaulting to PLA when unrecognized.
 */
function resolveMaterialDensity(material?: string): number {
  const raw = (material || '').trim().toUpperCase();
  if (!raw) return MATERIAL_DENSITY.PLA;
  if (MATERIAL_DENSITY[raw] !== undefined) return MATERIAL_DENSITY[raw];

  const token = baseMaterialToken(raw);
  if (token) {
    if (MATERIAL_DENSITY[token] !== undefined) return MATERIAL_DENSITY[token];
    if (/^PA\d*(?:HT)?-CF$/.test(token)) return MATERIAL_DENSITY['PA-CF'];
    if (/^PA\d*(?:HT)?-GF$/.test(token)) return MATERIAL_DENSITY['PA-GF'];
    if (/^PA\d+$/.test(token)) return MATERIAL_DENSITY.PA;
    if (/^TPU\d+[A-Z]?$/.test(token)) return MATERIAL_DENSITY.TPU;
    if (token.includes('-')) {
      const prefix = token.split('-')[0];
      if (MATERIAL_DENSITY[prefix] !== undefined) return MATERIAL_DENSITY[prefix];
    }
  }

  return MATERIAL_DENSITY.PLA;
}

/**
 * Weight (g) of `lengthCm` of a spool's filament, from the density and diameter
 * Spoolman records for it, falling back to the material table and 1.75mm.
 */
export function filamentWeight(lengthCm: number, filament?: { density?: number; diameter?: number; material?: string }): number {
  const density = filament?.density && filament.density > 0
    ? filament.density
    : resolveMaterialDensity(filament?.material);
  const radiusCm = (filament?.diameter && filament.diameter > 0 ? filament.diameter : 1.75) / 20;
  return Math.PI * radiusCm * radiusCm * lengthCm * density;
}

/**
 * Classify a printer-reported tray `name` into how the webhook should treat it
 * (issue #65). This is the single guard that decides whether a spool assignment
 * may be cleared:
 *  - 'transient': HA doesn't know yet (unavailable/unknown) or sent no name.
 *    NEVER clear an assignment on this — it's a reconnect/resync glitch.
 *  - 'unidentified': the tray holds a spool the printer has not identified.
 *    ha-bambulab names that "?": a spool is loaded but no material is set, for
 *    a moment while the AMS reads a new spool's tag, or for as long as a spool
 *    without one is not set up on the printer. There is no serial to match
 *    either way, so it is left alone like a transient state.
 *  - 'empty': a real empty-slot signal — literal "Empty" (ha-bambulab) or a blank
 *    name (ha_creality_ws). The webhook still re-queries live HA state before
 *    actually unassigning.
 *  - 'present': filament is loaded.
 */
export function classifyTrayState(
  name: string | null | undefined,
  material?: string | null,
): 'transient' | 'unidentified' | 'empty' | 'present' {
  const trimmedName = (name ?? '').toString().trim();
  const nameLower = trimmedName.toLowerCase();
  if (name === undefined || name === null || nameLower === 'unavailable' || nameLower === 'unknown') {
    return 'transient';
  }
  if (trimmedName === '?') return 'unidentified';
  if (nameLower === 'empty') {
    return 'empty';
  }
  if (nameLower === '') {
    // Creality generic/hand-configured slots can have blank `name` while `type`
    // (sent as `material`) is populated; treat that as occupied rather than empty.
    const trimmedMat = (material ?? '').toString().trim();
    const matLower = trimmedMat.toLowerCase();
    if (matLower === 'unknown' || matLower === 'unavailable') return 'transient';
    if (trimmedMat === '?') return 'unidentified';
    if (matLower && matLower !== 'empty') return 'present';
    return 'empty';
  }
  return 'present';
}

/**
 * Confirm whether a live Home Assistant tray state object is genuinely empty
 * (defense-in-depth re-check before auto-unassigning a spool).
 *
 * Never returns true for `"unavailable"` or missing states. For Creality
 * (`ha_creality_ws`), an empty CFS or external slot has HA state `"unknown"`
 * alongside live slot attributes (`state: 0`, blank `name`/`type`/`vendor`),
 * whereas an offline/zeroed printer returns `{}` attributes (issue #123).
 * For Bambu Lab, `"unknown"` remains transient and is never treated as empty.
 */
export function isLiveTrayEmpty(
  live: { state?: unknown; attributes?: Record<string, unknown> } | null | undefined,
  platform?: string | null,
): boolean {
  if (!live) return false;
  const attrs = live.attributes ?? {};
  const liveState = (live.state ?? '').toString().trim().toLowerCase();
  if (!liveState || liveState === 'unavailable') return false;

  // Recognize Creality either by entity-registry platform or, if registry
  // lookup temporarily failed, by Creality-specific CFS slot attributes.
  const isCreality = platform === 'ha_creality_ws'
    || (!platform && ('box_id' in attrs || 'slot_id' in attrs || 'rfid' in attrs || 'spool_key' in attrs));

  if (isCreality) {
    if (attrs.state !== undefined && attrs.state !== null) {
      return isCrealityEmptySlot(live);
    }
    // Older/custom Creality entity without attributes.state: require explicit
    // "Empty" state with blank metadata, never "unknown" or a filament label.
    if (liveState !== 'empty') return false;
    const rawName = (attrs.name ?? '').toString().trim();
    const nameEmpty = rawName === '' || rawName.toLowerCase() === 'empty';
    const typeEmpty = (attrs.type ?? '').toString().trim() === '';
    const vendorEmpty = (attrs.vendor ?? '').toString().trim() === '';
    return nameEmpty && typeEmpty && vendorEmpty;
  }

  if (liveState === 'unknown') return false;
  if (attrs.empty === false) return false;
  if (!('name' in attrs) || attrs.name === null || attrs.name === undefined) return false;

  const liveName = String(attrs.name).trim().toLowerCase();
  if (liveName === 'empty') return true;
  if (liveName === '') {
    const matLower = (attrs.type ?? '').toString().trim().toLowerCase();
    if (matLower && matLower !== 'empty' && matLower !== 'unknown' && matLower !== 'unavailable') {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Returns true when the printer stage/status represents an active or pausing
 * print. Empty-tray events during these states can be Bambu AMS runout / auto-
 * refill transitions; clearing the old tray assignment immediately can make the
 * subsequent usage flush unable to find the ran-out spool.
 */
export function isActivePrintState(state: string | null | undefined): boolean {
  const normalized = (state ?? '').toString().trim().toLowerCase();

  if (
    !normalized ||
    [
      'idle',
      'finish',
      'finished',
      'completed',
      'complete',
      'failed',
      'stopped',
      'cancelled',
      'canceled',
      'offline',
      'off',
      'none',
      'unknown',
      'unavailable',
    ].includes(normalized)
  ) {
    return false;
  }

  return true;
}

/**
 * Returns true when a serial reported on a tray_change should NOT be trusted
 * for auto-assign. Seen on X1C firmware 01.12 with an AMS HT: the empty
 * external spool slot briefly (~1s) reports the HT spool's tray_uuid while
 * still flagging `empty: true`, which would otherwise move the spool off the
 * HT, leaving the HT's next print with no spool to deduct from.
 *
 * Up to ha-bambulab 2.3, an external spool also reads `empty: true` whenever
 * it is not the one feeding, even with a spool mounted. That loses nothing:
 * no printer reads a tag on the external spool holder, so a real spool there
 * never reports a serial.
 *
 * `live` is the tray's current HA state. Fails open (returns false) when it
 * is missing so serial matching keeps working without HA.
 */
export function isPhantomSerialReport(
  reportedUuid: string | null | undefined,
  live: { attributes?: Record<string, unknown> } | null | undefined,
): boolean {
  const attrs = live?.attributes;
  if (!attrs) return false;
  if (attrs.empty === true) return true;
  // Compared as findSpoolByTag compares serials.
  const liveUuid = normalizeTag(String(attrs.tray_uuid ?? ''));
  return liveUuid !== '' && liveUuid !== normalizeTag(reportedUuid);
}
