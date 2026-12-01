/**
 * Pre-print "Enough Filament?" Runout Guard.
 *
 * When a print starts, compares the filament needed against the assigned spool's
 * remaining weight in Spoolman, accounting for matching backup spools loaded in
 * other AMS/CFS trays of the same printer (auto-refill). Warn-only: never pauses
 * or writes commands to the printer.
 */
import prisma from '@/lib/db';
import type { Spool } from '@/lib/api/spoolman';
import type { PrinterWatch } from '@/lib/usage/printers';
import type { SessionState } from '@/lib/usage/session';
import { baseMaterialToken, normalizeHexColor } from '@/lib/tray-mismatch';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, RUNOUT_WARNING_UPDATED } from '@/lib/events';
import { dispatchNotification, dismissPersistentNotification } from '@/lib/notifications';

export interface RunoutGuardConfig {
  enabled: boolean;
  /** Extra percentage buffer added to slicer weight when checking Bambu prints (0-50). */
  safetyMarginPercent: number;
  /** Creality fallback: warn if print starts on an assigned spool below this weight (grams). */
  crealityMinGrams: number;
}

export interface RunoutWarning {
  printerPrefix: string;
  printerName: string;
  jobName: string | null;
  trayKey: string;
  trayLabel: string;
  spoolId: number;
  spoolName: string;
  material: string;
  colorHex: string | null;
  /** Slicer weight needed (with margin) for Bambu, or Creality floor threshold. */
  neededGrams: number;
  /** Raw slicer weight before margin (Bambu only). */
  slicerGrams?: number;
  remainingGrams: number;
  shortfallGrams: number;
  /** Spare grams found on matching backup spools in other trays of the same printer (still not enough). */
  backupGrams: number;
  reason: 'insufficient_for_print' | 'below_creality_floor';
  timestamp: number;
}

export const RUNOUT_CONFIG_KEY = 'runout_guard_config';
export const ACTIVE_RUNOUT_KEY = 'active_runout_warnings';
const HA_RUNOUT_NOTIFICATION_PREFIX = 'spoolmansync_runout_';

export const DEFAULT_RUNOUT_CONFIG: RunoutGuardConfig = {
  enabled: true,
  safetyMarginPercent: 5,
  crealityMinGrams: 50,
};

export function normalizeRunoutConfig(raw: unknown): RunoutGuardConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_RUNOUT_CONFIG };
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_RUNOUT_CONFIG.enabled;
  const margin = Number(obj.safetyMarginPercent);
  const safetyMarginPercent = Number.isFinite(margin)
    ? Math.min(50, Math.max(0, Math.round(margin)))
    : DEFAULT_RUNOUT_CONFIG.safetyMarginPercent;
  const floor = Number(obj.crealityMinGrams);
  const crealityMinGrams = Number.isFinite(floor)
    ? Math.min(2000, Math.max(0, Math.round(floor)))
    : DEFAULT_RUNOUT_CONFIG.crealityMinGrams;
  return { enabled, safetyMarginPercent, crealityMinGrams };
}

export async function getRunoutConfig(): Promise<RunoutGuardConfig> {
  const setting = await prisma.settings.findUnique({ where: { key: RUNOUT_CONFIG_KEY } });
  if (!setting?.value) return { ...DEFAULT_RUNOUT_CONFIG };
  try {
    return normalizeRunoutConfig(JSON.parse(setting.value));
  } catch {
    return { ...DEFAULT_RUNOUT_CONFIG };
  }
}

export async function saveRunoutConfig(config: RunoutGuardConfig): Promise<void> {
  await prisma.settings.upsert({
    where: { key: RUNOUT_CONFIG_KEY },
    create: { key: RUNOUT_CONFIG_KEY, value: JSON.stringify(config) },
    update: { value: JSON.stringify(config) },
  });
}

export async function getActiveRunoutWarnings(): Promise<RunoutWarning[]> {
  const setting = await prisma.settings.findUnique({ where: { key: ACTIVE_RUNOUT_KEY } });
  if (!setting?.value) return [];
  try {
    const parsed = JSON.parse(setting.value);
    return Array.isArray(parsed) ? (parsed as RunoutWarning[]) : [];
  } catch {
    return [];
  }
}

async function saveActiveRunoutWarnings(warnings: RunoutWarning[]): Promise<void> {
  await prisma.settings.upsert({
    where: { key: ACTIVE_RUNOUT_KEY },
    create: { key: ACTIVE_RUNOUT_KEY, value: JSON.stringify(warnings) },
    update: { value: JSON.stringify(warnings) },
  });
}

function activeTrayKey(spool: Spool): string | null {
  const raw = spool.extra?.['active_tray'];
  if (!raw || raw === '""' || raw === 'null') return null;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'string' && parsed.trim() ? parsed.trim() : null;
  } catch {
    const trimmed = raw.replace(/^"|"$/g, '').trim();
    return trimmed || null;
  }
}

