import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildExternalUrl,
  getIngressPath,
  isIngressMode,
  rewriteIngressUrl,
} from './ingress-path';

function stubBrowserLocation(url: string, cookie = '') {
  const parsed = new URL(url);
  vi.stubGlobal('window', {
    location: {
      origin: parsed.origin,
      hostname: parsed.hostname,
      pathname: parsed.pathname,
      href: parsed.href,
    },
  });
  vi.stubGlobal('document', { cookie });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getIngressPath and buildExternalUrl', () => {
  const ingress = '/api/hassio_ingress/abc123';

  it('returns the ingress path when pathname matches the cookie prefix exactly or as a subpath', () => {
    stubBrowserLocation(
      `https://ha.example.com${ingress}`,
      `ha-ingress-path=${encodeURIComponent(ingress)}`
    );
    expect(getIngressPath()).toBe(ingress);
    expect(isIngressMode()).toBe(true);
    expect(buildExternalUrl('/scan/spool/7', 3000)).toBe('http://ha.example.com:3000/scan/spool/7');

    stubBrowserLocation(
      `https://ha.example.com${ingress}/scan`,
      `foo=bar; ha-ingress-path=${encodeURIComponent(`${ingress}/`)}`
    );
    expect(getIngressPath()).toBe(ingress);
    expect(isIngressMode()).toBe(true);
  });

  it('ignores a stale ha-ingress-path cookie on direct HTTPS URLs for the same host', () => {
    stubBrowserLocation(
      'https://ha.example.com/scan',
      `ha-ingress-path=${encodeURIComponent(ingress)}`
    );
    expect(getIngressPath()).toBe('');
    expect(isIngressMode()).toBe(false);
    expect(buildExternalUrl('/scan/spool/7', 3000)).toBe('https://ha.example.com/scan/spool/7');
  });

  it('does not treat a sibling prefix as matching the ingress cookie', () => {
    stubBrowserLocation(
      `https://ha.example.com${ingress}4/scan`,
      `ha-ingress-path=${encodeURIComponent(ingress)}`
    );
    expect(getIngressPath()).toBe('');
    expect(isIngressMode()).toBe(false);
  });

  it('handles malformed or missing cookies safely', () => {
    stubBrowserLocation('https://ha.example.com/scan', 'ha-ingress-path=%E0%A4%A');
    expect(getIngressPath()).toBe('');

    stubBrowserLocation(`https://ha.example.com${ingress}/scan`, `other-ha-ingress-path=${encodeURIComponent(ingress)}`);
    expect(getIngressPath()).toBe('');
  });
});

describe('rewriteIngressUrl', () => {
  const ingress = '/api/hassio_ingress/abc123';
  const origin = 'https://ha.example.com';

  it('rewrites root-relative paths and avoids double-prefixing', () => {
    expect(rewriteIngressUrl('/', ingress, origin)).toBe(`${ingress}/`);
    expect(rewriteIngressUrl('/settings?tab=1#top', ingress, origin)).toBe(
      `${ingress}/settings?tab=1#top`
    );
    expect(rewriteIngressUrl(ingress, ingress, origin)).toBe(ingress);
    expect(rewriteIngressUrl(`${ingress}/`, ingress, origin)).toBe(`${ingress}/`);
    expect(rewriteIngressUrl(`${ingress}/settings`, ingress, origin)).toBe(`${ingress}/settings`);
    expect(rewriteIngressUrl(`${ingress}?foo=1`, ingress, origin)).toBe(`${ingress}?foo=1`);
    expect(rewriteIngressUrl(`${ingress}#section`, ingress, origin)).toBe(`${ingress}#section`);
    // Sibling prefix must still be rewritten rather than falsely matched
    expect(rewriteIngressUrl(`${ingress}4/settings`, ingress, origin)).toBe(
      `${ingress}${ingress}4/settings`
    );
  });

  it('rewrites same-origin URL strings and guards against double-prefixing', () => {
    expect(rewriteIngressUrl(`${origin}/api/events`, ingress, origin)).toBe(
      `${origin}${ingress}/api/events`
    );
    expect(rewriteIngressUrl(`${origin}/scan/spool/4?a=1#b`, ingress, origin)).toBe(
      `${origin}${ingress}/scan/spool/4?a=1#b`
    );
    expect(rewriteIngressUrl(`${origin}${ingress}/api/events`, ingress, origin)).toBe(
      `${origin}${ingress}/api/events`
    );
    expect(rewriteIngressUrl(`${origin}${ingress}`, ingress, origin)).toBe(`${origin}${ingress}`);
  });

  it('rewrites same-origin URL objects and leaves already-prefixed or cross-origin URLs untouched', () => {
    const rewritten = rewriteIngressUrl(new URL(`${origin}/api/events?x=1#h`), ingress, origin);
    expect(rewritten).toBeInstanceOf(URL);
    expect(rewritten.href).toBe(`${origin}${ingress}/api/events?x=1#h`);

    const already = new URL(`${origin}${ingress}/api/events?x=1`);
    expect(rewriteIngressUrl(already, ingress, origin)).toBe(already);

    const exact = new URL(`${origin}${ingress}?x=1`);
    expect(rewriteIngressUrl(exact, ingress, origin)).toBe(exact);

    const crossOrigin = new URL('https://other.example.com/api/events');
    expect(rewriteIngressUrl(crossOrigin, ingress, origin)).toBe(crossOrigin);
  });

  it('leaves empty, query-only, hash-only, relative, protocol-relative, and cross-origin strings untouched', () => {
    for (const input of [
      '',
      '#section',
      '?tab=2',
      'relative/path',
      '//evil.example.com/phish',
      'https://other.example.com/settings',
    ]) {
      expect(rewriteIngressUrl(input, ingress, origin)).toBe(input);
    }
  });
});
