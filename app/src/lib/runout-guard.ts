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
import { processGlobal } from '@/lib/process-global';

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
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_RUNOUT_CONFIG };
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_RUNOUT_CONFIG.enabled;
  const safetyMarginPercent = typeof obj.safetyMarginPercent === 'number' && Number.isFinite(obj.safetyMarginPercent)
    ? Math.min(50, Math.max(0, Math.round(obj.safetyMarginPercent)))
    : DEFAULT_RUNOUT_CONFIG.safetyMarginPercent;
  const crealityMinGrams = typeof obj.crealityMinGrams === 'number' && Number.isFinite(obj.crealityMinGrams)
    ? Math.min(2000, Math.max(0, Math.round(obj.crealityMinGrams)))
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

/** Share of a Bambu plate printed by `pct`%, matching session.ts's `printedShare`. */
function printedShare(session: SessionState, pct: number): number {
  if (session.printingFrom === null) return 0;
  const from = session.printingFrom ?? 0;
  if (pct >= 100) return 1;
  return from >= 100 ? 0 : Math.max(0, pct - from) / (100 - from);
}

export type RunoutEvaluationScope =
  | { kind: 'full' }
  | { kind: 'tray'; trayKey: string }
  | { kind: 'none' };

export interface RunoutEvaluationResult {
  scope: RunoutEvaluationScope;
  warnings: RunoutWarning[];
}

export interface ReportRunoutOptions {
  /**
   * When set, treat `warnings` as an incremental evaluation of only this tray
   * (Creality CFS or unsplit Bambu AMS 3H/3P) rather than a full-plate
   * replacement: active warnings on other trays of the same printer are
   * preserved, and only `trayKey` is upserted or cleared.
   */
  trayKey?: string;
}

/**
 * Pure evaluation: given a printer watch, its active print session, and current
 * Spoolman spools, return both the evaluation scope (full-plate vs single-tray
 * incremental vs unevaluated) and any trays predicted to run out with no
 * sufficient matching backup spool loaded on the same printer.
 */
