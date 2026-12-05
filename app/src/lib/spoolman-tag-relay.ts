/**
 * Browser-safe helpers for Spoolman 0.27+'s Tag Scan Relay.
 *
 * External hardware readers (ESPHome, Home Assistant, PN532) POST tag taps to
 * Spoolman's `/api/v1/tag/scan`, and Spoolman broadcasts them over WebSocket at
 * `/api/v1/tag/scan` (all readers) or `/api/v1/tag/scan/{reader_id}`.
 */
import type { SpoolmanDecodedTag } from '@/lib/api/spoolman';
import { trimTrailingSlashes } from '@/lib/url-safety';

/** Matches Spoolman's READER_ID_PATTERN (`[A-Za-z0-9._:-]`). */
export const TAG_READER_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** Reader ID used internally when SpoolmanSync submits web OpenPrintTag scans. */
export const INTERNAL_WEB_READER_ID = 'spoolmansync-web';

export interface RelayTagScan {
  uid: string;
  readerId: string;
  readerName?: string;
  format?: string;
  payloadB64?: string;
  matchedSpoolId: number | null;
  matchedFilamentId: number | null;
  filamentName?: string;
  decoded?: SpoolmanDecodedTag | null;
  created?: boolean;
}

/** Validate a Spoolman tag reader ID before embedding it in a URL path. */
export function isValidTagReaderId(readerId: string): boolean {
  return readerId !== '.' && readerId !== '..' && TAG_READER_ID_PATTERN.test(readerId);
}

/**
 * Build the WebSocket URL for Spoolman's tag scan relay.
 * Passing an empty/null `readerId` subscribes to every reader.
 */
export function buildSpoolmanTagScanWsUrl(spoolmanUrl: string, readerId?: string | null): string {
  const base = trimTrailingSlashes(spoolmanUrl.trim()).replace(/^http/i, 'ws');
  const trimmedReader = readerId?.trim();
  if (trimmedReader) {
    if (!isValidTagReaderId(trimmedReader)) {
      throw new Error(`Invalid tag reader ID: ${trimmedReader}`);
    }
    return `${base}/api/v1/tag/scan/${encodeURIComponent(trimmedReader)}`;
  }
  return `${base}/api/v1/tag/scan`;
}

/**
 * Parse a JSON WebSocket message from Spoolman's tag scan relay.
 * Returns null for ping/health replies or malformed frames.
 */
export function parseSpoolmanTagScanMessage(raw: string): RelayTagScan | null {
  let msg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    msg = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  // Spoolman replies {"status": "healthy"} to keepalive pings.
  if ('status' in msg && !('payload' in msg)) return null;

  const payload = msg.payload as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== 'object') return null;

  const uid = typeof payload.uid === 'string' ? payload.uid.trim() : '';
  const readerId = typeof payload.reader_id === 'string' ? payload.reader_id.trim() : '';
  if (!uid || !readerId) return null;

  const spool = payload.spool as Record<string, unknown> | undefined;
  const filament = payload.filament as Record<string, unknown> | undefined;

  const matchedSpoolId =
    typeof payload.matched_spool_id === 'number'
      ? payload.matched_spool_id
      : typeof spool?.id === 'number'
        ? spool.id
        : null;

  const matchedFilamentId =
    typeof payload.matched_filament_id === 'number'
      ? payload.matched_filament_id
      : typeof filament?.id === 'number'
        ? filament.id
        : null;

  const filamentName =
    (typeof filament?.name === 'string' && filament.name.trim()) ||
    (typeof filament?.material === 'string' && filament.material.trim()) ||
    undefined;

  return {
    uid,
    readerId,
    readerName: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : undefined,
    format: typeof payload.format === 'string' && payload.format.trim() ? payload.format.trim() : undefined,
    payloadB64: typeof payload.payload_b64 === 'string' && payload.payload_b64.trim() ? payload.payload_b64.trim() : undefined,
    matchedSpoolId,
    matchedFilamentId,
    filamentName,
    decoded: payload.decoded && typeof payload.decoded === 'object'
      ? (payload.decoded as SpoolmanDecodedTag)
      : null,
    created: payload.created === true,
  };
}
