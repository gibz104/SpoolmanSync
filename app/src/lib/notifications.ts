/**
 * Shared notification delivery across Home Assistant persistent notifications,
 * Home Assistant `notify.*` services (mobile app, etc.), and optional external
 * webhooks (Discord, ntfy, or generic JSON).
 *
 * Used by Low Filament Alerts, Pre-Print Runout Guard, and High Humidity Alerts
 * so users configure notification channels once in Settings.
 */
import prisma from '@/lib/db';
import { HomeAssistantClient } from '@/lib/api/homeassistant';
import { parseWebhookUrl, trimTrailingSlashes } from '@/lib/url-safety';

export type WebhookFormat = 'auto' | 'discord' | 'ntfy' | 'json';
export type NotificationSeverity = 'info' | 'warning' | 'urgent';

export interface NotificationConfig {
  /** Home Assistant sidebar bell (`persistent_notification.create`). */
  haPersistent: boolean;
  /** Home Assistant `notify.<target>` service names (e.g. `mobile_app_phone`). */
  haNotifyTargets: string[];
  /** Optional external webhook URL (Discord, ntfy, or generic JSON endpoint). */
  webhookUrl: string;
  /** Payload format for `webhookUrl`. `auto` detects Discord and ntfy.sh. */
  webhookFormat: WebhookFormat;
}

export interface NotificationPayload {
  /** Stable identifier for HA persistent notifications (enables later dismissal). */
  id: string;
  title: string;
  message: string;
  severity?: NotificationSeverity;
  /** Event category included in JSON webhooks (e.g. `low_filament`, `runout_warning`, `high_humidity`). */
  category: 'low_filament' | 'runout_warning' | 'high_humidity' | 'test';
  details?: Record<string, unknown>;
}

export interface DeliveryChannelResult {
  channel: string;
  ok: boolean;
  error?: string;
}

export const NOTIFICATION_CONFIG_KEY = 'notification_config';

export const DEFAULT_NOTIFICATION_CONFIG: NotificationConfig = {
  haPersistent: true,
  haNotifyTargets: [],
  webhookUrl: '',
  webhookFormat: 'auto',
};

const WEBHOOK_TIMEOUT_MS = 10_000;
const VALID_FORMATS = new Set<WebhookFormat>(['auto', 'discord', 'ntfy', 'json']);
const MAX_HA_NOTIFY_TARGETS = 20;
const HA_NOTIFY_TARGET_RE = /^[a-z0-9_]+$/;
const DISALLOWED_HA_NOTIFY_TARGETS = new Set(['persistent_notification', 'send_message']);
const DISCORD_MAX_TITLE = 256;
const DISCORD_MAX_DESCRIPTION = 4096;

/** Redact any http(s) URL in an error message before returning or logging it. */
export function redactUrlInMessage(message: string): string {
  return message.replace(/https?:\/\/\S+/gi, '[redacted]');
}

/** Parse and sanitize an untrusted NotificationConfig payload. */
export function normalizeNotificationConfig(raw: unknown): { config: NotificationConfig; error?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config: { ...DEFAULT_NOTIFICATION_CONFIG } };
  }
  const obj = raw as Record<string, unknown>;

  const haPersistent = typeof obj.haPersistent === 'boolean'
    ? obj.haPersistent
    : DEFAULT_NOTIFICATION_CONFIG.haPersistent;

  const rawTargets = Array.isArray(obj.haNotifyTargets) ? obj.haNotifyTargets : [];
  const haNotifyTargets = [...new Set(
    rawTargets
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.trim().toLowerCase().replace(/^notify\./, ''))
      .filter((t) => HA_NOTIFY_TARGET_RE.test(t) && !DISALLOWED_HA_NOTIFY_TARGETS.has(t))
  )].slice(0, MAX_HA_NOTIFY_TARGETS);

  const rawUrl = typeof obj.webhookUrl === 'string' ? obj.webhookUrl.trim() : '';
  let webhookUrl = '';
  let error: string | undefined;
  if (rawUrl) {
    const parsed = parseWebhookUrl(rawUrl);
    if (!parsed) {
      error = 'Webhook URL must be a valid external http:// or https:// URL without credentials or fragments';
    } else {
      webhookUrl = parsed.includes('?') ? parsed : trimTrailingSlashes(parsed);
    }
  }

  const rawFormat = typeof obj.webhookFormat === 'string' ? obj.webhookFormat : 'auto';
  const webhookFormat: WebhookFormat = VALID_FORMATS.has(rawFormat as WebhookFormat)
    ? (rawFormat as WebhookFormat)
    : 'auto';

  return {
    config: { haPersistent, haNotifyTargets, webhookUrl, webhookFormat },
    ...(error ? { error } : {}),
  };
}

