import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { HomeAssistantClient } from '@/lib/api/homeassistant';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { syncSpoolToBambuTray, type BambuProfileOverride } from '@/lib/bambu-writeback';
import { syncSpoolToCrealitySlot } from '@/lib/creality-writeback';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, SPOOL_UPDATED } from '@/lib/events';
import { isPositiveSafeInt, parseJsonObject } from '@/lib/url-safety';

const VALID_PROFILE_ID = /^[A-Za-z0-9_-]{2,32}$/;

/**
 * Manually push an assigned Spoolman spool's material, color, and nozzle temps
 * to a Bambu Lab tray (`bambu_lab.set_filament`) or Creality CFS slot
 * (`ha_creality_ws.set_cfs_material`).
 *
 * For Bambu Lab, accepts an optional `profileOverride` (from the Profile Picker),
 * `saveProfile: true` to persist `bambu_profile_id` on the filament in Spoolman,
 * or `clearProfile: true` to clear any saved `bambu_profile_id` back to Auto.
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { spoolId, trayId, profileOverride, saveProfile, clearProfile } = parsed.data;

    if (!isPositiveSafeInt(spoolId)) {
      return NextResponse.json({ error: 'spoolId must be a positive integer' }, { status: 400 });
    }
    if (typeof trayId !== 'string' || !trayId.trim()) {
      return NextResponse.json({ error: 'trayId is required' }, { status: 400 });
    }
    const normalizedTrayId = trayId.trim();

    let validatedOverride: BambuProfileOverride | undefined;
    if (profileOverride !== undefined && profileOverride !== null) {
      if (typeof profileOverride !== 'object' || Array.isArray(profileOverride)) {
        return NextResponse.json({ error: 'profileOverride must be an object' }, { status: 400 });
      }
      const overrideObj = profileOverride as Record<string, unknown>;
      const rawId = typeof overrideObj.id === 'string' ? overrideObj.id.trim() : '';
      if (!VALID_PROFILE_ID.test(rawId)) {
        return NextResponse.json({ error: 'Invalid Bambu profile ID' }, { status: 400 });
      }
      validatedOverride = {
        id: rawId,
        type: typeof overrideObj.type === 'string' ? overrideObj.type : undefined,
        minTemp:
          typeof overrideObj.minTemp === 'number' && Number.isFinite(overrideObj.minTemp)
            ? overrideObj.minTemp
            : undefined,
        maxTemp:
          typeof overrideObj.maxTemp === 'number' && Number.isFinite(overrideObj.maxTemp)
            ? overrideObj.maxTemp
            : undefined,
      };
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
      const tray = trays.find((t) => (t.unique_id || t.entity_id) === normalizedTrayId || t.entity_id === normalizedTrayId);
      if (!tray) continue;

      if (printer.brand === 'bambu_lab') {
        const shouldClear = clearProfile === true;
        const result = await syncSpoolToBambuTray(
          haClient,
          printer,
          tray,
          spool,
          shouldClear ? undefined : validatedOverride,
          shouldClear ? { ignoreSavedProfile: true } : undefined
        );

        let profileSaved = false;
        let profileCleared = false;
        if (result.ok) {
          if (shouldClear && spool.filament.id) {
            try {
              await spoolman.setFilamentBambuProfile(spool.filament.id, '');
              profileCleared = true;
            } catch (err) {
              console.warn(`Could not clear bambu_profile_id on filament #${spool.filament.id}:`, err);
            }
          } else if (saveProfile === true && validatedOverride?.id && spool.filament.id) {
            try {
              await spoolman.setFilamentBambuProfile(spool.filament.id, validatedOverride.id);
              profileSaved = true;
            } catch (err) {
              console.warn(`Could not save bambu_profile_id on filament #${spool.filament.id}:`, err);
            }
          }

          await createActivityLog({
            type: 'bambu_writeback',
            message: `Synced spool #${spoolId} (${result.payload?.tray_type || spool.filament.material}) to ${printer.name} (${tray.entity_id})`,
            details: { spoolId, trayId: normalizedTrayId, payload: result.payload, profileSaved, profileCleared },
          });
          spoolEvents.emit(SPOOL_UPDATED, {
            type: 'refresh',
            spoolId,
            spoolName: spool?.filament?.name || spool?.filament?.material,
            trayId: normalizedTrayId,
            timestamp: Date.now(),
          });
        }
        return NextResponse.json(
          { ...result, brand: 'bambu_lab', profileSaved, ...(profileCleared ? { profileCleared } : {}) },
          { status: result.ok ? 200 : 400 }
        );
      }

      if (printer.brand === 'creality') {
        const result = await syncSpoolToCrealitySlot(haClient, printer, tray, spool);
        if (result.ok) {
          await createActivityLog({
            type: 'creality_writeback',
            message: `Synced spool #${spoolId} (${spool.filament.material}) to ${printer.name} CFS box ${result.payload?.box_id} slot ${(result.payload?.slot_id ?? 0) + 1}`,
            details: { spoolId, trayId: normalizedTrayId, payload: result.payload },
          });
          spoolEvents.emit(SPOOL_UPDATED, {
            type: 'refresh',
            spoolId,
            spoolName: spool?.filament?.name || spool?.filament?.material,
            trayId: normalizedTrayId,
            timestamp: Date.now(),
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