/** Whether two spools qualify as auto-refill backups (same base material and color). */
export function spoolsMatchForBackup(primary: Spool, candidate: Spool): boolean {
  if (primary.id === candidate.id) return false;
  if (candidate.archived || candidate.remaining_weight <= 0) return false;

  const matA = baseMaterialToken(primary.filament.material);
  const matB = baseMaterialToken(candidate.filament.material);
  if (!matA || !matB || matA !== matB) return false;

  const colA = normalizeHexColor(primary.filament.color_hex);
  const colB = normalizeHexColor(candidate.filament.color_hex);
  // Require matching colors when both are known; if either is missing/multi-color,
  // don't assume the AMS/CFS will auto-refill it.
  if (!colA || !colB) return false;
  return colA === colB;
}

function spoolLabel(spool: Spool): string {
  const parts = [spool.filament.vendor?.name, spool.filament.name || spool.filament.material].filter(Boolean);
  return parts.join(' ') || `Spool #${spool.id}`;
}

/**
 * Pure evaluation: given a printer watch, its active print session, and current
 * Spoolman spools, return any trays predicted to run out with no sufficient
 * matching backup spool loaded on the same printer.
 */
export function evaluateRunoutRisk(
  watch: PrinterWatch,
  session: SessionState,
  spools: Spool[],
  config: RunoutGuardConfig,
  now = Date.now()
): RunoutWarning[] {
  if (!config.enabled) return [];

  // Map trayKey -> assigned active spool
  const traySpool = new Map<string, Spool>();
  for (const spool of spools) {
    if (spool.archived) continue;
    const key = activeTrayKey(spool);
    if (key) traySpool.set(key, spool);
  }

  const trayMeta = new Map(watch.trays.map((t) => [t.key, t]));
  const jobName = session.job.name ?? session.job.file ?? null;
  const warnings: RunoutWarning[] = [];

  if (watch.brand === 'bambu_lab') {
    const plate = session.plate;
    if (!plate || plate.grams <= 0) return [];

    // Build per-tray slicer requirements
    const neededByTray = new Map<string, number>();
    if (plate.trays && Object.keys(plate.trays).length > 0) {
      for (const [key, grams] of Object.entries(plate.trays)) {
        if (grams > 0) neededByTray.set(key, grams);
      }
    } else if (session.lastTray) {
      neededByTray.set(session.lastTray, plate.grams);
    } else {
      // Single assigned tray fallback when feeding tray isn't reported yet
      const assignedTrays = watch.trays.filter((t) => traySpool.has(t.key));
      if (assignedTrays.length === 1) {
        neededByTray.set(assignedTrays[0].key, plate.grams);
      }
    }

    if (neededByTray.size === 0) return [];

    const factor = 1 + config.safetyMarginPercent / 100;

    // Pre-compute each non-external tray's spare weight beyond its own need in this print
    const spareForKey = (key: string): number => {
      const spool = traySpool.get(key);
      if (!spool) return 0;
      const ownSlicer = neededByTray.get(key) ?? 0;
      const ownUsed = session.used[key] ?? 0;
      const ownRemainingNeed = Math.max(0, ownSlicer * factor - ownUsed);
      return Math.max(0, spool.remaining_weight - ownRemainingNeed);
    };

    for (const [trayKey, slicerGrams] of neededByTray) {
      const spool = traySpool.get(trayKey);
      if (!spool) continue;
      const meta = trayMeta.get(trayKey);
      const alreadyUsed = session.used[trayKey] ?? 0;
      const neededWithMargin = slicerGrams * factor;
      const remainingNeeded = Math.max(0, neededWithMargin - alreadyUsed);
      const remaining = Math.max(0, spool.remaining_weight);

      if (remaining >= remainingNeeded) continue;

      // Check for matching backup spools in other non-external trays on the same printer
      let backupGrams = 0;
      if (!meta?.external) {
        for (const other of watch.trays) {
          if (other.external || other.key === trayKey) continue;
          const candidate = traySpool.get(other.key);
          if (!candidate || !spoolsMatchForBackup(spool, candidate)) continue;
          backupGrams += spareForKey(other.key);
        }
      }

      if (remaining + backupGrams >= remainingNeeded) continue;

      warnings.push({
        printerPrefix: watch.prefix,
        printerName: watch.name,
        jobName,
        trayKey,
        trayLabel: meta?.label ?? trayKey,
        spoolId: spool.id,
        spoolName: spoolLabel(spool),
        material: spool.filament.material || 'Unknown',
        colorHex: spool.filament.color_hex,
        neededGrams: Math.round(neededWithMargin * 10) / 10,
        slicerGrams: Math.round(slicerGrams * 10) / 10,
        remainingGrams: Math.round(remaining * 10) / 10,
        shortfallGrams: Math.round((remainingNeeded - (remaining + backupGrams)) * 10) / 10,
        backupGrams: Math.round(backupGrams * 10) / 10,
        reason: 'insufficient_for_print',
        timestamp: now,
      });
    }

    return warnings;
  }

  // Creality: plate weight is not published upfront, so check a configurable low-gram floor
  // on the feeding tray (or single assigned slot) when a print starts.
  if (watch.brand === 'creality' && config.crealityMinGrams > 0) {
    const activeKey = session.lastTray
      ?? (watch.trays.filter((t) => traySpool.has(t.key)).length === 1
        ? watch.trays.find((t) => traySpool.has(t.key))!.key
        : null);
    if (!activeKey) return [];

    const spool = traySpool.get(activeKey);
    if (!spool) return [];
    const remaining = Math.max(0, spool.remaining_weight);
    if (remaining >= config.crealityMinGrams) return [];

    const meta = trayMeta.get(activeKey);
    let backupGrams = 0;
    if (!meta?.external) {
      for (const other of watch.trays) {
        if (other.external || other.key === activeKey) continue;
        const candidate = traySpool.get(other.key);
        if (!candidate || !spoolsMatchForBackup(spool, candidate)) continue;
        backupGrams += Math.max(0, candidate.remaining_weight);
      }
    }

    if (remaining + backupGrams >= config.crealityMinGrams) return [];

    warnings.push({
      printerPrefix: watch.prefix,
      printerName: watch.name,
      jobName,
      trayKey: activeKey,
      trayLabel: meta?.label ?? activeKey,
      spoolId: spool.id,
      spoolName: spoolLabel(spool),
      material: spool.filament.material || 'Unknown',
      colorHex: spool.filament.color_hex,
      neededGrams: config.crealityMinGrams,
      remainingGrams: Math.round(remaining * 10) / 10,
      shortfallGrams: Math.round((config.crealityMinGrams - (remaining + backupGrams)) * 10) / 10,
      backupGrams: Math.round(backupGrams * 10) / 10,
      reason: 'below_creality_floor',
      timestamp: now,
    });
  }

  return warnings;
}

