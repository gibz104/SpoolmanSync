import { NextRequest, NextResponse } from 'next/server';
import { HomeAssistantClient } from '@/lib/api/homeassistant';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, SPOOL_UPDATED } from '@/lib/events';
import { parseJsonObject } from '@/lib/url-safety';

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
 * POST /api/printers/read-rfid
 * Trigger Home Assistant's `bambu_lab.read_rfid` service for a Bambu Lab AMS tray
 * so the AMS re-scans the spool's RFID tag.
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { trayId } = parsed.data;
    if (typeof trayId !== 'string' || !trayId.trim()) {
      return NextResponse.json({ error: 'trayId is required' }, { status: 400 });
    }
    const normalizedTrayId = trayId.trim();

    const haClient = await HomeAssistantClient.fromConnection();
    if (!haClient) {
      return NextResponse.json({ error: 'Home Assistant not configured' }, { status: 400 });
    }

    const printers = await haClient.discoverPrinters();
    for (const printer of printers) {
      for (const ams of printer.ams_units) {
        const tray = ams.trays.find(
          (t) => (t.unique_id || t.entity_id) === normalizedTrayId || t.entity_id === normalizedTrayId
        );
        if (!tray) continue;

        if (printer.brand !== 'bambu_lab' || printer.is_virtual) {
          return NextResponse.json(
            { error: 'RFID re-read is only supported on Bambu Lab AMS trays' },
            { status: 400 }
          );
        }
        if (!tray.entity_id || !tray.entity_id.startsWith('sensor.')) {
          return NextResponse.json(
            { error: 'Tray has no Home Assistant entity' },
            { status: 400 }
          );
        }

        const printerState = (printer.state || '').trim().toLowerCase();
        if (OFFLINE_PRINTER_STATES.has(printerState)) {
          return NextResponse.json(
            { error: 'Printer is offline or unavailable. Try again when connected.' },
            { status: 400 }
          );
        }
        if (BUSY_PRINTER_STATES.has(printerState)) {
          return NextResponse.json(
            { error: 'Printer is busy. Re-read RFID when the printer is idle.' },
            { status: 400 }
          );
        }

        await haClient.callService('bambu_lab', 'read_rfid', {
          entity_id: tray.entity_id,
        });

        try {
          await createActivityLog({
            type: 'bambu_rfid_read',
            message: `Requested RFID re-read on ${printer.name}, ${ams.name} Tray ${tray.tray_number}`,
            details: {
              printer: printer.name,
              ams: ams.name,
              trayNumber: tray.tray_number,
              entityId: tray.entity_id,
              trayId: normalizedTrayId,
            },
          });
        } catch (logErr) {
          console.warn('Could not log RFID re-read activity:', logErr);
        }

        spoolEvents.emit(SPOOL_UPDATED, {
          type: 'refresh',
          trayId: normalizedTrayId,
          timestamp: Date.now(),
        });

        return NextResponse.json({
          success: true,
          entityId: tray.entity_id,
          trayLabel: `${ams.name} Tray ${tray.tray_number}`,
        });
      }

      const ext = printer.external_spools.find(
        (t) => (t.unique_id || t.entity_id) === normalizedTrayId || t.entity_id === normalizedTrayId
      );
      if (ext) {
        return NextResponse.json(
          { error: 'External spools do not have an AMS RFID reader' },
          { status: 400 }
        );
      }
    }

    return NextResponse.json({ error: 'Tray not found in Home Assistant' }, { status: 404 });
  } catch (error) {
    console.error('Error requesting Bambu RFID re-read:', error);
    const haValidationMsg = extractHAValidationMessage(error);
    if (haValidationMsg) {
      return NextResponse.json({ error: haValidationMsg }, { status: 400 });
    }
    const raw = error instanceof Error ? error.message : '';
    const msg = raw.includes('HA API error: 400') || raw.includes('HA API error: 500')
      ? 'Printer rejected the RFID re-read command. Check ha-bambulab version and LAN/Developer Mode.'
      : 'Failed to request RFID re-read';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