export function evaluateRunoutRiskWithScope(
  watch: PrinterWatch,
  session: SessionState,
  spools: Spool[],
  config: RunoutGuardConfig,
  now = Date.now()
): RunoutEvaluationResult {
  if (!config.enabled) return { scope: { kind: 'full' }, warnings: [] };

  // Resolve each watched tray by unique_id (`tray.key`), falling back to pre-migration
  // `tray.entityId` when no spool is assigned under the unique_id (matching ledger.ts).
  const rawSpoolByKey = new Map<string, Spool>();
  for (const spool of spools) {
    if (spool.archived) continue;
    const key = activeTrayKey(spool);
    if (key && !rawSpoolByKey.has(key)) rawSpoolByKey.set(key, spool);
  }
  const traySpool = new Map<string, Spool>();
  for (const tray of watch.trays) {
    const matched = rawSpoolByKey.get(tray.key)
      ?? (tray.entityId ? rawSpoolByKey.get(tray.entityId) : undefined);
    if (matched) traySpool.set(tray.key, matched);
  }

  const trayMeta = new Map(watch.trays.map((t) => [t.key, t]));
  const jobName = session.job.name ?? session.job.file ?? null;
  const warnings: RunoutWarning[] = [];

  if (watch.brand === 'bambu_lab') {
    const plate = session.plate;
    if (!plate || plate.grams <= 0) return { scope: { kind: 'none' }, warnings: [] };

    const hasPerTraySplit = Boolean(plate.trays && Object.keys(plate.trays).length > 0);
    let scope: RunoutEvaluationScope;
    const neededByTray = new Map<string, number>();

    if (hasPerTraySplit) {
      scope = { kind: 'full' };
      // Power-loss resumed Bambu prints only owe the remaining share of the plate.
      const resumedPct = session.resumedFrom ?? 0;
      const remainingShare = resumedPct > 0 ? Math.max(0, 1 - printedShare(session, resumedPct)) : 1;
      if (remainingShare <= 0) return { scope, warnings: [] };
      for (const [key, grams] of Object.entries(plate.trays!)) {
        if (grams > 0) neededByTray.set(key, grams * remainingShare);
      }
    } else {
      const singleTrayKey = session.lastTray
        ?? (() => {
          // Single assigned tray fallback when feeding tray isn't reported yet
          const assignedTrays = watch.trays.filter((t) => traySpool.has(t.key));
          return assignedTrays.length === 1 ? assignedTrays[0].key : null;
        })();
      if (!singleTrayKey) return { scope: { kind: 'none' }, warnings: [] };
      scope = { kind: 'tray', trayKey: singleTrayKey };
      // For unsplit plates (e.g. AMS 3H / AMS 3P or late auto-refill), scale remaining
      // plate weight by current print progress (or resumedFrom) so a tray switching in
      // mid-print or near completion is evaluated only against what remains to be printed.
      const remainingShare = Math.max(0, 1 - printedShare(session, Math.max(session.progress, session.resumedFrom ?? 0)));
      if (remainingShare <= 0) return { scope, warnings: [] };
      neededByTray.set(singleTrayKey, plate.grams * remainingShare);
    }

    if (neededByTray.size === 0) return { scope, warnings: [] };

    const factor = 1 + config.safetyMarginPercent / 100;

    // Pre-compute each non-external tray's mutable spare weight beyond its own need
    // in this print so backup spools cannot be double-counted across multiple short trays.
    // For unsplit plates `neededByTray` already reflects remaining plate grams from
    // `progress`, so do NOT subtract `session.used[tray.key]` a second time.
    const remainingSpare = new Map<string, number>();
    for (const tray of watch.trays) {
      if (tray.external) continue;
      const spool = traySpool.get(tray.key);
      if (!spool) continue;
      const ownSlicer = neededByTray.get(tray.key) ?? 0;
      const ownUsed = hasPerTraySplit ? (session.used[tray.key] ?? 0) : 0;
      const ownRemainingNeed = Math.max(0, ownSlicer * factor - ownUsed);
      remainingSpare.set(tray.key, Math.max(0, spool.remaining_weight - ownRemainingNeed));
    }

    for (const [trayKey, slicerGrams] of neededByTray) {
      const spool = traySpool.get(trayKey);
      if (!spool) continue;
      const meta = trayMeta.get(trayKey);
      const alreadyUsed = hasPerTraySplit ? (session.used[trayKey] ?? 0) : 0;
      const neededWithMargin = slicerGrams * factor;
      const remainingNeeded = Math.max(0, neededWithMargin - alreadyUsed);
      const remaining = Math.max(0, spool.remaining_weight);

      if (remaining + 1e-6 >= remainingNeeded) continue;

      // Consume matching backup spools in other non-external trays on the same printer
      let backupGrams = 0;
      let stillNeeded = remainingNeeded - remaining;
      if (!meta?.external) {
        for (const other of watch.trays) {
          if (other.external || other.key === trayKey || stillNeeded <= 1e-6) continue;
          const spare = remainingSpare.get(other.key) ?? 0;
          if (spare <= 0) continue;
          const candidate = traySpool.get(other.key);
          if (!candidate || !spoolsMatchForBackup(spool, candidate)) continue;
          const take = Math.min(spare, stillNeeded);
          backupGrams += take;
          stillNeeded -= take;
          remainingSpare.set(other.key, spare - take);
        }
      }

      if (remaining + backupGrams + 1e-6 >= remainingNeeded) continue;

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

    return { scope, warnings };
  }

  // Creality: plate weight is not published upfront, so check a configurable low-gram floor
  // on the feeding tray (or single assigned slot) when a print starts.
  if (watch.brand === 'creality') {
    if (config.crealityMinGrams <= 0) return { scope: { kind: 'full' }, warnings: [] };
    const assignedTrays = watch.trays.filter((t) => traySpool.has(t.key));
    const activeKey = session.lastTray
      ?? (assignedTrays.length === 1 ? assignedTrays[0].key : null);
    if (!activeKey) return { scope: { kind: 'none' }, warnings: [] };

    const scope: RunoutEvaluationScope = { kind: 'tray', trayKey: activeKey };
    const spool = traySpool.get(activeKey);
    if (!spool) return { scope, warnings: [] };
    const remaining = Math.max(0, spool.remaining_weight);
    if (remaining >= config.crealityMinGrams) return { scope, warnings: [] };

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

    if (remaining + backupGrams >= config.crealityMinGrams) return { scope, warnings: [] };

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
    return { scope, warnings };
  }

  return { scope: { kind: 'none' }, warnings: [] };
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
  return evaluateRunoutRiskWithScope(watch, session, spools, config, now).warnings;
}

function notificationIdForPrinter(prefix: string): string {
  return `${HA_RUNOUT_NOTIFICATION_PREFIX}${prefix.replace(/[^a-z0-9_]/gi, '_').toLowerCase()}`;
}

export function formatRunoutMessage(warnings: RunoutWarning[]): { title: string; message: string } {
  const first = warnings[0];
  const jobSuffix = first.jobName ? ` ("${first.jobName}")` : '';
  const title = `Low Filament for Print: ${first.printerName}`;
  const lines = warnings.map((w) => {
    const backupNote = w.backupGrams > 0 ? ` (+${w.backupGrams}g backup)` : '';
    const noBackup = w.backupGrams === 0 ? ' No matching backup spool.' : '';
    if (w.reason === 'insufficient_for_print') {
      return `${w.trayLabel} (${w.spoolName} #${w.spoolId}): ${w.remainingGrams}g left${backupNote}, needs ${w.neededGrams}g.${noBackup}`;
    }
    return `${w.trayLabel} (${w.spoolName} #${w.spoolId}): ${w.remainingGrams}g left${backupNote} (minimum ${w.neededGrams}g).${noBackup}`;
  });
  return {
    title,
    message: `Print${jobSuffix} on ${first.printerName} may run out of filament:\n${lines.join('\n')}`,
  };
}

// Serialize all mutations to the shared `active_runout_warnings` Settings JSON blob
// across usage tracker hooks and API route handlers.
const runoutChain = processGlobal('runout', () => ({ tail: Promise.resolve() as Promise<unknown> }));

function withRunoutLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = runoutChain.tail.then(fn, fn);
  runoutChain.tail = next.catch(() => {});
  return next;
}

