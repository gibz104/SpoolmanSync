/**
 * The browser side of scanning: what a code opens, and assigning the spool.
 */
import { parseScanLink, type ScanTarget } from '@/lib/scan-codes';
import { forgetScans } from '@/lib/scan-memory';
import type { SpoolmanTagScan } from '@/lib/api/spoolman';

/**
 * The spool or slot a scanned or typed code means: a link straight away,
 * anything else looked up by the server (see resolveScanCode). Null when
 * nothing matches; throws when the lookup itself fails.
 */
export async function lookUpScanCode(code: string): Promise<ScanTarget | null> {
  const link = parseScanLink(code);
  if (link) return link;
  const res = await fetch(`/api/spools/resolve?code=${encodeURIComponent(code.trim())}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('Failed to look up the code');
  return (await res.json()).target;
}

export interface LinkResult {
  /** Spoolman links tags (0.27 and later). */
  supported: boolean;
  linked: boolean;
  /** The spool the link was moved from, if another spool held the tag. */
  movedFrom?: number | null;
  error?: string;
}

/**
 * Link an NFC tag to a spool in Spoolman. With `move: false` (a tag only being
 * read), a tag Spoolman already knows is left where it is. Never throws.
 */
export async function linkTag(spoolId: number, uid: string, { move = true } = {}): Promise<LinkResult> {
  try {
    const res = await fetch('/api/spools/tag', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spoolId, uid, move }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { supported: true, linked: false, error: data.error || 'Could not link the tag in Spoolman' };
    return { supported: data.supported !== false, linked: !!data.linked, movedFrom: data.movedFrom ?? null };
  } catch {
    return { supported: true, linked: false, error: 'SpoolmanSync could not be reached' };
  }
}

export interface OpenPrintTagScanResult {
  supported: boolean;
  scan?: SpoolmanTagScan;
  error?: string;
}

/**
 * Decode an OpenPrintTag payload in Spoolman 0.27.1+, optionally creating a
 * new vendor/filament/spool when `create` is true. Never throws.
 */
export async function scanOpenPrintTag(
  uid: string,
  payloadB64: string,
  create = false
): Promise<OpenPrintTagScanResult> {
  try {
    const res = await fetch('/api/spools/openprinttag', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid, payloadB64, create }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { supported: true, error: data.error || 'Could not decode OpenPrintTag in Spoolman' };
    }
    return { supported: data.supported !== false, scan: data.scan };
  } catch {
    return { supported: true, error: 'SpoolmanSync could not be reached' };
  }
}

export interface AssignSpoolWriteback {
  attempted?: boolean;
  ok?: boolean;
  brand?: 'bambu_lab' | 'creality';
  error?: string;
  skippedReason?: string;
}

export interface AssignSpoolResult {
  writeback?: AssignSpoolWriteback;
  markedDried?: boolean;
}

/** Assign a spool to a tray or slot. Any scans that led here are used up. */
export async function assignSpool(spoolId: number, slotKey: string): Promise<AssignSpoolResult> {
  const res = await fetch('/api/spools', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ spoolId, trayId: slotKey }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(typeof data.error === 'string' && data.error ? data.error : 'Failed to assign spool');
  }
  forgetScans();
  return {
    ...(data.writeback ? { writeback: data.writeback as AssignSpoolWriteback } : {}),
    ...(data.markedDried ? { markedDried: true } : {}),
  };
}
