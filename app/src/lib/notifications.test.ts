import './usage/test-fixtures';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import prisma from '@/lib/db';
import {
  normalizeNotificationConfig,
  resolveWebhookFormat,
  buildWebhookRequest,
  dispatchNotification,
  getNotificationConfig,
  saveNotificationConfig,
  redactUrlInMessage,
  type NotificationConfig,
  type NotificationPayload,
} from './notifications';
import { GET as getNotificationsRoute, POST as postNotificationsRoute } from '@/app/api/notifications/route';
import type { HomeAssistantClient } from './api/homeassistant';

const samplePayload: NotificationPayload = {
  id: 'spoolmansync_test',
  title: 'Filament Runout Risk: X1C',
  message: 'AMS 1 Tray 1 has 42g left, print needs 95g.',
  severity: 'urgent',
  category: 'runout_warning',
  details: { spoolId: 7 },
};

describe('normalizeNotificationConfig', () => {
  it('returns defaults for missing/invalid input', () => {
    expect(normalizeNotificationConfig(null).config).toEqual({
      haPersistent: true,
      haNotifyTargets: [],
      webhookUrl: '',
      webhookFormat: 'auto',
    });
  });

  it('strips leading notify. prefix, deduplicates, and rejects path traversal targets', () => {
    const { config, error } = normalizeNotificationConfig({
      haPersistent: false,
      haNotifyTargets: ['notify.mobile_app_phone', 'mobile_app_phone', '../evil', 'pushover', ''],
      webhookUrl: 'https://ntfy.sh/spoolmansync///',
      webhookFormat: 'auto',
    });
    expect(error).toBeUndefined();
    expect(config).toEqual({
      haPersistent: false,
      haNotifyTargets: ['mobile_app_phone', 'pushover'],
      webhookUrl: 'https://ntfy.sh/spoolmansync',
      webhookFormat: 'auto',
    });
  });

  it('rejects non-http(s) webhook URLs', () => {
    const { error } = normalizeNotificationConfig({
      webhookUrl: 'javascript:alert(1)',
    });
    expect(error).toMatch(/http:\/\/ or https:\/\//);
  });

  it('rejects loopback, link-local, supervisor, credentialed, and fragmented webhook URLs while allowing query params', () => {
    for (const bad of [
      'http://127.0.0.1:8123/hook',
      'http://localhost:3000/hook',
      'http://[::1]/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://supervisor/core/api/states',
      'https://user:pass@ntfy.sh/topic',
      'https://ntfy.sh/topic#frag',
    ]) {
      const res = normalizeNotificationConfig({ webhookUrl: bad });
      expect(res.error, bad).toBeDefined();
      expect(res.config.webhookUrl, bad).toBe('');
    }

    const ok = normalizeNotificationConfig({
      webhookUrl: 'https://ntfy.sh/my-topic?auth=tk_secret123',
    });
    expect(ok.error).toBeUndefined();
    expect(ok.config.webhookUrl).toBe('https://ntfy.sh/my-topic?auth=tk_secret123');
  });

  it('lowercases notify targets, excludes disallowed/invalid names, and caps at 20 targets', () => {
    const many = Array.from({ length: 25 }, (_, i) => `mobile_app_${i}`);
    const { config } = normalizeNotificationConfig({
      haNotifyTargets: [
        'NOTIFY.Mobile_App_A',
        'mobile_app_a',
        'a.b',
        'persistent_notification',
        'send_message',
        ...many,
      ],
    });
    expect(config.haNotifyTargets).toHaveLength(20);
    expect(config.haNotifyTargets[0]).toBe('mobile_app_a');
    expect(config.haNotifyTargets).not.toContain('a.b');
    expect(config.haNotifyTargets).not.toContain('persistent_notification');
    expect(config.haNotifyTargets).not.toContain('send_message');
  });

  it('handles array input safely without crashing', () => {
    expect(normalizeNotificationConfig([]).config).toEqual({
      haPersistent: true,
      haNotifyTargets: [],
      webhookUrl: '',
      webhookFormat: 'auto',
    });
  });
});

describe('resolveWebhookFormat & buildWebhookRequest', () => {
  it('auto-detects Discord webhooks and builds embed payload', () => {
    const url = 'https://discord.com/api/webhooks/12345/abcdef';
    expect(resolveWebhookFormat(url, 'auto')).toBe('discord');
    const req = buildWebhookRequest(url, 'auto', samplePayload);
    const parsed = JSON.parse(req.body);
    expect(parsed.username).toBe('SpoolmanSync');
    expect(parsed.embeds[0].title).toBe(samplePayload.title);
    expect(parsed.embeds[0].description).toBe(samplePayload.message);
    expect(parsed.embeds[0].color).toBe(0xef4444);
  });

  it('auto-detects ntfy.sh and strips newlines from Title header', () => {
    const url = 'https://ntfy.sh/my-printers';
    expect(resolveWebhookFormat(url, 'auto')).toBe('ntfy');
    const req = buildWebhookRequest(url, 'auto', {
      ...samplePayload,
      title: 'Line 1\r\nInjected: bad',
    });
    expect(req.headers.Title).toBe('Line 1 Injected: bad');
    expect(req.headers.Priority).toBe('5');
    expect(req.body).toBe(samplePayload.message);
  });

  it('respects explicit ntfy format on self-hosted URLs', () => {
    const url = 'https://alerts.home.lan/spoolmansync';
    expect(resolveWebhookFormat(url, 'auto')).toBe('json');
    expect(resolveWebhookFormat(url, 'ntfy')).toBe('ntfy');
  });

  it('builds structured JSON payload for generic webhooks', () => {
    const url = 'https://hooks.example.com/spool';
    const req = buildWebhookRequest(url, 'auto', samplePayload);
    const parsed = JSON.parse(req.body);
    expect(parsed.source).toBe('spoolmansync');
    expect(parsed.category).toBe('runout_warning');
    expect(parsed.severity).toBe('urgent');
    expect(parsed.details).toEqual({ spoolId: 7 });
  });

  it('strips control chars and RFC 2047 UTF-8 Base64-encodes non-ASCII ntfy Title headers', () => {
    const url = 'https://ntfy.sh/my-printers';
    const unicodeTitle = 'High Humidity: \u6253\u5370\u673a \u{1F525}\x00\x1f\x7fTest';
    const req = buildWebhookRequest(url, 'auto', {
      ...samplePayload,
      title: unicodeTitle,
    });
    expect(req.headers.Title).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    // Must be accepted by Node/Undici Headers without ByteString TypeError
    expect(() => new Headers(req.headers)).not.toThrow();
    const b64 = req.headers.Title.slice('=?UTF-8?B?'.length, -'?='.length);
    expect(Buffer.from(b64, 'base64').toString('utf8')).toBe('High Humidity: \u6253\u5370\u673a \u{1F525} Test');
  });

  it('truncates Discord embed title to 256 chars and description to 4096 chars', () => {
    const url = 'https://discord.com/api/webhooks/12345/abcdef';
    const req = buildWebhookRequest(url, 'auto', {
      ...samplePayload,
      title: 'T'.repeat(400),
      message: 'M'.repeat(5000),
    });
    const parsed = JSON.parse(req.body);
    expect(parsed.embeds[0].title).toHaveLength(256);
    expect(parsed.embeds[0].description).toHaveLength(4096);
  });
});

describe('dispatchNotification', () => {
  it('delivers to HA persistent, HA notify targets, and webhook independently', async () => {
    const callService = vi.fn().mockResolvedValue(undefined);
    const fetchFn = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const config: NotificationConfig = {
      haPersistent: true,
      haNotifyTargets: ['mobile_app_pixel', 'mobile_app_ipad'],
      webhookUrl: 'https://ntfy.sh/spoolmansync',
      webhookFormat: 'auto',
    };

    const results = await dispatchNotification(samplePayload, {
      getConfig: async () => config,
      getHAClient: async () => ({ callService } as unknown as HomeAssistantClient),
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(results).toEqual([
      { channel: 'ha:persistent', ok: true },
      { channel: 'ha:notify.mobile_app_pixel', ok: true },
      { channel: 'ha:notify.mobile_app_ipad', ok: true },
      { channel: 'webhook', ok: true },
    ]);
    expect(callService).toHaveBeenCalledTimes(3);
    expect(callService).toHaveBeenCalledWith('persistent_notification', 'create', {
      title: samplePayload.title,
      message: samplePayload.message,
      notification_id: samplePayload.id,
    });
    expect(callService).toHaveBeenCalledWith('notify', 'mobile_app_pixel', {
      title: samplePayload.title,
      message: samplePayload.message,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('still delivers webhook when Home Assistant is disconnected', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const results = await dispatchNotification(samplePayload, {
      getConfig: async () => ({
        haPersistent: true,
        haNotifyTargets: ['mobile_app_pixel'],
        webhookUrl: 'https://discord.com/api/webhooks/1/2',
        webhookFormat: 'auto',
      }),
      getHAClient: async () => null,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(results.find((r) => r.channel === 'webhook')?.ok).toBe(true);
    expect(results.find((r) => r.channel === 'ha:persistent')?.ok).toBe(false);
    expect(results.find((r) => r.channel === 'ha:notify.mobile_app_pixel')?.ok).toBe(false);
  });

  it('reports non-2xx webhook failures without throwing and cancels response body', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const fakeRes = { ok: false, status: 500, type: 'basic', body: { cancel } } as unknown as Response;
    const fetchFn = vi.fn().mockResolvedValue(fakeRes);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const results = await dispatchNotification(samplePayload, {
        getConfig: async () => ({
          haPersistent: false,
          haNotifyTargets: [],
          webhookUrl: 'https://hooks.example.com/secret-token-xyz',
          webhookFormat: 'json',
        }),
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      expect(results).toEqual([{ channel: 'webhook', ok: false, error: 'Webhook returned HTTP 500' }]);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0].join(' ')).not.toContain('secret-token-xyz');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('passes redirect: manual, rejects 3xx redirects, and cancels response body', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const fakeRes = { ok: false, status: 302, type: 'basic', body: { cancel } } as unknown as Response;
    const fetchFn = vi.fn().mockResolvedValue(fakeRes);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const results = await dispatchNotification(samplePayload, {
        getConfig: async () => ({
          haPersistent: false,
          haNotifyTargets: [],
          webhookUrl: 'https://hooks.example.com/redirect',
          webhookFormat: 'json',
        }),
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      expect(fetchFn).toHaveBeenCalledWith(
        'https://hooks.example.com/redirect',
        expect.objectContaining({ redirect: 'manual' })
      );
      expect(results).toEqual([{ channel: 'webhook', ok: false, error: 'Webhook returned redirect (HTTP 302)' }]);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('delivers external webhook concurrently without waiting for a slow HA server', async () => {
    const order: string[] = [];
    let releaseHA!: () => void;
    const haGate = new Promise<void>((resolve) => { releaseHA = resolve; });

    const callService = vi.fn().mockImplementation(async () => {
      await haGate;
      order.push('ha');
    });
    const fetchFn = vi.fn().mockImplementation(async () => {
      order.push('webhook');
      releaseHA();
      return new Response('ok', { status: 200 });
    });

    const results = await dispatchNotification(samplePayload, {
      getConfig: async () => ({
        haPersistent: true,
        haNotifyTargets: [],
        webhookUrl: 'https://ntfy.sh/spoolmansync',
        webhookFormat: 'auto',
      }),
      getHAClient: async () => ({ callService } as unknown as HomeAssistantClient),
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(order).toEqual(['webhook', 'ha']);
    expect(results).toEqual([
      { channel: 'ha:persistent', ok: true },
      { channel: 'webhook', ok: true },
    ]);
  });

  it('refuses disallowed loopback webhook URLs during dispatch without calling fetch', async () => {
    const fetchFn = vi.fn();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const results = await dispatchNotification(samplePayload, {
        getConfig: async () => ({
          haPersistent: false,
          haNotifyTargets: [],
          webhookUrl: 'http://127.0.0.1:8123/internal',
          webhookFormat: 'json',
        }),
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      expect(fetchFn).not.toHaveBeenCalled();
      expect(results).toEqual([{ channel: 'webhook', ok: false, error: 'Invalid or disallowed webhook URL' }]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('redacts secret webhook URLs from thrown fetch errors in returned DeliveryChannelResult', async () => {
    const secretUrl = 'https://discord.com/api/webhooks/12345/super-secret-token?thread_id=99';
    const fetchFn = vi.fn().mockRejectedValue(new Error(`POST ${secretUrl} failed: ECONNRESET`));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const results = await dispatchNotification(samplePayload, {
        getConfig: async () => ({
          haPersistent: false,
          haNotifyTargets: [],
          webhookUrl: secretUrl,
          webhookFormat: 'auto',
        }),
        fetchFn: fetchFn as unknown as typeof fetch,
      });
      expect(results).toHaveLength(1);
      expect(results[0].ok).toBe(false);
      expect(results[0].error).toBe('POST [redacted] failed: ECONNRESET');
      expect(results[0].error).not.toContain('super-secret-token');
      expect(redactUrlInMessage('request to http://ntfy.example/secret-topic timed out')).toBe(
        'request to [redacted] timed out'
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('/api/notifications route masking & validation', () => {
  beforeEach(async () => {
    await prisma.settings.deleteMany();
    await prisma.hAConnection.deleteMany();
  });

  it('masks saved webhookUrl on GET and preserves it on unrelated POST saves', async () => {
    await saveNotificationConfig({
      haPersistent: true,
      haNotifyTargets: ['mobile_app_phone'],
      webhookUrl: 'https://discord.com/api/webhooks/12345/super-secret-token',
      webhookFormat: 'auto',
    });

    const getRes = await getNotificationsRoute();
    const getBody = await getRes.json();
    expect(getBody.config).toEqual({
      haPersistent: true,
      haNotifyTargets: ['mobile_app_phone'],
      webhookUrl: '',
      webhookUrlMasked: 'https://discord.com/...',
      hasWebhookUrl: true,
      webhookFormat: 'auto',
    });
    expect(JSON.stringify(getBody)).not.toContain('super-secret-token');

    // Unrelated save with blank webhookUrl must preserve saved URL
    const saveRes = await postNotificationsRoute(
      new NextRequest('http://localhost/api/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          haPersistent: false,
          haNotifyTargets: ['mobile_app_phone'],
          webhookUrl: '',
          webhookFormat: 'discord',
        }),
      })
    );
    expect(saveRes.status).toBe(200);
    const saveBody = await saveRes.json();
    expect(saveBody.config.hasWebhookUrl).toBe(true);
    expect(saveBody.config.webhookUrl).toBe('');
    expect(saveBody.config.webhookUrlMasked).toBe('https://discord.com/...');
    expect((await getNotificationConfig()).webhookUrl).toBe(
      'https://discord.com/api/webhooks/12345/super-secret-token'
    );

    // Explicit clear removes the saved URL
    const clearRes = await postNotificationsRoute(
      new NextRequest('http://localhost/api/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          haPersistent: true,
          haNotifyTargets: [],
          clearWebhookUrl: true,
          webhookFormat: 'auto',
        }),
      })
    );
    expect(clearRes.status).toBe(200);
    const clearBody = await clearRes.json();
    expect(clearBody.config.hasWebhookUrl).toBe(false);
    expect(clearBody.config.webhookUrlMasked).toBe('');
    expect((await getNotificationConfig()).webhookUrl).toBe('');
  });

  it('rejects malformed JSON, non-object bodies, and disallowed webhook URLs with 400', async () => {
    const badJson = await postNotificationsRoute(
      new NextRequest('http://localhost/api/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid',
      })
    );
    expect(badJson.status).toBe(400);

    const arrRes = await postNotificationsRoute(
      new NextRequest('http://localhost/api/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '[]',
      })
    );
    expect(arrRes.status).toBe(400);

    const ssrfRes = await postNotificationsRoute(
      new NextRequest('http://localhost/api/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhookUrl: 'http://127.0.0.1:8123/api' }),
      })
    );
    expect(ssrfRes.status).toBe(400);
  });

  it('returns masked config in action=test responses', async () => {
    await saveNotificationConfig({
      haPersistent: false,
      haNotifyTargets: [],
      webhookUrl: 'https://ntfy.sh/secret-topic-999',
      webhookFormat: 'ntfy',
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 })) as unknown as typeof fetch;
    try {
      const res = await postNotificationsRoute(
        new NextRequest('http://localhost/api/notifications', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'test' }),
        })
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.config).toMatchObject({
        webhookUrl: '',
        webhookUrlMasked: 'https://ntfy.sh/...',
        hasWebhookUrl: true,
        webhookFormat: 'ntfy',
      });
      expect(JSON.stringify(body)).not.toContain('secret-topic-999');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('never leaks the saved webhook URL in action=test error results when fetch throws', async () => {
    const secretUrl = 'https://ntfy.sh/secret-topic-999?auth=tk_private';
    await saveNotificationConfig({
      haPersistent: false,
      haNotifyTargets: [],
      webhookUrl: secretUrl,
      webhookFormat: 'ntfy',
    });

    const origFetch = globalThis.fetch;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    globalThis.fetch = vi.fn().mockRejectedValue(
      new Error(`request to ${secretUrl} failed: getaddrinfo ENOTFOUND`)
    ) as unknown as typeof fetch;
    try {
      const res = await postNotificationsRoute(
        new NextRequest('http://localhost/api/notifications', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'test' }),
        })
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toEqual([
        { channel: 'webhook', ok: false, error: 'request to [redacted] failed: getaddrinfo ENOTFOUND' },
      ]);
      expect(JSON.stringify(body)).not.toContain('secret-topic-999');
      expect(JSON.stringify(body)).not.toContain('tk_private');
    } finally {
      globalThis.fetch = origFetch;
      warnSpy.mockRestore();
    }
  });
});
