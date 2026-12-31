/**
 * Utilities for handling Home Assistant ingress path
 *
 * When running as an HA add-on, the app is accessed through HA's ingress proxy.
 * HA ingress strips the base path before forwarding requests, so internal
 * navigation works with relative URLs. However, external links (QR codes,
 * NFC tags) need special handling since ingress URLs require HA authentication.
 *
 * IMPORTANT: QR codes and NFC tags generated in add-on mode will only work
 * when scanned by a device that is:
 * 1. On the same network as Home Assistant, OR
 * 2. Has access to Home Assistant's external URL
 *
 * Users may need to expose the add-on port directly for external QR access.
 */

/**
 * Get the ingress path from the cookie (client-side only)
 * Returns empty string if not in ingress mode
 */
export function getIngressPath(): string {
  if (typeof window === 'undefined') {
    return '';
  }

  const match = document.cookie.match(/(?:^|;\s*)ha-ingress-path=([^;]+)/);
  if (!match) {
    return '';
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(match[1]);
  } catch {
    return '';
  }

  const p = decoded.replace(/\/+$/, '');
  if (!p || !p.startsWith('/')) {
    return '';
  }

  // Only treat the cookie as active when the current URL pathname is actually
  // under the ingress prefix, so a stale host-scoped cookie never downgrades
  // direct HTTPS URLs on the same host.
  const pathname = window.location.pathname;
  if (pathname === p || pathname.startsWith(`${p}/`)) {
    return p;
  }

  return '';
}

function hasIngressPrefix(pathAndQuery: string, normalizedIngress: string, base: string): boolean {
  return (
    pathAndQuery === normalizedIngress ||
    pathAndQuery.startsWith(base) ||
    pathAndQuery.startsWith(`${normalizedIngress}?`) ||
    pathAndQuery.startsWith(`${normalizedIngress}#`)
  );
}

/**
 * Rewrite a root-relative path, same-origin URL string, or same-origin URL
 * object to include the HA ingress base path. Leaves empty, hash-only,
 * query-only, relative, protocol-relative (`//...`), cross-origin, and
 * already-prefixed URLs untouched.
 */
export function rewriteIngressUrl<T extends string | URL>(
  url: T,
  ingressPath: string,
  origin: string
): T {
  const normalizedIngress = ingressPath.replace(/\/+$/, '');
  if (!normalizedIngress || !normalizedIngress.startsWith('/')) {
    return url;
  }
  const base = `${normalizedIngress}/`;

  if (typeof url === 'string') {
    if (!url) return url;
    if (url.startsWith('/') && !url.startsWith('//')) {
      if (!hasIngressPrefix(url, normalizedIngress, base)) {
        return (base + url.slice(1)) as T;
      }
      return url;
    }
    if (origin && url.startsWith(`${origin}/`)) {
      const pathAndQuery = url.slice(origin.length);
      if (!hasIngressPrefix(pathAndQuery, normalizedIngress, base)) {
        return (origin + base + pathAndQuery.slice(1)) as T;
      }
      return url;
    }
    return url;
  }

  if (url instanceof URL) {
    if (origin && url.origin === origin && !hasIngressPrefix(url.pathname, normalizedIngress, base)) {
      return new URL(origin + base + url.pathname.slice(1) + url.search + url.hash) as T;
    }
  }

  return url;
}

const HA_INGRESS_PREFIX_RE = /^\/api\/hassio_ingress\/[\w-]+$/;

/**
 * The ingress base path from an ingress prefix header Home Assistant sends
 * with each request through ingress (e.g., "/api/hassio_ingress/abc123"), for
 * redirects the server sends. Returns '' outside ingress, and for a value
 * that doesn't look like an ingress path, so a redirect stays a path on the
 * address the browser used and never points at another site.
 */
export function ingressPathFromHeader(header: string | null): string {
  if (!header || !/^(\/[\w-]+)+\/?$/.test(header)) return '';
  return header.replace(/\/$/, '');
}

/**
 * Read the Home Assistant ingress base path from request headers.
 *
 * Home Assistant 2026.12+ sends `X-Forwarded-Prefix` alongside the deprecated
 * `X-Ingress-Path` (scheduled for removal in HA 2027.12). Prefer
 * `X-Forwarded-Prefix` and fall back to `X-Ingress-Path`, returning at most
 * one valid prefix so the base path is never doubled.
 *
 * In non-addon Docker modes (`external` / `embedded`), HA ingress does not
 * exist so both headers are ignored. When `HA_MODE` is unset (local dev or
 * bare containers), `X-Forwarded-Prefix` is only accepted when it matches HA's
 * `/api/hassio_ingress/<token>` shape so a generic reverse-proxy prefix like
 * `/spoolmansync` cannot mistakenly activate HA ingress mode.
 */
export function ingressPathFromHeaders(
  headers: Pick<Headers, 'get'>,
  options?: { haMode?: string }
): string {
  const haMode = options?.haMode ?? process.env.HA_MODE;
  if (haMode === 'external' || haMode === 'embedded') {
    return '';
  }
  const addonMode = haMode === 'addon';

  const forwarded = ingressPathFromHeader(headers.get('x-forwarded-prefix'));
  if (forwarded && (addonMode || HA_INGRESS_PREFIX_RE.test(forwarded))) {
    return forwarded;
  }

  return ingressPathFromHeader(headers.get('x-ingress-path'));
}

/**
 * Check if running in HA ingress mode
 */
export function isIngressMode(): boolean {
  return !!getIngressPath();
}

/**
 * Build a full URL for the current page, suitable for QR codes and NFC tags.
 *
 * In addon/ingress mode, we can't use ingress URLs for direct browser access
 * because HA ingress strips the base path, causing CSS/JS assets to fail loading
 * (the browser requests /_next/static/... from HA instead of through ingress).
 *
 * Instead, we point to the Next.js server directly on the configured direct
 * access port (default 3000), which is accessible on the local network via
 * host_network: true. This gives a clean URL with no path prefix issues.
 *
 * In non-ingress mode, returns the standard origin + path.
 *
 * @param path - The path to build the URL for
 * @param directAccessPort - The direct access port (addon mode only, default 3000)
 * @param qrBaseUrl - Optional user-configured base URL override for QR codes/NFC tags
 */
export function buildExternalUrl(path: string, directAccessPort: number = 3000, qrBaseUrl?: string): string {
  if (typeof window === 'undefined') {
    return path;
  }

  // Ensure path starts with /
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;

  // User-configured override takes priority (e.g., for reverse proxy setups)
  if (qrBaseUrl) {
    return `${qrBaseUrl}${normalizedPath}`;
  }

  if (isIngressMode()) {
    // In addon mode, use the Next.js server directly on the configured port
    // host_network: true makes this accessible from the local network
    return `http://${window.location.hostname}:${directAccessPort}${normalizedPath}`;
  }

  return `${window.location.origin}${normalizedPath}`;
}
