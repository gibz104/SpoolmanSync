import { SpoolmanClient, parseExtraValue, type Spool } from '@/lib/api/spoolman';
import { cancelPendingEmptyClear } from '@/lib/empty-tray-debounce';
import { findVirtualDryerForKey, getVirtualPrinters } from '@/lib/virtual-printers';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, SPOOL_UPDATED, type SpoolUpdateEvent } from '@/lib/events';

export async function assignRfidSpool(
  client: SpoolmanClient, matchedSpool: Spool, spools: Spool[],
  tray_entity_id: string, trayUniqueId: string, tray_uuid: string,
) {
  // Confirmed RFID assignment: cancel the destination's pending empty-tray clear.
  cancelPendingEmptyClear(trayUniqueId);
  if (trayUniqueId !== tray_entity_id) cancelPendingEmptyClear(tray_entity_id);
  const jsonTrayUniqueId = JSON.stringify(trayUniqueId);
  const jsonTrayEntityId = JSON.stringify(tray_entity_id);
  const alreadyOnTray = matchedSpool.extra?.['active_tray'] === jsonTrayUniqueId;
  const otherSpoolsOnTray = spools.filter(
    (s) =>
      s.id !== matchedSpool.id &&
      (s.extra?.['active_tray'] === jsonTrayUniqueId ||
        s.extra?.['active_tray'] === jsonTrayEntityId),
  );

  // Idempotent no-op when this spool is already assigned under the
  // stable unique_id and no duplicate/legacy spool shares the tray.
  // Prevents clobbering custom locations and spamming toasts/logs on HA reconnect.
  if (alreadyOnTray && otherSpoolsOnTray.length === 0) {
    return {
      status: 'unchanged',
      spool: matchedSpool,
      matchedBy: 'spool_serial',
    };
  }

  // Clean up any other spool still holding the legacy entity_id key
  // when unique_id differs (assignSpoolToTray queries by trayUniqueId).
  if (trayUniqueId !== tray_entity_id) {
    for (const other of otherSpoolsOnTray) {
      if (other.extra?.['active_tray'] === jsonTrayEntityId) {
        await client.unassignSpoolFromTray(other.id);
      }
    }
  }

  // Check if the spool is leaving a Virtual Printer marked as a dryer
  // before reassigning, so we can auto-stamp extra.last_dried afterward.
  const prevTray = parseExtraValue(matchedSpool.extra?.['active_tray']).trim();
  if (prevTray && prevTray !== trayUniqueId && prevTray !== tray_entity_id) {
    cancelPendingEmptyClear(prevTray);
  }
  let leftDryerName: string | null = null;
  try {
    if (prevTray && prevTray !== trayUniqueId && prevTray !== tray_entity_id) {
      const virtualPrinters = await getVirtualPrinters();
      const prevDryer = findVirtualDryerForKey(prevTray, virtualPrinters);
      if (prevDryer) {
        leftDryerName = prevDryer.name;
      }
    }
  } catch {
    // Best-effort; never block RFID auto-assignment
  }

  await client.assignSpoolToTray(matchedSpool.id, trayUniqueId);

  // Sequentially stamp last_dried AFTER assignSpoolToTray completes so
  // Spoolman <0.22 full-extra read-modify-write never reverts active_tray.
  let markedDried = false;
  if (leftDryerName) {
    try {
      await client.markSpoolDried(matchedSpool.id);
      markedDried = true;
      await createActivityLog({
        type: 'spool_dried',
        message: `Updated last dried date on spool #${matchedSpool.id} after leaving dryer "${leftDryerName}"`,
        details: { spoolId: matchedSpool.id, dryer: leftDryerName, source: 'virtual_dryer' },
      });
    } catch (err) {
      console.warn(`Could not stamp last_dried on spool #${matchedSpool.id}:`, err);
    }
  }

  // Emit real-time update event
  const updateEvent: SpoolUpdateEvent = {
    type: 'assign',
    spoolId: matchedSpool.id,
    spoolName: matchedSpool.filament.name,
    trayId: tray_entity_id,
    timestamp: Date.now(),
  };
  spoolEvents.emit(SPOOL_UPDATED, updateEvent);

  await createActivityLog({
    type: 'spool_change',
    message: `Auto-assigned spool #${matchedSpool.id} to ${tray_entity_id} (matched by spool serial)`,
    details: { spoolId: matchedSpool.id, trayId: tray_entity_id, matchedBy: 'spool_serial', trayUuid: tray_uuid },
  });

  return {
    status: 'success',
    spool: matchedSpool,
    matchedBy: 'spool_serial',
    ...(markedDried ? { markedDried: true } : {}),
  };
}
