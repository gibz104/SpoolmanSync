import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { HomeAssistantClient, type HAPrinter, type HATray } from '@/lib/api/homeassistant';
import { createActivityLog } from '@/lib/activity-log';
import { applyLocationSync } from '@/lib/spool-location';
import { SUGGEST_SPOOLS_KEY, serialSaveRefusal } from '@/lib/spool-suggestions';
import { BAMBU_WRITEBACK_KEY, syncSpoolToBambuTray, type WritebackResult } from '@/lib/bambu-writeback';
import { CREALITY_WRITEBACK_KEY, syncSpoolToCrealitySlot, type CrealityWritebackResult } from '@/lib/creality-writeback';
import { findVirtualDryerForKey, getVirtualPrinters } from '@/lib/virtual-printers';
import { parseExtraValue } from '@/lib/api/spoolman';

/** A tray as Home Assistant reports it now, with its printer; null if it can't be found. */
async function findTray(trayId: string): Promise<{ tray: HATray; printer: HAPrinter; haClient: HomeAssistantClient } | null> {
  try {
    const haClient = await HomeAssistantClient.fromConnection();
    if (!haClient) return null;
    for (const printer of await haClient.discoverPrinters()) {
      for (const tray of [...printer.ams_units.flatMap(ams => ams.trays), ...printer.external_spools]) {
        if ((tray.unique_id || tray.entity_id) === trayId || tray.entity_id === trayId) {
          return { tray, printer, haClient };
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
    let foundTray: { tray: HATray; printer: HAPrinter; haClient: HomeAssistantClient } | null = null;
    if (saveSerial === true) {
      const [found, setting, spools] = await Promise.all([
        findTray(trayId),
        prisma.settings.findUnique({ where: { key: SUGGEST_SPOOLS_KEY } }),
        client.getSpools(),
      ]);
      foundTray = found;
      serialError = serialSaveRefusal(setting?.value === 'true', found?.tray, trayId, found?.printer.brand, spools, spoolId);
      if (!serialError) serial = found!.tray.tray_uuid!;
    }

    // Check if the spool is leaving a Virtual Printer marked as a dryer (before reassigning).
    let leftDryerName: string | null = null;
    try {
      const virtualPrinters = await getVirtualPrinters();
      if (virtualPrinters.some((vp) => vp.isDryer)) {
        const existingSpool = await client.getSpool(spoolId);
        const prevTray = parseExtraValue(existingSpool.extra?.['active_tray']).trim();
        const prevDryer = findVirtualDryerForKey(prevTray, virtualPrinters);
        const nextDryer = findVirtualDryerForKey(trayId, virtualPrinters);
        if (prevDryer && prevDryer.id !== nextDryer?.id) {
          leftDryerName = prevDryer.name;
        }
      }
    } catch {
      // Best-effort; never block assignment
    }

    const updatedSpool = await client.assignSpoolToTray(spoolId, trayId);

    // Auto-stamp last_dried when a spool moves out of a Virtual Dryer
    let markedDried = false;
    if (leftDryerName) {
      try {
        await client.markSpoolDried(spoolId);
        markedDried = true;
        await createActivityLog({
          type: 'spool_dried',
          message: `Updated last dried date on spool #${spoolId} after leaving dryer "${leftDryerName}"`,
          details: { spoolId, dryer: leftDryerName, source: 'virtual_dryer' },
        });
      } catch (err) {
        console.warn(`Could not stamp last_dried on spool #${spoolId}:`, err);
      }
    }

    // Log activity
    await createActivityLog({
      type: 'spool_change',
      message: `Assigned spool #${spoolId} to tray ${trayId}`,
      details: { spoolId, trayId },
    });

    // Optional Bambu Lab AMS / Creality CFS write-back (best-effort; never fails assignment).
    let writeback: (WritebackResult | CrealityWritebackResult) & { brand?: 'bambu_lab' | 'creality' } | undefined;
    const [bambuWritebackSetting, crealityWritebackSetting] = await Promise.all([
      prisma.settings.findUnique({ where: { key: BAMBU_WRITEBACK_KEY } }),
      prisma.settings.findUnique({ where: { key: CREALITY_WRITEBACK_KEY } }),
    ]);
    if (bambuWritebackSetting?.value === 'true' || crealityWritebackSetting?.value === 'true') {
      const resolved = foundTray ?? await findTray(trayId);
      if (resolved && resolved.printer.brand === 'bambu_lab' && bambuWritebackSetting?.value === 'true') {
        const res = await syncSpoolToBambuTray(resolved.haClient, resolved.printer, resolved.tray, updatedSpool);
        writeback = { ...res, brand: 'bambu_lab' };
        if (res.ok) {
          await createActivityLog({
            type: 'bambu_writeback',
            message: `Synced spool #${spoolId} (${updatedSpool.filament.material}) to ${resolved.printer.name} (${resolved.tray.entity_id})`,
            details: { spoolId, trayId, payload: res.payload },
          });
        }
      } else if (resolved && resolved.printer.brand === 'creality' && crealityWritebackSetting?.value === 'true') {
        const res = await syncSpoolToCrealitySlot(resolved.haClient, resolved.printer, resolved.tray, updatedSpool);
        writeback = { ...res, brand: 'creality' };
        if (res.ok) {
          await createActivityLog({
            type: 'creality_writeback',
            message: `Synced spool #${spoolId} (${updatedSpool.filament.material}) to ${resolved.printer.name} CFS box ${res.payload?.box_id} slot ${(res.payload?.slot_id ?? 0) + 1}`,
            details: { spoolId, trayId, payload: res.payload },
          });
        }
      }
    }

    if (saveSerial !== true) {
      return NextResponse.json({
        spool: updatedSpool,
        ...(writeback ? { writeback } : {}),
        ...(markedDried ? { markedDried: true } : {}),
      });
    }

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
    return NextResponse.json({
      spool: updatedSpool,
      serialSaved,
      serialError,
      ...(writeback ? { writeback } : {}),
      ...(markedDried ? { markedDried: true } : {}),
    });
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

    // Check if spool is being removed from a Virtual Dryer so we can auto-stamp last_dried.
    let leftDryerName: string | null = null;
    try {
      const virtualPrinters = await getVirtualPrinters();
      if (virtualPrinters.some((vp) => vp.isDryer)) {
        const existingSpool = await client.getSpool(spoolId);
        const prevTray = parseExtraValue(existingSpool.extra?.['active_tray']).trim();
        const prevDryer = findVirtualDryerForKey(prevTray, virtualPrinters);
        if (prevDryer) leftDryerName = prevDryer.name;
      }
    } catch {
      // Best-effort
    }

    const updatedSpool = await client.unassignSpoolFromTray(spoolId);

    let markedDried = false;
    if (leftDryerName) {
      try {
        await client.markSpoolDried(spoolId);
        markedDried = true;
        await createActivityLog({
          type: 'spool_dried',
          message: `Updated last dried date on spool #${spoolId} after leaving dryer "${leftDryerName}"`,
          details: { spoolId, dryer: leftDryerName, source: 'virtual_dryer' },
        });
      } catch (err) {
        console.warn(`Could not stamp last_dried on spool #${spoolId}:`, err);
      }
    }

    // Log activity
    await createActivityLog({
      type: 'spool_change',
      message: `Unassigned spool #${spoolId} from tray`,
      details: { spoolId },
    });

    return NextResponse.json({ spool: updatedSpool, ...(markedDried ? { markedDried: true } : {}) });
  } catch (error) {
    console.error('Error unassigning spool:', error);
    return NextResponse.json({ error: 'Failed to unassign spool' }, { status: 500 });
  }
}
