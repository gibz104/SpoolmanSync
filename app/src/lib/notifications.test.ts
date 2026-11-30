import { describe, it, expect, vi } from 'vitest';
import {
  normalizeNotificationConfig,
  resolveWebhookFormat,
  buildWebhookRequest,
  dispatchNotification,
  type NotificationConfig,
  type NotificationPayload,
} from './notifications';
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

  it('reports non-2xx webhook failures without throwing', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('bad', { status: 500 }));
    const results = await dispatchNotification(samplePayload, {
      getConfig: async () => ({
        haPersistent: false,
        haNotifyTargets: [],
        webhookUrl: 'https://hooks.example.com/fail',
        webhookFormat: 'json',
      }),
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(results).toEqual([{ channel: 'webhook', ok: false, error: 'Webhook returned HTTP 500' }]);
  });
});
