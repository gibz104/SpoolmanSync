import { NextRequest, NextResponse } from 'next/server';
import { HomeAssistantClient } from '@/lib/api/homeassistant';
import { validateStartDrying } from '@/lib/ams-drying';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, SPOOL_UPDATED } from '@/lib/events';
import { isPathSegment, parseJsonObject } from '@/lib/url-safety';

const BUSY_PRINTER_STATES = new Set([
  'running',
  'printing',
  'prepare',
  'preparing',
  'pause',
  'paused',
  'slicing',
  'init',
]);
const OFFLINE_PRINTER_STATES = new Set(['unavailable', 'unknown', 'offline']);

/**
 * Extract a concise validation message from Home Assistant's HTTP 400/422 JSON
 * response (`ServiceValidationError` -> `{"message": "..."}`), avoiding raw HTML
 * or internal error details.
 */
function extractHAValidationMessage(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const match = error.message.match(/^HA API error: (400|422) - ([\s\S]+)$/);
  if (!match) return null;
  const rawBody = match[2].trim();
  if (!rawBody.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(rawBody) as { message?: unknown };
    if (typeof parsed.message === 'string') {
      const cleaned = parsed.message.replace(/\s+/g, ' ').trim();
      if (cleaned) return cleaned.slice(0, 200);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * POST /api/printers/drying
 * Start or stop Bambu Lab AMS filament drying via `bambu_lab.start_filament_drying`
 * or `bambu_lab.stop_filament_drying` (AMS 2 Pro, AMS HT, AMS 3H).
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { action, deviceId, temp, duration, rotateTray } = parsed.data;

    if (action !== 'start' && action !== 'stop') {
      return NextResponse.json({ error: 'action must be "start" or "stop"' }, { status: 400 });
    }
    if (typeof deviceId !== 'string' || !deviceId.trim() || !isPathSegment(deviceId.trim())) {
      return NextResponse.json({ error: 'A valid deviceId is required' }, { status: 400 });
    }
    const cleanDeviceId = deviceId.trim();

    const haClient = await HomeAssistantClient.fromConnection();
    if (!haClient) {
      return NextResponse.json({ error: 'Home Assistant not configured' }, { status: 400 });
    }

    const printers = await haClient.discoverPrinters();
    let matchedPrinter: (typeof printers)[number] | undefined;
    let matchedAms: (typeof printers)[number]['ams_units'][number] | undefined;

    for (const printer of printers) {
      if (printer.brand !== 'bambu_lab') continue;
      const found = printer.ams_units.find((a) => a.device_id === cleanDeviceId);
      if (found) {
        matchedPrinter = printer;
        matchedAms = found;
        break;
      }
    }

    if (!matchedPrinter || !matchedAms) {
      return NextResponse.json({ error: 'AMS unit not found in Home Assistant' }, { status: 404 });
    }
    if (!matchedAms.can_dry) {
      return NextResponse.json({ error: `${matchedAms.name} does not support built-in filament drying` }, { status: 400 });
    }

    if (action === 'stop') {
      await haClient.callService('bambu_lab', 'stop_filament_drying', {
        device_id: matchedAms.device_id,
      });
      await createActivityLog({
        type: 'ams_drying',
        message: `Stopped filament drying on ${matchedPrinter.name}, ${matchedAms.name}`,
        details: { deviceId: matchedAms.device_id, printer: matchedPrinter.name, ams: matchedAms.name, action: 'stop' },
      });
      spoolEvents.emit(SPOOL_UPDATED, {
        type: 'refresh',
        timestamp: Date.now(),
      });
      return NextResponse.json({ success: true, action: 'stop' });
    }

    const printerState = (matchedPrinter.state || '').trim().toLowerCase();
    if (OFFLINE_PRINTER_STATES.has(printerState)) {
      return NextResponse.json({ error: 'Printer is offline or unavailable. Start drying when connected.' }, { status: 400 });
    }
    if (BUSY_PRINTER_STATES.has(printerState)) {
      return NextResponse.json({ error: 'Printer is busy. Start drying when idle.' }, { status: 400 });
    }

    const validated = validateStartDrying({
      deviceId: matchedAms.device_id,
      temp,
      duration,
      rotateTray,
      maxHardwareTemp: matchedAms.max_drying_temp ?? 65,
    });
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 });
    }

    await haClient.callService(
      'bambu_lab',
      'start_filament_drying',
      validated.payload as unknown as Record<string, unknown>
    );
    await createActivityLog({
      type: 'ams_drying',
      message: `Started drying on ${matchedPrinter.name}, ${matchedAms.name} (${validated.payload.temp}C for ${validated.payload.duration}h)`,
      details: { ...validated.payload, printer: matchedPrinter.name, ams: matchedAms.name, action: 'start' },
    });

    spoolEvents.emit(SPOOL_UPDATED, {
      type: 'refresh',
      timestamp: Date.now(),
    });

    return NextResponse.json({ success: true, action: 'start', payload: validated.payload });
  } catch (error) {
    console.error('Error controlling AMS drying:', error);
    const haValidationMsg = extractHAValidationMessage(error);
    if (haValidationMsg) {
      return NextResponse.json({ error: haValidationMsg }, { status: 400 });
    }
    const raw = error instanceof Error ? error.message : '';
    const msg = raw.includes('HA API error: 400') || raw.includes('HA API error: 500')
      ? 'Printer rejected the drying command. Check ha-bambulab version and LAN/Developer Mode.'
      : 'Failed to send drying command';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
