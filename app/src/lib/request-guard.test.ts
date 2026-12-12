import { describe, it, expect } from 'vitest';
import { isCrossSiteApiRequest } from './request-guard';

describe('isCrossSiteApiRequest', () => {
  it('refuses API requests a browser makes for another site', () => {
    expect(isCrossSiteApiRequest('/api/settings', 'POST', 'cross-site')).toBe(true);
    expect(isCrossSiteApiRequest('/api/printers/setup', 'POST', 'same-site')).toBe(true);
    // A GET with a side effect: the OAuth start fetches the URL it is given.
    expect(isCrossSiteApiRequest('/api/auth/ha', 'GET', 'cross-site')).toBe(true);
    expect(isCrossSiteApiRequest('/api', 'GET', 'cross-site')).toBe(true);
  });

  it("lets SpoolmanSync's own pages, typed addresses and clients that are not browsers through", () => {
    expect(isCrossSiteApiRequest('/api/settings', 'POST', 'same-origin')).toBe(false);
    expect(isCrossSiteApiRequest('/api/spools', 'GET', 'none')).toBe(false);
    // Home Assistant's webhook calls send no Sec-Fetch-Site.
    expect(isCrossSiteApiRequest('/api/webhook', 'POST', null)).toBe(false);
  });

  it('lets pages open from anywhere, such as a QR code or an NFC tag', () => {
    expect(isCrossSiteApiRequest('/scan/spool/12', 'GET', 'cross-site')).toBe(false);
    expect(isCrossSiteApiRequest('/', 'GET', 'same-site')).toBe(false);
    expect(isCrossSiteApiRequest('/apiary', 'GET', 'cross-site')).toBe(false);
  });

  it('leaves the OAuth callback, which Home Assistant redirects to, to its own state check', () => {
    expect(isCrossSiteApiRequest('/api/auth/ha/callback', 'GET', 'cross-site')).toBe(false);
    expect(isCrossSiteApiRequest('/api/auth/ha/callback', 'GET', 'same-site')).toBe(false);
    expect(isCrossSiteApiRequest('/api/auth/ha/callback', 'POST', 'cross-site')).toBe(true);
  });

  it('blocks cross-origin mutating API requests on plain-HTTP LAN using Origin vs Host when Sec-Fetch-Site is absent', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(isCrossSiteApiRequest('/api/settings', method, null, 'https://evil.example', '192.168.1.50:3000'), method).toBe(true);
      expect(isCrossSiteApiRequest('/api/settings', method, null, 'null', '192.168.1.50:3000'), `${method} null`).toBe(true);
      expect(isCrossSiteApiRequest('/api/settings', method, null, 'not-a-url', '192.168.1.50:3000'), `${method} invalid`).toBe(true);
      expect(isCrossSiteApiRequest('/api/settings', method, null, 'file:///etc/passwd', '192.168.1.50:3000'), `${method} file`).toBe(true);
      expect(isCrossSiteApiRequest('/api/settings', method, null, 'http://192.168.1.50:3000', null), `${method} missing host`).toBe(true);
      expect(isCrossSiteApiRequest('/api/settings', method, null, 'http://[::2]:3000', '[::1]:3000'), `${method} ipv6 mismatch`).toBe(true);
    }
    expect(isCrossSiteApiRequest('/api/auth/ha', 'POST', null, 'https://evil.example', '192.168.1.50:3000')).toBe(true);
    // X-Forwarded-Host uses the first entry only.
    expect(isCrossSiteApiRequest('/api/settings', 'POST', null, 'http://10.0.0.1:3000', 'spool.example.com, 10.0.0.1:3000')).toBe(true);
  });

  it('allows same-host Origin (including port differences, case differences, IPv6, and X-Forwarded-Host) and non-browser clients', () => {
    expect(isCrossSiteApiRequest('/api/settings', 'POST', null, 'http://192.168.1.50:3000', '192.168.1.50:3000')).toBe(false);
    // Nginx direct-access strips port via $host, and ingress runs on a different port than HA.
    expect(isCrossSiteApiRequest('/api/settings', 'POST', null, 'http://192.168.1.50:3000', '192.168.1.50')).toBe(false);
    expect(isCrossSiteApiRequest('/api/settings', 'PATCH', null, 'http://HomeAssistant.LOCAL:8123', 'homeassistant.local:8099')).toBe(false);
    expect(isCrossSiteApiRequest('/api/settings', 'PUT', null, 'http://[::1]:3000', '[::1]:3000')).toBe(false);
    expect(isCrossSiteApiRequest('/api/settings', 'DELETE', null, 'http://[::1]:3000', '[::1]')).toBe(false);
    expect(isCrossSiteApiRequest('/api/settings', 'POST', null, 'https://spool.example.com', 'spool.example.com, 10.0.0.1:3000')).toBe(false);
    // Non-browser clients (e.g. HA rest_command) omit both Origin and Sec-Fetch-Site.
    expect(isCrossSiteApiRequest('/api/webhook', 'POST', null, null, '127.0.0.1:3000')).toBe(false);
    // Non-mutating GET with no Sec-Fetch-Site and non-API paths are not blocked by Origin check.
    expect(isCrossSiteApiRequest('/api/spools', 'GET', null, 'http://other.local', '192.168.1.50:3000')).toBe(false);
    expect(isCrossSiteApiRequest('/settings', 'POST', null, 'https://evil.example', '192.168.1.50:3000')).toBe(false);
  });

  it('trusts browser Sec-Fetch-Site same-origin and none even when a reverse proxy rewrites Host without X-Forwarded-Host', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(
        isCrossSiteApiRequest('/api/settings', method, 'same-origin', 'https://spool.example.com', 'spoolmansync:3000'),
        `${method} same-origin rewritten host`,
      ).toBe(false);
      expect(
        isCrossSiteApiRequest('/api/settings', method, 'none', 'https://spool.example.com', '127.0.0.1:3000'),
        `${method} none rewritten host`,
      ).toBe(false);
    }
    expect(isCrossSiteApiRequest('/api/settings', 'POST', 'same-origin', 'https://spool.example.com', null)).toBe(false);
    expect(isCrossSiteApiRequest('/api/settings', 'POST', 'none', 'https://spool.example.com', null)).toBe(false);
  });
});
