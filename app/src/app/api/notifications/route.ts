import { NextRequest, NextResponse } from 'next/server';
import { HomeAssistantClient } from '@/lib/api/homeassistant';
import {
  getNotificationConfig,
  saveNotificationConfig,
  normalizeNotificationConfig,
  dispatchNotification,
} from '@/lib/notifications';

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

    return NextResponse.json({ config, haNotifyServices });
  } catch (error) {
    console.error('Failed to get notification settings:', error);
    return NextResponse.json({ error: 'Failed to get notification settings' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();

    if (body.action === 'test') {
      const results = await dispatchNotification({
        id: 'spoolmansync_test_notification',
        title: 'SpoolmanSync Test Notification',
        message: 'Notifications are working! You will receive alerts here for low filament, runout risks, and high humidity.',
        severity: 'info',
        category: 'test',
      });
      return NextResponse.json({ success: true, results });
    }

    const { config, error } = normalizeNotificationConfig(body);
    if (error) {
      return NextResponse.json({ error }, { status: 400 });
    }

    await saveNotificationConfig(config);
    return NextResponse.json({ success: true, config });
  } catch (error) {
    console.error('Failed to save notification settings:', error);
    return NextResponse.json({ error: 'Failed to save notification settings' }, { status: 500 });
  }
}
