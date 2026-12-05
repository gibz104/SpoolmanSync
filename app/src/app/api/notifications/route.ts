import { NextRequest, NextResponse } from 'next/server';
import { HomeAssistantClient } from '@/lib/api/homeassistant';
import {
  getNotificationConfig,
  saveNotificationConfig,
  normalizeNotificationConfig,
  dispatchNotification,
  type NotificationConfig,
} from '@/lib/notifications';
import { maskWebhookUrl, parseJsonObject, parseWebhookUrl } from '@/lib/url-safety';

function toPublicConfig(config: NotificationConfig) {
  return {
    haPersistent: config.haPersistent,
    haNotifyTargets: config.haNotifyTargets,
    webhookUrl: '',
    webhookUrlMasked: maskWebhookUrl(config.webhookUrl),
    hasWebhookUrl: Boolean(config.webhookUrl),
    webhookFormat: config.webhookFormat,
  };
}

export async function GET() {
  try {
    const config = await getNotificationConfig();
    let haNotifyServices: string[] = [];
    try {
      const ha = await HomeAssistantClient.fromConnection();
      if (ha) {
        haNotifyServices = await ha.getNotifyServices();
      }
    } catch (err) {
      console.warn('Could not fetch Home Assistant notify services:', err);
    }

    return NextResponse.json({ config: toPublicConfig(config), haNotifyServices });
  } catch (error) {
    console.error('Failed to get notification settings:', error);
    return NextResponse.json({ error: 'Failed to get notification settings' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const body = parsed.data;

    if (body.action === 'test') {
      const results = await dispatchNotification({
        id: 'spoolmansync_test_notification',
        title: 'SpoolmanSync Test Notification',
        message: 'Test notification from SpoolmanSync. Low stock, runout, and humidity alerts will be sent here.',
        severity: 'info',
        category: 'test',
      });
      const config = await getNotificationConfig();
      return NextResponse.json({ success: true, results, config: toPublicConfig(config) });
    }

    const existing = await getNotificationConfig();
    const wantsClear = body.clearWebhookUrl === true
      || (body.webhookUrlChanged === true && (typeof body.webhookUrl !== 'string' || !body.webhookUrl.trim()));

    let webhookUrl: string;
    if (wantsClear) {
      webhookUrl = '';
    } else if (typeof body.webhookUrl === 'string' && body.webhookUrl.trim()) {
      if (!parseWebhookUrl(body.webhookUrl)) {
        return NextResponse.json(
          { error: 'Webhook URL must be a valid external http:// or https:// URL without credentials or fragments' },
          { status: 400 }
        );
      }
      webhookUrl = body.webhookUrl;
    } else if (body.webhookUrl !== undefined && body.webhookUrl !== null && typeof body.webhookUrl !== 'string') {
      return NextResponse.json({ error: 'Webhook URL must be a string' }, { status: 400 });
    } else {
      webhookUrl = existing.webhookUrl;
    }

    const { config, error } = normalizeNotificationConfig({ ...body, webhookUrl });
    if (error) {
      return NextResponse.json({ error }, { status: 400 });
    }

    await saveNotificationConfig(config);
    return NextResponse.json({ success: true, config: toPublicConfig(config) });
  } catch (error) {
    console.error('Failed to save notification settings:', error);
    return NextResponse.json({ error: 'Failed to save notification settings' }, { status: 500 });
  }
}
