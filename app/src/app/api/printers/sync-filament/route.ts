import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { HomeAssistantClient } from '@/lib/api/homeassistant';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { syncSpoolToBambuTray } from '@/lib/bambu-writeback';
import { createActivityLog } from '@/lib/activity-log';

/**
 * Manually push an assigned Spoolman spool's material, color, and nozzle temps
 * to a non-RFID Bambu Lab AMS or external tray via `bambu_lab.set_filament`.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { spoolId, trayId } = body;

    if (typeof spoolId !== 'number' || !Number.isFinite(spoolId)) {
      return NextResponse.json({ error: 'spoolId must be a number' }, { status: 400 });
    }
    if (typeof trayId !== 'string' || !trayId.trim()) {
      return NextResponse.json({ error: 'trayId is required' }, { status: 400 });
    }

    const [haClient, spoolmanConn] = await Promise.all([
      HomeAssistantClient.fromConnection(),
      prisma.spoolmanConnection.findFirst(),
    ]);
    if (!haClient) {
      return NextResponse.json({ error: 'Home Assistant not configured' }, { status: 400 });
    }
    if (!spoolmanConn) {
      return NextResponse.json({ error: 'Spoolman not configured' }, { status: 400 });
    }

    const [printers, spool] = await Promise.all([
      haClient.discoverPrinters(),
      new SpoolmanClient(spoolmanConn.url).getSpool(spoolId),
    ]);

    for (const printer of printers) {
      const trays = [...printer.ams_units.flatMap((a) => a.trays), ...printer.external_spools];
      const tray = trays.find((t) => (t.unique_id || t.entity_id) === trayId || t.entity_id === trayId);
      if (!tray) continue;

      const result = await syncSpoolToBambuTray(haClient, printer, tray, spool);
      if (result.ok) {
        await createActivityLog({
          type: 'bambu_writeback',
          message: `Synced spool #${spoolId} (${spool.filament.material}) to ${printer.name} (${tray.entity_id})`,
          details: { spoolId, trayId, payload: result.payload },
        });
      }
      return NextResponse.json(result, { status: result.ok ? 200 : 400 });
    }

    return NextResponse.json({ error: 'Tray not found in Home Assistant' }, { status: 404 });
  } catch (error) {
    console.error('Error syncing filament to Bambu tray:', error);
    return NextResponse.json({ error: 'Failed to sync filament to printer' }, { status: 500 });
  }
}