export async function getNotificationConfig(): Promise<NotificationConfig> {
  const setting = await prisma.settings.findUnique({ where: { key: NOTIFICATION_CONFIG_KEY } });
  if (!setting?.value) return { ...DEFAULT_NOTIFICATION_CONFIG };
  try {
    return normalizeNotificationConfig(JSON.parse(setting.value)).config;
  } catch {
    return { ...DEFAULT_NOTIFICATION_CONFIG };
  }
}

export async function saveNotificationConfig(config: NotificationConfig): Promise<void> {
  await prisma.settings.upsert({
    where: { key: NOTIFICATION_CONFIG_KEY },
    create: { key: NOTIFICATION_CONFIG_KEY, value: JSON.stringify(config) },
    update: { value: JSON.stringify(config) },
  });
}

/** Decide the effective webhook payload format from explicit choice or URL host. */
export function resolveWebhookFormat(url: string, format: WebhookFormat): Exclude<WebhookFormat, 'auto'> {
  if (format !== 'auto') return format;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (
      (host === 'discord.com' || host === 'discordapp.com' || host.endsWith('.discord.com')) &&
      parsed.pathname.includes('/api/webhooks/')
    ) {
      return 'discord';
    }
    if (host === 'ntfy.sh' || host.startsWith('ntfy.')) {
      return 'ntfy';
    }
  } catch {
    // Fall back to generic JSON.
  }
  return 'json';
}

const DISCORD_COLORS: Record<NotificationSeverity, number> = {
  info: 0x3b82f6,    // blue
  warning: 0xf59e0b, // amber
  urgent: 0xef4444,  // red
};

const NTFY_PRIORITIES: Record<NotificationSeverity, string> = {
  info: '3',
  warning: '4',
  urgent: '5',
};

/** Build the HTTP headers and body for a webhook notification. */
export function buildWebhookRequest(
  url: string,
  format: WebhookFormat,
  payload: NotificationPayload
): { headers: Record<string, string>; body: string } {
  const effective = resolveWebhookFormat(url, format);
  const severity: NotificationSeverity = payload.severity ?? 'warning';

  if (effective === 'discord') {
    return {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'SpoolmanSync',
        embeds: [
          {
            title: payload.title.slice(0, DISCORD_MAX_TITLE),
            description: payload.message.slice(0, DISCORD_MAX_DESCRIPTION),
            color: DISCORD_COLORS[severity],
            timestamp: new Date().toISOString(),
          },
        ],
      }),
    };
  }

  if (effective === 'ntfy') {
    // Strip control characters so untrusted filament/job names cannot inject headers,
    // and RFC 2047 UTF-8 Base64-encode whenever any character outside printable ASCII is present
    // (Node fetch rejects non-ByteString header values > U+00FF with TypeError).
    const cleanTitle = payload.title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);
    const titleHeader = /[^\x20-\x7e]/.test(cleanTitle)
      ? `=?UTF-8?B?${Buffer.from(cleanTitle, 'utf8').toString('base64')}?=`
      : cleanTitle;
    return {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: titleHeader,
        Priority: NTFY_PRIORITIES[severity],
      },
      body: payload.message,
    };
  }

  return {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source: 'spoolmansync',
      id: payload.id,
      category: payload.category,
      severity,
      title: payload.title,
      message: payload.message,
      details: payload.details ?? null,
      timestamp: new Date().toISOString(),
    }),
  };
}

export interface NotificationDeps {
  getConfig?: () => Promise<NotificationConfig>;
  getHAClient?: () => Promise<HomeAssistantClient | null>;
  fetchFn?: typeof fetch;
}

/**
 * Send a notification to every configured channel concurrently.
 * Failures or slowness on one channel never prevent or stall delivery to the others.
 */