function notificationIdForPrinter(prefix: string): string {
  return `${HA_RUNOUT_NOTIFICATION_PREFIX}${prefix.replace(/[^a-z0-9_]/gi, '_').toLowerCase()}`;
}

export function formatRunoutMessage(warnings: RunoutWarning[]): { title: string; message: string } {
  const first = warnings[0];
  const jobSuffix = first.jobName ? ` ("${first.jobName}")` : '';
  const title = `Low Filament for Print: ${first.printerName}`;
  const lines = warnings.map((w) => {
    if (w.reason === 'insufficient_for_print') {
      const backupNote = w.backupGrams > 0 ? ` (+${w.backupGrams}g backup)` : '';
      const noBackup = w.backupGrams === 0 ? ' No matching backup spool.' : '';
      return `${w.trayLabel} (${w.spoolName} #${w.spoolId}): ${w.remainingGrams}g left${backupNote}, needs ${w.neededGrams}g.${noBackup}`;
    }
    return `${w.trayLabel} (${w.spoolName} #${w.spoolId}): ${w.remainingGrams}g left (minimum ${w.neededGrams}g). No matching backup spool.`;
  });
  return {
    title,
    message: `Print${jobSuffix} on ${first.printerName} may run out of filament:\n${lines.join('\n')}`,
  };
}

/**
 * Record active runout warnings for a printer and dispatch notifications.
 * Replaces any prior warnings for that printer prefix.
 */
export async function reportRunoutWarnings(printerPrefix: string, warnings: RunoutWarning[]): Promise<void> {
  const existing = await getActiveRunoutWarnings();
  const others = existing.filter((w) => w.printerPrefix !== printerPrefix);
  const next = [...others, ...warnings];
  await saveActiveRunoutWarnings(next);
  spoolEvents.emit(RUNOUT_WARNING_UPDATED, next);

  if (warnings.length === 0) {
    await dismissPersistentNotification(notificationIdForPrinter(printerPrefix));
    return;
  }

  const { title, message } = formatRunoutMessage(warnings);
  await dispatchNotification({
    id: notificationIdForPrinter(printerPrefix),
    title,
    message,
    severity: 'urgent',
    category: 'runout_warning',
    details: { printerPrefix, warnings },
  });

  await createActivityLog({
    type: 'runout_warning',
    message: `${title}. ${warnings.map((w) => `${w.trayLabel}: ${w.remainingGrams}g left, needs ${w.neededGrams}g`).join('; ')}`,
    details: { printerPrefix, warnings },
  });
}

/** Clear active runout warnings for a printer once its print finishes or is cancelled. */
export async function clearRunoutWarnings(printerPrefix: string): Promise<void> {
  const existing = await getActiveRunoutWarnings();
  const remaining = existing.filter((w) => w.printerPrefix !== printerPrefix);
  if (remaining.length !== existing.length) {
    await saveActiveRunoutWarnings(remaining);
    spoolEvents.emit(RUNOUT_WARNING_UPDATED, remaining);
  }
  await dismissPersistentNotification(notificationIdForPrinter(printerPrefix));
}
