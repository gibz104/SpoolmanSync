import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { HomeAssistantClient } from '@/lib/api/homeassistant';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { syncSpoolToBambuTray, type BambuProfileOverride } from '@/lib/bambu-writeback';
import { syncSpoolToCrealitySlot } from '@/lib/creality-writeback';
import { createActivityLog } from '@/lib/activity-log';

const VALID_PROFILE_ID = /^[A-Za-z0-9_-]{2,32}$/;

/**
 * Manually push an assigned Spoolman spool's material, color, and nozzle temps
 * to a Bambu Lab tray (`bambu_lab.set_filament`) or Creality CFS slot
 * (`ha_creality_ws.set_cfs_material`).
 *
 * For Bambu Lab, accepts an optional `profileOverride` (from the Profile Picker)
 * and `saveProfile: true` to persist `bambu_profile_id` on the filament in Spoolman.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { spoolId, trayId, profileOverride, saveProfile } = body;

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

    const spoolman = new SpoolmanClient(spoolmanConn.url);
    const [printers, spool] = await Promise.all([
      haClient.discoverPrinters(),
      spoolman.getSpool(spoolId),
    ]);

    for (const printer of printers) {
      const trays = [...printer.ams_units.flatMap((a) => a.trays), ...printer.external_spools];
      const tray = trays.find((t) => (t.unique_id || t.entity_id) === trayId || t.entity_id === trayId);
      if (!tray) continue;

      if (printer.brand === 'bambu_lab') {
        let override: BambuProfileOverride | undefined;
        if (profileOverride && typeof profileOverride === 'object' && typeof profileOverride.id === 'string') {
          const id = profileOverride.id.trim();
          if (VALID_PROFILE_ID.test(id)) {
            override = {
              id,
              type: typeof profileOverride.type === 'string' ? profileOverride.type : undefined,
              minTemp: typeof profileOverride.minTemp === 'number' ? profileOverride.minTemp : undefined,
              maxTemp: typeof profileOverride.maxTemp === 'number' ? profileOverride.maxTemp : undefined,
            };
          }
        }

        let profileSaved = false;
        if (saveProfile === true && override?.id && spool.filament.id) {
          try {
            await spoolman.setFilamentBambuProfile(spool.filament.id, override.id);
            profileSaved = true;
          } catch (err) {
            console.warn(`Could not save bambu_profile_id on filament #${spool.filament.id}:`, err);
          }
        }

        const result = await syncSpoolToBambuTray(haClient, printer, tray, spool, override);
        if (result.ok) {
          await createActivityLog({
            type: 'bambu_writeback',
            message: `Synced spool #${spoolId} (${result.payload?.tray_type || spool.filament.material}) to ${printer.name} (${tray.entity_id})`,
            details: { spoolId, trayId, payload: result.payload, profileSaved },
          });
        }
        return NextResponse.json({ ...result, brand: 'bambu_lab', profileSaved }, { status: result.ok ? 200 : 400 });
      }

      if (printer.brand === 'creality') {
        const result = await syncSpoolToCrealitySlot(haClient, printer, tray, spool);
        if (result.ok) {
          await createActivityLog({
            type: 'creality_writeback',
            message: `Synced spool #${spoolId} (${spool.filament.material}) to ${printer.name} CFS box ${result.payload?.box_id} slot ${(result.payload?.slot_id ?? 0) + 1}`,
            details: { spoolId, trayId, payload: result.payload },
          });
        }
        return NextResponse.json({ ...result, brand: 'creality' }, { status: result.ok ? 200 : 400 });
      }

      return NextResponse.json({ error: 'Filament sync is only supported on Bambu Lab and Creality printers' }, { status: 400 });
    }

    return NextResponse.json({ error: 'Tray not found in Home Assistant' }, { status: 404 });
  } catch (error) {
    console.error('Error syncing filament to printer:', error);
    return NextResponse.json({ error: 'Failed to sync filament to printer' }, { status: 500 });
  }
}