export async function dispatchNotification(
  payload: NotificationPayload,
  deps: NotificationDeps = {}
): Promise<DeliveryChannelResult[]> {
  const config = await (deps.getConfig ?? getNotificationConfig)();
  const needHA = config.haPersistent || config.haNotifyTargets.length > 0;

  const deliverHA = async (): Promise<DeliveryChannelResult[]> => {
    if (!needHA) return [];
    let ha: HomeAssistantClient | null = null;
    try {
      ha = await (deps.getHAClient ?? (() => HomeAssistantClient.fromConnection()))();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Home Assistant unavailable';
      const failed: DeliveryChannelResult[] = [];
      if (config.haPersistent) failed.push({ channel: 'ha:persistent', ok: false, error: msg });
      for (const target of config.haNotifyTargets) {
        failed.push({ channel: `ha:notify.${target}`, ok: false, error: msg });
      }
      return failed;
    }

    if (!ha) {
      const failed: DeliveryChannelResult[] = [];
      if (config.haPersistent) {
        failed.push({ channel: 'ha:persistent', ok: false, error: 'Home Assistant not connected' });
      }
      for (const target of config.haNotifyTargets) {
        failed.push({ channel: `ha:notify.${target}`, ok: false, error: 'Home Assistant not connected' });
      }
      return failed;
    }

    const client = ha;
    const tasks: Array<Promise<DeliveryChannelResult>> = [];
    if (config.haPersistent) {
      tasks.push(
        client
          .callService('persistent_notification', 'create', {
            title: payload.title,
            message: payload.message,
            notification_id: payload.id,
          })
          .then(
            () => ({ channel: 'ha:persistent', ok: true }),
            (err) => ({
              channel: 'ha:persistent',
              ok: false,
              error: err instanceof Error ? err.message : 'Failed to create HA persistent notification',
            })
          )
      );
    }

    for (const target of config.haNotifyTargets) {
      tasks.push(
        client
          .callService('notify', target, {
            title: payload.title,
            message: payload.message,
          })
          .then(
            () => ({ channel: `ha:notify.${target}`, ok: true }),
            (err) => ({
              channel: `ha:notify.${target}`,
              ok: false,
              error: err instanceof Error ? err.message : `Failed to call notify.${target}`,
            })
          )
      );
    }

    const settled = await Promise.allSettled(tasks);
    return settled.map((entry, idx) =>
      entry.status === 'fulfilled'
        ? entry.value
        : {
            channel: idx === 0 && config.haPersistent ? 'ha:persistent' : 'ha:notify',
            ok: false,
            error: entry.reason instanceof Error ? entry.reason.message : 'Home Assistant notification failed',
          }
    );
  };

  const deliverWebhook = async (): Promise<DeliveryChannelResult[]> => {
    if (!config.webhookUrl) return [];
    const validatedUrl = parseWebhookUrl(config.webhookUrl);
    if (!validatedUrl) {
      return [{ channel: 'webhook', ok: false, error: 'Invalid or disallowed webhook URL' }];
    }
    const fetchImpl = deps.fetchFn ?? fetch;
    const req = buildWebhookRequest(validatedUrl, config.webhookFormat, payload);
    let res: Response | undefined;
    try {
      res = await fetchImpl(validatedUrl, {
        method: 'POST',
        headers: req.headers,
        body: req.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        return [{
          channel: 'webhook',
          ok: false,
          error: `Webhook returned redirect (HTTP ${res.status})`,
        }];
      }
      if (!res.ok) {
        return [{
          channel: 'webhook',
          ok: false,
          error: `Webhook returned HTTP ${res.status}`,
        }];
      }
      return [{ channel: 'webhook', ok: true }];
    } catch (err) {
      const raw = err instanceof Error ? err.message : 'Webhook request failed';
      return [{
        channel: 'webhook',
        ok: false,
        error: redactUrlInMessage(raw),
      }];
    } finally {
      await res?.body?.cancel().catch(() => {});
    }
  };

  const [haSettled, webhookSettled] = await Promise.allSettled([deliverHA(), deliverWebhook()]);
  const results: DeliveryChannelResult[] = [];
  if (haSettled.status === 'fulfilled') results.push(...haSettled.value);
  if (webhookSettled.status === 'fulfilled') results.push(...webhookSettled.value);

  for (const r of results) {
    if (!r.ok) {
      const safeError = redactUrlInMessage(r.error ?? 'Unknown error');
      console.warn(`[notifications] Delivery failed on ${r.channel}: ${safeError}`);
    }
  }

  return results;
}

/** Dismiss a Home Assistant persistent notification by its ID (best-effort). */
export async function dismissPersistentNotification(
  notificationId: string,
  deps: Pick<NotificationDeps, 'getHAClient'> = {}
): Promise<void> {
  try {
    const ha = await (deps.getHAClient ?? (() => HomeAssistantClient.fromConnection()))();
    if (!ha) return;
    await ha.callService('persistent_notification', 'dismiss', {
      notification_id: notificationId,
    });
  } catch (err) {
    console.error(`Failed to dismiss HA notification ${notificationId}:`, err);
  }
}
