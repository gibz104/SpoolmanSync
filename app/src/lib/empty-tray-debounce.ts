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

interface PendingEmptyClear {
  timer: ReturnType<typeof setTimeout>;
  token: symbol;
}

function pendingMap(): Map<string, PendingEmptyClear> {
  return processGlobal('webhook:pending-empty-clears', () => new Map<string, PendingEmptyClear>());
}

/**
 * Schedule (or reset) a debounced empty-tray clear for `trayKey`.
 * Any previous pending timer for the same tray is cancelled so the tray must
 * stay continuously empty for the full `delayMs` window.
 */
export function scheduleEmptyTrayClear(
  trayKey: string,
  delayMs: number,
  task: () => Promise<void>,
): void {
  const map = pendingMap();
  const existing = map.get(trayKey);
  if (existing) {
    clearTimeout(existing.timer);
  }

  const token = Symbol(trayKey);
  const timer = setTimeout(() => {
    const current = map.get(trayKey);
    if (!current || current.token !== token) return;
    map.delete(trayKey);
    void task().catch((err) => {
      console.error(`[webhook] Debounced empty-tray clear failed for ${trayKey}:`, err);
    });
  }, delayMs);
  timer.unref?.();

  map.set(trayKey, { timer, token });
}

/** Cancel any pending debounced empty-tray clear for `trayKey`. */
export function cancelPendingEmptyClear(trayKey: string): boolean {
  const map = pendingMap();
  const existing = map.get(trayKey);
  if (!existing) return false;
  clearTimeout(existing.timer);
  map.delete(trayKey);
  return true;
}

/** Cancel all pending debounced empty-tray clears (used on shutdown and in tests). */
export function clearAllPendingEmptyClears(): void {
  const map = pendingMap();
  for (const { timer } of map.values()) {
    clearTimeout(timer);
  }
  map.clear();
}

/** Number of currently scheduled empty-tray clears (for diagnostics and tests). */
export function getPendingEmptyClearCount(): number {
  return pendingMap().size;
}
