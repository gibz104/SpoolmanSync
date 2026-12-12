const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Extract the normalized lowercase hostname (without port) from a Host or
 * comma-separated X-Forwarded-Host header value, preserving bracketed IPv6
 * literals so they match `new URL(origin).hostname`.
 */
function parseHostHeader(hostHeader: string): string | null {
  const first = hostHeader.split(',')[0]?.trim() ?? '';
  if (!first || /[/?#@\\\s]/.test(first)) return null;
  try {
    const parsed = new URL(`http://${first}`);
    return parsed.hostname ? parsed.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Whether to refuse an API request a browser made on behalf of another site.
 *
 * SpoolmanSync has no login, so without this any web page a user visits could
 * use their browser to change its settings, assign spools, or reach Home
 * Assistant through it. Browsers label requests with Sec-Fetch-Site on
 * potentially trustworthy origins; SpoolmanSync's own pages send 'same-origin'
 * (behind Home Assistant's ingress too, as the page and its API share Home
 * Assistant's origin), and a typed address sends 'none'. On plain-HTTP LAN
 * origins where browsers omit Sec-Fetch-Site, browsers still send an Origin
 * header on mutating requests (POST/PUT/PATCH/DELETE), so any present Origin
 * is checked against the request's host (ignoring port to allow reverse proxy
 * and direct-access port differences). Home Assistant's webhook calls and
 * other non-browser clients send neither header and are let through.
 *
 * The one API address reached from another site on purpose is the OAuth
 * callback, which Home Assistant redirects the browser to after login. It
 * checks the state value it issued, so it is left alone.
 */
export function isCrossSiteApiRequest(
  pathname: string,
  method: string,
  fetchSite: string | null,
  origin?: string | null,
  host?: string | null,
): boolean {
  if (pathname !== '/api' && !pathname.startsWith('/api/')) return false;

  const upperMethod = method.toUpperCase();
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
    return !(pathname === '/api/auth/ha/callback' && upperMethod === 'GET');
  }
  if (fetchSite === 'same-origin' || fetchSite === 'none') {
    return false;
  }

  if (origin !== undefined && origin !== null && MUTATING_METHODS.has(upperMethod)) {
    if (origin === 'null') return true;
    let originHost: string;
    try {
      const parsedOrigin = new URL(origin);
      if ((parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') || !parsedOrigin.hostname) {
        return true;
      }
      originHost = parsedOrigin.hostname.toLowerCase();
    } catch {
      return true;
    }
    const expectedHost = host ? parseHostHeader(host) : null;
    if (!expectedHost || originHost !== expectedHost) {
      return true;
    }
  }

  return false;
}
