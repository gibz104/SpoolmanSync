import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { isAddonMode, isEmbeddedMode } from '@/lib/api/homeassistant';
import { isNetworkError, isTimeoutError } from '@/lib/network-error';
import { parseJsonObject, parseServiceUrl, trimTrailingSlashes } from '@/lib/url-safety';

function parseOriginForHost(
  rawHost: string | null,
  protocol: 'http' | 'https',
  allowCommaList: boolean,
): string | null {
  if (!rawHost) return null;
  const candidate = (allowCommaList ? rawHost.split(',')[0] : rawHost).trim();
  if (!candidate || /[/?#@\\\s,"'<>]/.test(candidate)) return null;
  for (let i = 0; i < candidate.length; i++) {
    const code = candidate.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return null;
  }
  try {
    const parsed = new URL(`${protocol}://${candidate}`);
    if (
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Get the base URL for OAuth callbacks from the request.
 * This handles various scenarios including reverse proxies and Docker networking.
 */
function getBaseUrl(request: NextRequest): string {
  // Explicit override always wins
  const envUrl = process.env.NEXTAUTH_URL?.trim();
  if (envUrl) {
    return trimTrailingSlashes(envUrl);
  }

  // Determine protocol (restrict reverse-proxy X-Forwarded-Proto to http/https)
  const rawProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const protocol: 'http' | 'https' =
    rawProto === 'http' || rawProto === 'https'
      ? rawProto
      : request.nextUrl.protocol === 'https:'
        ? 'https'
        : 'http';

  // Prefer validated X-Forwarded-Host (reverse proxy), then Host, then nextUrl.origin
  const forwardedOrigin = parseOriginForHost(request.headers.get('x-forwarded-host'), protocol, true);
  if (forwardedOrigin) {
    return forwardedOrigin;
  }

  const hostOrigin = parseOriginForHost(request.headers.get('host'), protocol, false);
  if (hostOrigin) {
    return hostOrigin;
  }

  // Fallback to nextUrl.origin
  console.warn('[OAuth] No valid host header found, falling back to nextUrl.origin');
  return request.nextUrl.origin;
}

/**
 * Initiate OAuth2 flow with Home Assistant
 * POST /api/auth/ha
 * Body: { ha_url: "http://homeassistant:8123" }
 */
export async function POST(request: NextRequest) {
  if (isEmbeddedMode() || isAddonMode() || process.env.HA_MODE === 'addon') {
    return NextResponse.json(
      { error: 'OAuth authentication is only available in external Home Assistant mode' },
      { status: 400 },
    );
  }
  const parsed = await parseJsonObject(request);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  // Trailing slashes removed, to prevent double-slash URLs. Only http(s): the
  // server fetches this address below.
  const haUrl = parseServiceUrl(parsed.data.ha_url);

  if (!haUrl) {
    return NextResponse.json({ error: 'A Home Assistant URL starting with http:// or https:// is required' }, { status: 400 });
  }

  // Pre-flight: confirm OUR SERVER can reach HA before sending the user
  // through the login flow. The browser reaching HA proves nothing about the
  // container (issue #74: Docker networking broke, and the failure only
  // surfaced after login as a baffling "OAuth authentication failed").
  //
  // This check must only ever block on PROOF of unreachability
  // (connection refused, DNS failure, host unreachable):
  //  - Any HTTP response counts as reachable — a healthy HA returns 401 to an
  //    unauthenticated /api/ call, and an auth proxy may return 401/403/3xx.
  //    redirect 'manual' so a proxy's redirect target never has to resolve
  //    from inside the container.
  //  - A TIMEOUT is not proof: HA mid-startup or under recorder load can take
  //    longer than any sane pre-flight budget. Proceed and let the flow fail
  //    later (as it always did) if the host truly never answers.
  //  - Any OTHER failure (TLS trust, odd URLs) proceeds too, preserving the
  //    exact pre-existing behavior for those setups. Blocking here with a
  //    networking message would misdiagnose them.
  // 12s outer budget: undici's own TCP connect timeout (~10s) must fire first,
  // so a silent-drop firewall surfaces as UND_ERR_CONNECT_TIMEOUT (a blockable
  // network error) rather than being masked by our outer TimeoutError.
  try {
    const probeRes = await fetch(`${haUrl}/api/`, { redirect: 'manual', signal: AbortSignal.timeout(12000) });
    await probeRes.body?.cancel().catch(() => {});
  } catch (err) {
    if (isNetworkError(err) && !isTimeoutError(err)) {
      console.error('[OAuth] Pre-flight to %s failed (network):', haUrl, err);
      return NextResponse.json({
        error: `SpoolmanSync server cannot reach Home Assistant at ${haUrl}. ` +
          'Your browser reaching it is not enough. The server container needs network access to this address. ' +
          'Check Docker networking, firewall rules, and the URL.',
      }, { status: 400 });
    }
    // Timeout, TLS, or anything else: log and continue with the normal flow.
    console.warn('[OAuth] Pre-flight to %s inconclusive, continuing:', haUrl, err);
  }

  // Generate a random state for CSRF protection
  const state = crypto.randomUUID();

  // Get the callback URL (where HA will redirect after auth)
  const baseUrl = getBaseUrl(request);
  const redirectUri = `${baseUrl}/api/auth/ha/callback`;

  // Store the state, HA URL, and clientId temporarily for the callback
  // Storing clientId ensures we use the exact same value for token exchange
  await prisma.settings.upsert({
    where: { key: 'oauth_state' },
    update: { value: JSON.stringify({ state, haUrl, clientId: baseUrl }) },
    create: { key: 'oauth_state', value: JSON.stringify({ state, haUrl, clientId: baseUrl }) },
  });

  // Build the authorization URL
  // Home Assistant uses a standard OAuth2 flow
  const authUrl = new URL(`${haUrl}/auth/authorize`);
  authUrl.searchParams.set('client_id', baseUrl);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('state', state);

  return NextResponse.json({ authUrl: authUrl.toString() });
}
