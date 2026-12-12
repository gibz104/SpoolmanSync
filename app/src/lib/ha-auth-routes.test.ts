import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  settingsUpsert: vi.fn(async () => ({})),
  settingsFindUnique: vi.fn(async () => null),
  settingsDelete: vi.fn(async () => ({})),
  haConnectionDeleteMany: vi.fn(async () => ({})),
  haConnectionCreate: vi.fn(async () => ({})),
  createActivityLog: vi.fn(async () => ({})),
  reconnectUsageTracker: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  default: {
    settings: {
      upsert: mocks.settingsUpsert,
      findUnique: mocks.settingsFindUnique,
      delete: mocks.settingsDelete,
    },
    hAConnection: {
      deleteMany: mocks.haConnectionDeleteMany,
      create: mocks.haConnectionCreate,
    },
  },
}));

vi.mock('@/lib/activity-log', () => ({
  createActivityLog: mocks.createActivityLog,
}));

vi.mock('@/lib/usage/tracker', () => ({
  reconnectUsageTracker: mocks.reconnectUsageTracker,
}));

import { POST as startOAuth } from '@/app/api/auth/ha/route';
import { GET as oauthCallback } from '@/app/api/auth/ha/callback/route';

const savedEnv = {
  HA_MODE: process.env.HA_MODE,
  SUPERVISOR_TOKEN: process.env.SUPERVISOR_TOKEN,
  NEXTAUTH_URL: process.env.NEXTAUTH_URL,
};

function restoreEnv() {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function stubReachableHA() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      status: 401,
      ok: false,
      body: { cancel: vi.fn(async () => {}) },
    } as unknown as Response)),
  );
}

beforeEach(() => {
  delete process.env.HA_MODE;
  delete process.env.SUPERVISOR_TOKEN;
  delete process.env.NEXTAUTH_URL;
});

afterEach(() => {
  restoreEnv();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('HA OAuth route mode guards', () => {
  it.each([
    ['embedded mode', 'embedded', undefined],
    ['addon mode with supervisor token', 'addon', 'test-supervisor-token'],
    ['addon mode without supervisor token', 'addon', undefined],
  ])('returns 400 on both OAuth routes in %s', async (_label, mode, token) => {
    process.env.HA_MODE = mode;
    if (token) process.env.SUPERVISOR_TOKEN = token;

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const startRes = await startOAuth(
      new NextRequest('http://localhost:3000/api/auth/ha', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ha_url: 'http://ha.local:8123' }),
      }),
    );
    expect(startRes.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.settingsUpsert).not.toHaveBeenCalled();

    const cbRes = await oauthCallback(
      new NextRequest('http://localhost:3000/api/auth/ha/callback?code=abc&state=xyz'),
    );
    expect(cbRes.status).toBe(400);
    expect(mocks.settingsFindUnique).not.toHaveBeenCalled();
  });
});

