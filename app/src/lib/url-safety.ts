/**
 * Checks for URLs and URL parts that come from a user or a request.
 *
 * SpoolmanSync has no login, so a request can come from anyone who can reach
 * it. Anything from a request that ends up in a Home Assistant or Spoolman URL
 * goes through here first, so it can only ever reach the endpoint it was meant
 * for, with SpoolmanSync's login attached.
 */

/**
 * "http://ha:8123///" -> "http://ha:8123". A loop rather than /\/+$/, which
 * takes quadratic time on a long run of slashes.
 */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

/**
 * Returns true if a trimmed URL string contains whitespace, control characters,
 * double quotes, or backslashes (which WHATWG URL parsing silently strips or
 * percent-encodes, and which must not pass through raw into YAML or headers).
 */
function hasUnsafeUrlChar(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || code === 0x22 || code === 0x5c) return true;
  }
  return false;
}

/**
 * A Home Assistant, Spoolman or QR code base URL as typed: trimmed and without
 * trailing slashes, or null unless it is an http:// or https:// URL with no
 * query string or fragment (which would truncate appended API paths).
 */
export function parseServiceUrl(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = trimTrailingSlashes(input.trim());
  if (!trimmed || trimmed.length > 2048 || hasUnsafeUrlChar(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return null;
  if (url.search || url.hash || trimmed.includes('?') || trimmed.includes('#')) return null;
  return trimmed;
}

/**
 * Returns true if a hostname targets loopback, link-local / cloud metadata,
 * or the Home Assistant Supervisor internal endpoint.
 */
function isDisallowedWebhookHost(hostname: string): boolean {
  let host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 46) end--;
  host = host.slice(0, end);
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'supervisor' ||
    host === 'hassio' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1'
  ) {
    return true;
  }
  // IPv4 loopback (127.0.0.0/8), unspecified (0.0.0.0/8), link-local/metadata (169.254.0.0/16)
  if (/^127\./.test(host) || /^0\./.test(host) || /^169\.254\./.test(host)) {
    return true;
  }
  // IPv6 link-local (fe80::/10) and IPv4-mapped loopback/unspecified/link-local
  if (/^fe[89ab][0-9a-f]:/i.test(host)) return true;
  if (
    /^::ffff:(?:127\.|0\.|169\.254\.|7f[0-9a-f]{2}:|0{1,4}:|a9fe:)/i.test(host) ||
    /^::ffff:0{0,2}[0-9a-f]{1,2}:[0-9a-f]{1,4}$/i.test(host)
  ) {
    return true;
  }
  return false;
}

/**
 * Validate an external notification webhook URL (Discord, ntfy, generic JSON).
 * Allows http(s) and query strings (e.g. ntfy `?auth=`, Discord `?thread_id=`),
 * but rejects fragments, embedded userinfo credentials (which Node fetch rejects),
 * and loopback / link-local / HA supervisor hosts to reduce SSRF risk.
 */
export function parseWebhookUrl(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 2048 || hasUnsafeUrlChar(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return null;
  if (url.hash || trimmed.includes('#')) return null;
  if (url.username || url.password) return null;
  if (isDisallowedWebhookHost(url.hostname)) return null;
  return trimmed;
}

/** Mask secret path segments and query tokens of a saved webhook URL for safe display. */
export function maskWebhookUrl(urlStr: string): string {
  if (!urlStr) return '';
  try {
    const u = new URL(urlStr);
    const hasPathOrQuery = (u.pathname && u.pathname !== '/') || Boolean(u.search);
    return hasPathOrQuery ? `${u.origin}/...` : u.origin;
  } catch {
    return '(saved)';
  }
}

/** Whether a value is a positive safe integer (suitable for spool/filament IDs). */
export function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * Safely parse a JSON request body as a non-null plain object (rejecting
 * malformed JSON, primitives, null, and arrays).
 */
export async function parseJsonObject(
  request: Request
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return { ok: false, error: 'Invalid JSON request body' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be a JSON object' };
  }
  return { ok: true, data: raw as Record<string, unknown> };
}

// Home Assistant caps entity_id at MAX_LENGTH_STATE_ENTITY_ID = 255.
const SEGMENT = /^[\w.-]{1,255}$/;

/**
 * Whether a value can be one segment of an API path, such as a config flow ID
 * or an entity ID: letters, digits, '_', '-' and '.', but not '.' or '..'.
 * Nothing in it can lead to another endpoint.
 */
export function isPathSegment(value: unknown): value is string {
  return typeof value === 'string' && SEGMENT.test(value) && value !== '.' && value !== '..';
}

/** The value as one API path segment, or an error naming what was wrong. */
export function pathSegment(value: unknown, what: string): string {
  if (!isPathSegment(value)) throw new Error(`Invalid ${what}`);
  return value;
}

/** A numeric ID for an API path, such as a spool's, or an error. */
export function positiveId(value: unknown, what: string): number {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new Error(`Invalid ${what}`);
  return id;
}
