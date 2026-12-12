import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { isAddonMode, isEmbeddedMode } from '@/lib/api/homeassistant';
import { createActivityLog } from '@/lib/activity-log';
import { reconnectUsageTracker } from '@/lib/usage/tracker';
import { isNetworkError } from '@/lib/network-error';
import { trimTrailingSlashes } from '@/lib/url-safety';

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
 * Get the base URL for redirects from the request.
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
  console.warn('[OAuth Callback] No valid host header found, falling back to nextUrl.origin');
  return request.nextUrl.origin;
}

/**
 * OAuth2 callback from Home Assistant
 * GET /api/auth/ha/callback?code=...&state=...
 */
export async function GET(request: NextRequest) {
  if (isEmbeddedMode() || isAddonMode() || process.env.HA_MODE === 'addon') {
    return NextResponse.json(
      { error: 'OAuth authentication is only available in external Home Assistant mode' },
      { status: 400 },
    );
  }
  const code = request.nextUrl.searchParams.get('code');
  const state = request.nextUrl.searchParams.get('state');
  const baseUrl = getBaseUrl(request);

  if (!code || !state) {
    return NextResponse.redirect(new URL('/settings?error=missing_params', baseUrl));
  }

  try {
    // Retrieve the stored state and HA URL
    const storedData = await prisma.settings.findUnique({
      where: { key: 'oauth_state' },
    });

    if (!storedData) {
      return NextResponse.redirect(new URL('/settings?error=invalid_state', baseUrl));
    }

    const { state: storedState, haUrl: rawHaUrl, clientId } = JSON.parse(storedData.value);
    // Remove trailing slashes to prevent double-slash URLs
    const haUrl = trimTrailingSlashes(rawHaUrl);

    // Verify CSRF token
    if (state !== storedState) {
      return NextResponse.redirect(new URL('/settings?error=invalid_state', baseUrl));
    }

    // Clean up the stored state
    await prisma.settings.delete({ where: { key: 'oauth_state' } });

    // Exchange the authorization code for tokens
    // Use the stored clientId to ensure it matches what was used in the auth request
    const tokenResponse = await fetch(`${haUrl}/auth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
      }),
    });

    if (!tokenResponse.ok) {
      const error = await tokenResponse.text();
      console.error('Token exchange failed:', error);
      return NextResponse.redirect(new URL('/settings?error=token_exchange_failed', baseUrl));
    }

    const tokens = await tokenResponse.json();

    // Calculate token expiry
    const expiresAt = tokens.expires_in
      ? new Date(Date.now() + tokens.expires_in * 1000)
      : null;

    // Store the connection (including clientId used for OAuth, needed for token refresh)
    await prisma.hAConnection.deleteMany();
    await prisma.hAConnection.create({
      data: {
        url: haUrl,
        clientId,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || null,
        expiresAt,
      },
    });

    reconnectUsageTracker();

    // Log activity
    await createActivityLog({
      type: 'connection',
      message: 'Home Assistant connected via OAuth',
    });

    return NextResponse.redirect(new URL('/settings?success=ha_connected', baseUrl));
  } catch (error) {
    console.error('OAuth callback error:', error);
    // A network-level failure means OUR SERVER couldn't reach HA (the browser
    // already could, or the user would never have gotten this far). Surfacing
    // that as "OAuth failed" sent users down an auth-debugging rabbit hole when
    // the actual problem was container networking (issue #74).
    if (isNetworkError(error)) {
      return NextResponse.redirect(new URL('/settings?error=ha_unreachable', baseUrl));
    }
    return NextResponse.redirect(new URL('/settings?error=oauth_failed', baseUrl));
  }
}