describe('HA OAuth getBaseUrl hardening', () => {
  const startRequest = (url: string, headers: Record<string, string> = {}) =>
    new NextRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ ha_url: 'http://ha.local:8123' }),
    });

  it('preserves NEXTAUTH_URL over request headers', async () => {
    process.env.NEXTAUTH_URL = 'https://spool.example.com:8443/';
    stubReachableHA();

    const startRes = await startOAuth(
      startRequest('http://localhost:3000/api/auth/ha', {
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'http',
      }),
    );
    expect(startRes.status).toBe(200);
    const { authUrl } = (await startRes.json()) as { authUrl: string };
    const parsed = new URL(authUrl);
    expect(parsed.searchParams.get('client_id')).toBe('https://spool.example.com:8443');
    expect(parsed.searchParams.get('redirect_uri')).toBe('https://spool.example.com:8443/api/auth/ha/callback');

    const cbRes = await oauthCallback(
      new NextRequest('http://localhost:3000/api/auth/ha/callback', {
        headers: { 'x-forwarded-host': 'evil.example' },
      }),
    );
    expect(cbRes.status).toBe(307);
    expect(cbRes.headers.get('location')).toBe('https://spool.example.com:8443/settings?error=missing_params');
  });

  it('preserves valid X-Forwarded-Host, IPv6 literals, and custom ports', async () => {
    stubReachableHA();

    const ipv6Start = await startOAuth(
      startRequest('http://localhost:3000/api/auth/ha', {
        'x-forwarded-host': '[::1]:3000, internal:3000',
        'x-forwarded-proto': 'HTTPS, http',
      }),
    );
    expect(ipv6Start.status).toBe(200);
    const { authUrl } = (await ipv6Start.json()) as { authUrl: string };
    const parsed = new URL(authUrl);
    expect(parsed.searchParams.get('client_id')).toBe('https://[::1]:3000');
    expect(parsed.searchParams.get('redirect_uri')).toBe('https://[::1]:3000/api/auth/ha/callback');

    const ipv6Cb = await oauthCallback(
      new NextRequest('http://localhost:3000/api/auth/ha/callback', {
        headers: {
          host: '[::1]:8443',
          'x-forwarded-proto': 'https',
        },
      }),
    );
    expect(ipv6Cb.status).toBe(307);
    expect(ipv6Cb.headers.get('location')).toBe('https://[::1]:8443/settings?error=missing_params');

    const customPortCb = await oauthCallback(
      new NextRequest('http://localhost:3000/api/auth/ha/callback', {
        headers: {
          'x-forwarded-host': 'spool.local:9000',
          'x-forwarded-proto': 'http',
        },
      }),
    );
    expect(customPortCb.status).toBe(307);
    expect(customPortCb.headers.get('location')).toBe('http://spool.local:9000/settings?error=missing_params');
  });

  it('restricts X-Forwarded-Proto to http or https and rejects open-redirect proto injections', async () => {
    stubReachableHA();

    for (const badProto of ['javascript', 'ftp', 'https://evil.example#', 'http\t']) {
      const startRes = await startOAuth(
        startRequest('http://localhost:3000/api/auth/ha', {
          host: '192.168.1.50:3000',
          'x-forwarded-proto': badProto,
        }),
      );
      expect(startRes.status).toBe(200);
      const { authUrl } = (await startRes.json()) as { authUrl: string };
      expect(new URL(authUrl).searchParams.get('client_id')).toBe('http://192.168.1.50:3000');

      const cbRes = await oauthCallback(
        new NextRequest('http://localhost:3000/api/auth/ha/callback', {
          headers: {
            host: '192.168.1.50:3000',
            'x-forwarded-proto': badProto,
          },
        }),
      );
      expect(cbRes.status).toBe(307);
      expect(cbRes.headers.get('location')).toBe('http://192.168.1.50:3000/settings?error=missing_params');
    }
  });

  it('rejects malformed X-Forwarded-Host and falls back to Host, then nextUrl.origin without throwing 500', async () => {
    stubReachableHA();

    const malformedHosts = [
      'evil.example/path',
      'evil.example?foo=bar',
      'evil.example#frag',
      'user@evil.example',
      'evil.example\\path',
      'evil.example bad',
      'evil.example:99999',
      '[::1',
    ];

    for (const badHost of malformedHosts) {
      // Malformed X-Forwarded-Host falls back to valid Host
      const cbWithValidHost = await oauthCallback(
        new NextRequest('http://localhost:3000/api/auth/ha/callback', {
          headers: {
            'x-forwarded-host': badHost,
            host: '192.168.1.50:3000',
          },
        }),
      );
      expect(cbWithValidHost.status, badHost).toBe(307);
      expect(cbWithValidHost.headers.get('location'), badHost).toBe(
        'http://192.168.1.50:3000/settings?error=missing_params',
      );

      // Malformed X-Forwarded-Host and malformed Host fall back to request.nextUrl.origin
      const cbFallbackOrigin = await oauthCallback(
        new NextRequest('http://localhost:3000/api/auth/ha/callback', {
          headers: {
            'x-forwarded-host': badHost,
            host: badHost,
          },
        }),
      );
      expect(cbFallbackOrigin.status, `${badHost} fallback`).toBe(307);
      expect(cbFallbackOrigin.headers.get('location'), `${badHost} fallback`).toBe(
        'http://localhost:3000/settings?error=missing_params',
      );

      const startFallbackOrigin = await startOAuth(
        startRequest('http://localhost:3000/api/auth/ha', {
          'x-forwarded-host': badHost,
          host: badHost,
        }),
      );
      expect(startFallbackOrigin.status, `${badHost} start`).toBe(200);
      const { authUrl } = (await startFallbackOrigin.json()) as { authUrl: string };
      expect(new URL(authUrl).searchParams.get('client_id'), `${badHost} start`).toBe('http://localhost:3000');
    }
  });
});
