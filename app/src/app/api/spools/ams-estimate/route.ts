import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { HomeAssistantClient } from '@/lib/api/homeassistant';
import { normalizeTag, parseExtraValue, SpoolmanClient } from '@/lib/api/spoolman';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, SPOOL_UPDATED } from '@/lib/events';
import { checkAndUpdateAlerts } from '@/lib/alerts';
import { isPositiveSafeInt, parseJsonObject } from '@/lib/url-safety';
import { isActivePrintState } from '@/lib/webhook-helpers';

export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { spoolId, trayId, trayUuid } = parsed.data;
    if (!isPositiveSafeInt(spoolId) || typeof trayId !== 'string' || !trayId.trim() ||
        typeof trayUuid !== 'string' || !trayUuid.trim()) {
      return NextResponse.json({ error: 'A spool ID, tray ID and Bambu spool serial are required' }, { status: 400 });
    }

    const [ha, connection] = await Promise.all([
      HomeAssistantClient.fromConnection(),
      prisma.spoolmanConnection.findFirst(),
    ]);
    if (!ha || !connection) {
      return NextResponse.json({ error: 'Home Assistant and Spoolman must be connected' }, { status: 400 });
    }

    const printers = await ha.discoverPrinters();
    let matchedPrinter: (typeof printers)[number] | undefined;
    let tray: (typeof printers)[number]['ams_units'][number]['trays'][number] | undefined;
    for (const printer of printers) {
      if (printer.brand !== 'bambu_lab') continue;
      const found = printer.ams_units
        .flatMap((ams) => ams.trays)
        .find((slot) => slot.unique_id === trayId || slot.entity_id === trayId);
      if (found) {
        matchedPrinter = printer;
        tray = found;
        break;
      }
    }
    if (!tray || !matchedPrinter) {
      return NextResponse.json({ error: 'AMS tray not found' }, { status: 404 });
    }
    if (isActivePrintState(matchedPrinter.state)) {
      return NextResponse.json(
        { error: 'Cannot apply AMS weight estimate while the printer is actively printing.' },
        { status: 409 },
      );
    }
    const estimate = tray.remaining_weight_g;
    if (estimate === undefined) {
      return NextResponse.json({ error: 'The AMS tray has no current weight estimate' }, { status: 409 });
    }
    const trayTag = normalizeTag(tray.tray_uuid);
    if (!trayTag || trayTag !== normalizeTag(trayUuid)) {
      return NextResponse.json({ error: 'The spool in the AMS tray changed. Refresh the dashboard and try again.' }, { status: 409 });
    }

    const client = new SpoolmanClient(connection.url);
    const current = await client.getSpool(spoolId);
    const assignment = parseExtraValue(current.extra?.active_tray);
    if (current.archived || (assignment !== tray.entity_id && assignment !== tray.unique_id)) {
      return NextResponse.json({ error: 'This spool is no longer assigned to the AMS tray' }, { status: 409 });
    }

    const spoolTag = normalizeTag(current.extra?.tag);
    if (spoolTag && spoolTag !== trayTag) {
      return NextResponse.json({ error: 'The AMS reports a different spool in this tray' }, { status: 409 });
    }
    if (current.remaining_weight === estimate) {
      return NextResponse.json({ success: true, spool: current });
    }

    const spool = await client.updateSpool(spoolId, { remaining_weight: estimate });
    const name = spool.filament.name || spool.filament.material;

    try {
      await createActivityLog({
        type: 'spool_measured',
        message: `Applied AMS estimate to spool #${spoolId} (${name}): ${estimate}g remaining`,
        details: { spoolId, trayId: tray.entity_id, remainingWeight: spool.remaining_weight, source: 'ams' },
      });
    } catch (error) {
      console.warn('Could not log AMS weight update:', error);
    }

    spoolEvents.emit(SPOOL_UPDATED, {
      type: 'measured',
      spoolId,
      spoolName: name,
      newWeight: spool.remaining_weight,
      timestamp: Date.now(),
    });
    void checkAndUpdateAlerts().catch((error) => console.error('Failed to update alerts after AMS estimate:', error));

    return NextResponse.json({ success: true, spool });
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    if (status === 404) {
      return NextResponse.json({ error: 'Spool not found in Spoolman' }, { status });
    }
    if (status === 400 || status === 422) {
      return NextResponse.json({ error: 'Spoolman rejected the estimate. Check the spool and filament weights.' }, { status });
    }
    console.error('Error applying AMS weight estimate:', error);
    return NextResponse.json({ error: 'Failed to apply the AMS estimate in Spoolman' }, { status: 500 });
  }
}
