/**
 * Per-printer auto-clear settings and server-side empty-tray debounce.
 *
 * Some printers (such as the P3C's passive AMS 3P, issue #118) or LAN-only
 * setups (#65) emit brief 1-5s empty-tray transitions during filament loading
 * or reconnects. Keeping a per-tray debounce timer in SpoolmanSync catches
 * those flaps without changing Home Assistant automations or risking HA's 10s
 * rest_command timeout.
 */
import { processGlobal } from '@/lib/process-global';

export const NEVER_AUTO_CLEAR_TRAY_KEY = 'never_auto_clear_tray';
export const NEVER_AUTO_CLEAR_PRINTERS_KEY = 'never_auto_clear_printers';
export const EMPTY_TRAY_DEBOUNCE_KEY = 'empty_tray_debounce_seconds';
export const MAX_EMPTY_TRAY_DEBOUNCE_SECONDS = 300;

export function parseNeverAutoClearPrinters(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(
      parsed
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter(Boolean)
    )];
  } catch {
    return [];
  }
}

export function parseEmptyTrayDebounceSeconds(raw?: string | null): number {
  if (!raw) return 0;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(MAX_EMPTY_TRAY_DEBOUNCE_SECONDS, Math.floor(num));
}

export function isAutoClearDisabledForPrinter(
  globalDisabled: boolean,
  disabledEntryIds: readonly string[],
  entryId?: string,
): boolean {
  if (globalDisabled) return true;
  if (!entryId) return false;
  return disabledEntryIds.includes(entryId);
}

/**
 * Fail-safe check used by the webhook handler: when the user has disabled
 * auto-clear for specific printers (`disabledEntryIds.length > 0`) and we
 * cannot identify which printer owns this tray (`!entryId`, e.g. HA WebSocket
 * registry lookup failed), preserve the assignment instead of failing open.
 */
export function isAutoClearBlockedByPrinterOptOut(
  globalDisabled: boolean,
  disabledEntryIds: readonly string[],
  entryId?: string,
): { blocked: boolean; scope?: 'global' | 'printer' | 'unknown_printer' } {
  if (globalDisabled) return { blocked: true, scope: 'global' };
  if (disabledEntryIds.length === 0) return { blocked: false };
  if (!entryId) return { blocked: true, scope: 'unknown_printer' };
  if (disabledEntryIds.includes(entryId)) return { blocked: true, scope: 'printer' };
  return { blocked: false };
}

interface PendingEmptyClear {
  timer: ReturnType<typeof setTimeout>;
  generation: number;
  aliases: string[];
}

interface DebounceStore {
  pending: Map<string, PendingEmptyClear>;
  /** Alias key (e.g. tray entity_id) -> canonical trayKey currently/recently tracked. */
  aliasToCanonical: Map<string, string>;
  /** Monotonic per-key generation incremented on schedule, cancel, and clearAll. */
  generations: Map<string, number>;
  /** Global epoch incremented by clearAllPendingEmptyClears() to invalidate in-flight tasks. */
  globalEpoch: number;
}

function debounceStore(): DebounceStore {
  return processGlobal('webhook:pending-empty-clears:v2', (): DebounceStore => ({
    pending: new Map(),
    aliasToCanonical: new Map(),
    generations: new Map(),
    globalEpoch: 0,
  }));
}

function bumpGeneration(store: DebounceStore, key: string): number {
  const next = (store.generations.get(key) ?? 0) + 1;
  store.generations.set(key, next);
  return next;
}

/**
 * Schedule (or reset) a debounced empty-tray clear for `trayKey`.
 * Any previous pending timer for the same tray (or any of its `aliasKeys`) is
 * cancelled, and a monotonic generation guard `isCurrent()` is passed to `task`
 * so an in-flight async check/unassign can detect a concurrent cancel/re-assign
 * or shutdown before mutating Spoolman.
 */
export function scheduleEmptyTrayClear(
  trayKey: string,
  delayMs: number,
  task: (isCurrent: () => boolean) => Promise<void>,
  aliasKeys: string[] = [],
): void {
  const store = debounceStore();
  const cleanAliases = [...new Set(aliasKeys.filter((k) => k && k !== trayKey))];

  // Cancel any existing pending or in-flight task stored under trayKey, any alias,
  // or any previously associated canonical key (e.g. when rescheduling under an
  // entity_id after HA WS drops while a unique_id-keyed task is still in flight).
  const keysToInvalidate = new Set<string>();
  for (const key of [trayKey, ...cleanAliases]) {
    keysToInvalidate.add(key);
    const existingCanonical = store.aliasToCanonical.get(key);
    if (existingCanonical) {
      keysToInvalidate.add(existingCanonical);
    }
  }
  for (const key of keysToInvalidate) {
    bumpGeneration(store, key);
    const existing = store.pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      store.pending.delete(key);
    }
  }

  // trayKey is now its own canonical key; remove any stale alias redirect for it
  // so cancelPendingEmptyClear(trayKey) finds store.pending.get(trayKey).
  store.aliasToCanonical.delete(trayKey);

  const generation = bumpGeneration(store, trayKey);
  const epoch = store.globalEpoch;
  for (const alias of cleanAliases) {
    store.aliasToCanonical.set(alias, trayKey);
  }

  const isCurrent = (): boolean =>
    store.globalEpoch === epoch && store.generations.get(trayKey) === generation;

  const timer = setTimeout(() => {
    const current = store.pending.get(trayKey);
    if (!current || current.generation !== generation || !isCurrent()) return;
    store.pending.delete(trayKey);
    void task(isCurrent).catch((err) => {
      console.error(`[webhook] Debounced empty-tray clear failed for ${trayKey}:`, err);
    });
  }, delayMs);
  timer.unref?.();

  store.pending.set(trayKey, { timer, generation, aliases: cleanAliases });
}

/**
 * Cancel any pending or in-flight debounced empty-tray clear for `trayKey`
 * (accepting either the canonical `unique_id` or an associated `entity_id` alias).
 * Always increments the tray's generation so an already-fired async task's
 * `isCurrent()` immediately returns `false`.
 */
export function cancelPendingEmptyClear(trayKey: string): boolean {
  const store = debounceStore();
  const canonical = store.aliasToCanonical.get(trayKey) ?? trayKey;
  bumpGeneration(store, canonical);
  if (canonical !== trayKey) {
    bumpGeneration(store, trayKey);
  }

  let cancelled = false;
  for (const key of canonical === trayKey ? [trayKey] : [canonical, trayKey]) {
    const existing = store.pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      store.pending.delete(key);
      cancelled = true;
    }
  }
  return cancelled;
}

/** Cancel all pending and in-flight debounced empty-tray clears (used on shutdown and in tests). */
export function clearAllPendingEmptyClears(): void {
  const store = debounceStore();
  store.globalEpoch += 1;
  for (const { timer } of store.pending.values()) {
    clearTimeout(timer);
  }
  store.pending.clear();
  store.aliasToCanonical.clear();
  store.generations.clear();
}

/** Number of currently scheduled empty-tray clears (for diagnostics and tests). */
export function getPendingEmptyClearCount(): number {
  return debounceStore().pending.size;
}