function warningIdentity(w: Pick<RunoutWarning, 'printerPrefix' | 'trayKey' | 'spoolId'>): string {
  return `${w.printerPrefix}:${w.trayKey}:${w.spoolId}`;
}

/**
 * Record active runout warnings for a printer and dispatch notifications.
 *
 * Without `options.trayKey` (full-plate evaluation), replaces all prior warnings
 * for `printerPrefix`. With `options.trayKey` (single-tray incremental check for
 * Creality or unsplit Bambu plates), upserts or clears only that tray while
 * preserving active warnings for other trays on the same printer.
 *
 * Deduplicates notifications against already-active warnings for the same
 * `(printerPrefix, trayKey, spoolId)`.
 */
export function reportRunoutWarnings(
  printerPrefix: string,
  warnings: RunoutWarning[],
  options?: ReportRunoutOptions
): Promise<void> {
  return withRunoutLock(async () => {
    const existing = await getActiveRunoutWarnings();
    const priorForPrinter = existing.filter((w) => w.printerPrefix === printerPrefix);
    const others = existing.filter((w) => w.printerPrefix !== printerPrefix);
    const scopedTrayKey = options?.trayKey;

    let nextForPrinter: RunoutWarning[];
    let candidateWarnings: RunoutWarning[];
    if (scopedTrayKey !== undefined) {
      const scopedWarnings = warnings.filter((w) => w.trayKey === scopedTrayKey);
      const hadScopedPrior = priorForPrinter.some((w) => w.trayKey === scopedTrayKey);
      if (scopedWarnings.length === 0 && !hadScopedPrior) {
        return;
      }
      nextForPrinter = [
        ...priorForPrinter.filter((w) => w.trayKey !== scopedTrayKey),
        ...scopedWarnings,
      ];
      candidateWarnings = scopedWarnings;
    } else {
      if (warnings.length === 0 && priorForPrinter.length === 0) {
        return;
      }
      nextForPrinter = warnings;
      candidateWarnings = warnings;
    }

    const next = [...others, ...nextForPrinter];
    const priorIds = new Set(priorForPrinter.map(warningIdentity));
    const newlyWarned = candidateWarnings.filter((w) => !priorIds.has(warningIdentity(w)));

    await saveActiveRunoutWarnings(next);
    spoolEvents.emit(RUNOUT_WARNING_UPDATED, next);

    if (nextForPrinter.length === 0) {
      if (priorForPrinter.length > 0) {
        await dismissPersistentNotification(notificationIdForPrinter(printerPrefix));
      }
      return;
    }

    if (newlyWarned.length === 0) {
      return;
    }

    const { title, message } = formatRunoutMessage(nextForPrinter);
    await dispatchNotification({
      id: notificationIdForPrinter(printerPrefix),
      title,
      message,
      severity: 'urgent',
      category: 'runout_warning',
      details: { printerPrefix, warnings: nextForPrinter },
    });

    await createActivityLog({
      type: 'runout_warning',
      message: `${title}. ${newlyWarned.map((w) => (
        w.reason === 'below_creality_floor'
          ? `${w.trayLabel}: ${w.remainingGrams}g left (minimum ${w.neededGrams}g)`
          : `${w.trayLabel}: ${w.remainingGrams}g left, needs ${w.neededGrams}g`
      )).join('; ')}`,
      details: { printerPrefix, warnings: newlyWarned },
    });
  });
}

/** Clear active runout warnings for a printer once its print finishes or is cancelled. */
export function clearRunoutWarnings(printerPrefix: string): Promise<void> {
  return withRunoutLock(async () => {
    const existing = await getActiveRunoutWarnings();
    const remaining = existing.filter((w) => w.printerPrefix !== printerPrefix);
    if (remaining.length !== existing.length) {
      await saveActiveRunoutWarnings(remaining);
      spoolEvents.emit(RUNOUT_WARNING_UPDATED, remaining);
    }
    await dismissPersistentNotification(notificationIdForPrinter(printerPrefix));
  });
}

/** Clear all active runout warnings across all printers (e.g. when Runout Guard is disabled). */
export function clearAllRunoutWarnings(): Promise<void> {
  return withRunoutLock(async () => {
    const existing = await getActiveRunoutWarnings();
    if (existing.length === 0) return;
    const prefixes = [...new Set(existing.map((w) => w.printerPrefix))];
    await saveActiveRunoutWarnings([]);
    spoolEvents.emit(RUNOUT_WARNING_UPDATED, []);
    for (const prefix of prefixes) {
      await dismissPersistentNotification(notificationIdForPrinter(prefix));
    }
  });
}
