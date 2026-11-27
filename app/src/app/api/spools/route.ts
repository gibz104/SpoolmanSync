import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { HomeAssistantClient, type HATray, type PrinterBrand } from '@/lib/api/homeassistant';
import { createActivityLog } from '@/lib/activity-log';
import { applyLocationSync } from '@/lib/spool-location';
import { SUGGEST_SPOOLS_KEY, serialSaveRefusal } from '@/lib/spool-suggestions';

/** A tray as Home Assistant reports it now, with its printer's brand; null if it can't be found. */
async function findTray(trayId: string): Promise<{ tray: HATray; brand: PrinterBrand } | null> {
  try {
    const haClient = await HomeAssistantClient.fromConnection();
    if (!haClient) return null;
    for (const printer of await haClient.discoverPrinters()) {
      for (const tray of [...printer.ams_units.flatMap(ams => ams.trays), ...printer.external_spools]) {
        if ((tray.unique_id || tray.entity_id) === trayId || tray.entity_id === trayId) {
          return { tray, brand: printer.brand };
        }
      }
    }
  } catch (err) {
    console.warn('Could not look up the tray in Home Assistant:', err);
  }
  return null;
}

export async function GET() {
  try {
    const spoolmanConnection = await prisma.spoolmanConnection.findFirst();

    if (!spoolmanConnection) {
      return NextResponse.json({ error: 'Spoolman not configured' }, { status: 400 });
    }

    const client = new SpoolmanClient(spoolmanConnection.url);
    const spools = await client.getSpools();

    // Filter out archived spools
    const activeSpools = spools.filter(s => !s.archived);

    return NextResponse.json({ spools: activeSpools });
  } catch (error) {
    console.error('Error fetching spools:', error);
    return NextResponse.json({ error: 'Failed to fetch spools' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { spoolId, trayId, saveSerial } = body;

    // Validate inputs before touching Spoolman to avoid malformed requests / 500s
    if (typeof spoolId !== 'number' || !Number.isFinite(spoolId)) {
      return NextResponse.json({ error: 'spoolId is required and must be a number' }, { status: 400 });
    }
    if (typeof trayId !== 'string' || trayId.trim() === '') {
      return NextResponse.json({ error: 'trayId is required and must be a non-empty string' }, { status: 400 });
    }

    const spoolmanConnection = await prisma.spoolmanConnection.findFirst();

    if (!spoolmanConnection) {
      return NextResponse.json({ error: 'Spoolman not configured' }, { status: 400 });
    }

    const client = new SpoolmanClient(spoolmanConnection.url);

    // Wire up entity_id → unique_id resolver for defense-in-depth
    let entityIdMap: Map<string, string> | null = null;
    client.setEntityIdResolver(async (entityId: string) => {
      if (!entityIdMap) {
        try {
          const haClient = await HomeAssistantClient.fromConnection();
          if (haClient) entityIdMap = await haClient.getEntityIdToUniqueIdMap();
        } catch { /* best-effort */ }
        if (!entityIdMap) entityIdMap = new Map();
      }
      return entityIdMap.get(entityId) || entityId;
    });

    // Location sync (no-op unless enabled) — keep Spoolman's location field in
    // step with the tray this spool is being assigned to.
    await applyLocationSync(client);

    // The user confirmed saving the tray's Bambu serial to the spool now rather
    // than on its first print (#104). Checked here against what the tray reports
    // now, whatever the dashboard showed.
    let serial: string | null = null;
    let serialError: string | null = null;
    if (saveSerial === true) {
      const [found, setting, spools] = await Promise.all([
        findTray(trayId),
        prisma.settings.findUnique({ where: { key: SUGGEST_SPOOLS_KEY } }),
        client.getSpools(),
      ]);
      serialError = serialSaveRefusal(setting?.value === 'true', found?.tray, trayId, found?.brand, spools, spoolId);
      if (!serialError) serial = found!.tray.tray_uuid!;
    }

    const updatedSpool = await client.assignSpoolToTray(spoolId, trayId);

    // Log activity
    await createActivityLog({
      type: 'spool_change',
      message: `Assigned spool #${spoolId} to tray ${trayId}`,
      details: { spoolId, trayId },
    });

    if (saveSerial !== true) return NextResponse.json({ spool: updatedSpool });

    // Saved after the assignment, and never taken from another spool. Without
    // it, the serial is still learned on the spool's first print.
    let serialSaved = false;
    if (serial) {
      try {
        serialSaved = await client.addSpoolTag(spoolId, serial);
        if (!serialSaved) serialError = 'a spool already has this serial';
      } catch (err) {
        console.error('Error storing the spool serial:', err);
        serialError = 'Spoolman did not accept it';
      }
    }
    if (serialSaved) {
      await createActivityLog({
        type: 'tag_stored',
        message: `Stored spool serial on spool #${spoolId}, confirmed when it was assigned to tray ${trayId}`,
        details: { spoolId, trayId, trayUuid: serial },
      });
    }
    return NextResponse.json({ spool: updatedSpool, serialSaved, serialError });
  } catch (error) {
    console.error('Error assigning spool:', error);
    return NextResponse.json({ error: 'Failed to assign spool' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const body = await request.json();
    const { spoolId } = body;

    // Validate inputs before touching Spoolman to avoid malformed requests / 500s
    if (typeof spoolId !== 'number' || !Number.isFinite(spoolId)) {
      return NextResponse.json({ error: 'spoolId is required and must be a number' }, { status: 400 });
    }

    const spoolmanConnection = await prisma.spoolmanConnection.findFirst();

    if (!spoolmanConnection) {
      return NextResponse.json({ error: 'Spoolman not configured' }, { status: 400 });
    }

    const client = new SpoolmanClient(spoolmanConnection.url);

    // Wire up entity_id → unique_id resolver for defense-in-depth
    let deleteEntityIdMap: Map<string, string> | null = null;
    client.setEntityIdResolver(async (entityId: string) => {
      if (!deleteEntityIdMap) {
        try {
          const haClient = await HomeAssistantClient.fromConnection();
          if (haClient) deleteEntityIdMap = await haClient.getEntityIdToUniqueIdMap();
        } catch { /* best-effort */ }
        if (!deleteEntityIdMap) deleteEntityIdMap = new Map();
      }
      return deleteEntityIdMap.get(entityId) || entityId;
    });

    // Location sync (no-op unless enabled) — the guarded clear/holding-pen write
    // in unassignSpoolFromTray only applies if we set the location.
    await applyLocationSync(client);

    const updatedSpool = await client.unassignSpoolFromTray(spoolId);

    // Log activity
    await createActivityLog({
      type: 'spool_change',
      message: `Unassigned spool #${spoolId} from tray`,
      details: { spoolId },
    });

    return NextResponse.json({ spool: updatedSpool });
  } catch (error) {
    console.error('Error unassigning spool:', error);
    return NextResponse.json({ error: 'Failed to unassign spool' }, { status: 500 });
  }
}
