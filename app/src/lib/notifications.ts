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
import { isPathSegment, parseServiceUrl } from '@/lib/url-safety';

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

/** Parse and sanitize an untrusted NotificationConfig payload. */
export function normalizeNotificationConfig(raw: unknown): { config: NotificationConfig; error?: string } {
  if (!raw || typeof raw !== 'object') {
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
      .map((t) => t.trim().replace(/^notify\./, ''))
      .filter((t) => t.length > 0 && isPathSegment(t))
  )];

  const rawUrl = typeof obj.webhookUrl === 'string' ? obj.webhookUrl.trim() : '';
  let webhookUrl = '';
  if (rawUrl) {
    const parsed = parseServiceUrl(rawUrl);
    if (!parsed) {
      return {
        config: { ...DEFAULT_NOTIFICATION_CONFIG },
        error: 'Webhook URL must start with http:// or https://',
      };
    }
    webhookUrl = parsed;
  }

  const rawFormat = typeof obj.webhookFormat === 'string' ? obj.webhookFormat : 'auto';
  const webhookFormat: WebhookFormat = VALID_FORMATS.has(rawFormat as WebhookFormat)
    ? (rawFormat as WebhookFormat)
    : 'auto';

  return {
    config: { haPersistent, haNotifyTargets, webhookUrl, webhookFormat },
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
            title: payload.title,
            description: payload.message,
            color: DISCORD_COLORS[severity],
            timestamp: new Date().toISOString(),
          },
        ],
      }),
    };
  }

  if (effective === 'ntfy') {
    // Strip CR/LF from header values so untrusted filament/job names cannot inject headers.
    const cleanTitle = payload.title.replace(/[\r\n]+/g, ' ').slice(0, 200);
    return {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: cleanTitle,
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
 * Send a notification to every configured channel.
 * Failures on one channel never prevent delivery to the others.
 */
export async function dispatchNotification(
  payload: NotificationPayload,
  deps: NotificationDeps = {}
): Promise<DeliveryChannelResult[]> {
  const config = await (deps.getConfig ?? getNotificationConfig)();
  const results: DeliveryChannelResult[] = [];
  const needHA = config.haPersistent || config.haNotifyTargets.length > 0;
  let ha: HomeAssistantClient | null = null;

  if (needHA) {
    try {
      ha = await (deps.getHAClient ?? (() => HomeAssistantClient.fromConnection()))();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Home Assistant unavailable';
      if (config.haPersistent) results.push({ channel: 'ha:persistent', ok: false, error: msg });
      for (const target of config.haNotifyTargets) {
        results.push({ channel: `ha:notify.${target}`, ok: false, error: msg });
      }
    }
  }

  if (config.haPersistent && ha) {
    try {
      await ha.callService('persistent_notification', 'create', {
        title: payload.title,
        message: payload.message,
        notification_id: payload.id,
      });
      results.push({ channel: 'ha:persistent', ok: true });
    } catch (err) {
      results.push({
        channel: 'ha:persistent',
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to create HA persistent notification',
      });
    }
  } else if (config.haPersistent && !ha && results.length === 0) {
    results.push({ channel: 'ha:persistent', ok: false, error: 'Home Assistant not connected' });
  }

  for (const target of config.haNotifyTargets) {
    if (!ha) {
      if (!results.some((r) => r.channel === `ha:notify.${target}`)) {
        results.push({ channel: `ha:notify.${target}`, ok: false, error: 'Home Assistant not connected' });
      }
      continue;
    }
    try {
      await ha.callService('notify', target, {
        title: payload.title,
        message: payload.message,
      });
      results.push({ channel: `ha:notify.${target}`, ok: true });
    } catch (err) {
      results.push({
        channel: `ha:notify.${target}`,
        ok: false,
        error: err instanceof Error ? err.message : `Failed to call notify.${target}`,
      });
    }
  }

  if (config.webhookUrl) {
    const fetchImpl = deps.fetchFn ?? fetch;
    const req = buildWebhookRequest(config.webhookUrl, config.webhookFormat, payload);
    try {
      const res = await fetchImpl(config.webhookUrl, {
        method: 'POST',
        headers: req.headers,
        body: req.body,
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
      if (!res.ok) {
        results.push({
          channel: 'webhook',
          ok: false,
          error: `Webhook returned HTTP ${res.status}`,
        });
      } else {
        results.push({ channel: 'webhook', ok: true });
      }
    } catch (err) {
      results.push({
        channel: 'webhook',
        ok: false,
        error: err instanceof Error ? err.message : 'Webhook request failed',
      });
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
