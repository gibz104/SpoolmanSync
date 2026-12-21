import { SpoolmanClient, normalizeTag, parseExtraValue, type Spool } from '@/lib/api/spoolman';
import { HomeAssistantClient, amsRemainingWeightGrams, type HAPrinter, type HAState } from '@/lib/api/homeassistant';
import { classifyTrayState, isValidTrayUuid, resolveMaterialDensity } from '@/lib/webhook-helpers';
import { normalizeHexColor } from '@/lib/tray-mismatch';
import { processGlobal } from '@/lib/process-global';
import { cancelPendingEmptyClear } from '@/lib/empty-tray-debounce';
import { findVirtualDryerForKey, getVirtualPrinters } from '@/lib/virtual-printers';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, SPOOL_UPDATED, type SpoolUpdateEvent } from '@/lib/events';
import prisma from '@/lib/db';
import { applyLocationSync } from '@/lib/spool-location';
import { filterHiddenPrinters } from '@/lib/hidden-printers';
import { filamentName } from '@bencouture/bambu-filaments';

export const AUTO_CREATE_RFID_SPOOLS_KEY = 'auto_create_rfid_spools';

export async function isRfidAutoCreateEnabled(): Promise<boolean> {
  const setting = await prisma.settings.findUnique({ where: { key: AUTO_CREATE_RFID_SPOOLS_KEY } });
  return setting?.value === 'true';
}

function isUsableSerial(serial: string): boolean {
  return serial !== 'unavailable' && isValidTrayUuid(serial);
}

function inspectTrayInventory(spools: Spool[], serial: string, trayIds: string[]) {
  const existing = spools.find(s => normalizeTag(s.extra?.tag) === serial);
  const assigned = spools.filter(s => !s.archived && trayIds.includes(parseExtraValue(s.extra?.active_tray)));
  return { existing, assigned, manuallyAssigned: assigned.some(s => !normalizeTag(s.extra?.tag)) };
}

// Serialize the inventory check and creation in this process so duplicate
// webhooks cannot create two spools for the same RFID serial.
const creationChain = processGlobal('webhook:auto-create-spools', () => ({ tail: Promise.resolve() as Promise<unknown> }));

export function findOrCreateRfidSpool(
  client: SpoolmanClient, trayUuid: string, trayIds: string[], reportedColor: unknown,
  getLive: () => Promise<HAState | null>,
) {
  const next = creationChain.tail.then(async () => {
    const serial = normalizeTag(trayUuid);
    if (!isUsableSerial(serial) || !await isRfidAutoCreateEnabled()) return null;

    const live = await getLive();
    if (!live || live.state === 'unavailable' || live.state === 'unknown') return null;
    const attrs = live.attributes;
    if (attrs.empty === true || attrs.unknown === true || typeof attrs.tray_uuid !== 'string' ||
        normalizeTag(attrs.tray_uuid) !== serial || typeof attrs.name !== 'string' ||
        classifyTrayState(attrs.name.trim()) !== 'present') return null;

    // Include archived inventory so reloading an archived spool does not create a duplicate.
    const spools = await client.getSpools(true);
    const { existing, manuallyAssigned } = inspectTrayInventory(spools, serial, trayIds);
    if (existing) return existing.archived ? null : { spool: existing, created: false, spools };
    // A manually assigned spool may simply have never had its serial learned.
    if (manuallyAssigned) return null;

    const catalogName = typeof attrs.tray_info_idx === 'string' ? filamentName(attrs.tray_info_idx) : undefined;
    const name = (catalogName || attrs.name.trim()).slice(0, 64);
    const material = typeof attrs.type === 'string' ? attrs.type.trim().slice(0, 64) : '';
    const color = normalizeHexColor(typeof attrs.color === 'string' ? attrs.color : undefined) ||
      normalizeHexColor(typeof reportedColor === 'string' ? reportedColor : undefined);
    const grams = amsRemainingWeightGrams(live);
    const filaments = await client.getFilaments();
    const filament = filaments.find(f => f.name === name && (f.material || '') === material &&
      !f.multi_color_hexes && normalizeHexColor(f.color_hex) === color &&
      (!f.vendor || /bambu/i.test(f.vendor.name))) ?? await client.createFilament({
      name, material: material || undefined, color_hex: color || undefined,
      density: resolveMaterialDensity(material), diameter: 1.75, weight: Math.max(1000, grams ?? 0),
    });
    const initialWeight = Math.max(filament.weight || 1000, grams ?? 0);
    // Older AMS integrations report only a percentage; convert using the nominal spool weight.
    const remain = attrs.remain;
    const estimate = grams ?? (attrs.remain_enabled === true && typeof remain === 'number' &&
      Number.isFinite(remain) && remain >= 0 && remain <= 100 ? Math.round(initialWeight * remain) / 100 : undefined);
    // Store the tag as part of the POST, so retries after a lost response still find the spool.
    const spool = await client.createSpool({
      filament_id: filament.id, initial_weight: initialWeight, remaining_weight: estimate,
      extra: { tag: JSON.stringify(trayUuid) },
    });
    return { spool, created: true, spools };
  });
  creationChain.tail = next.catch(() => {});
  return next;
}

export async function assignRfidSpool(
  client: SpoolmanClient, matchedSpool: Spool, spools: Spool[],
  tray_entity_id: string, trayUniqueId: string, tray_uuid: string, created: boolean,
) {
  // Both webhook and discovery assignments confirm that the destination is occupied.
  cancelPendingEmptyClear(trayUniqueId);
  if (trayUniqueId !== tray_entity_id) cancelPendingEmptyClear(tray_entity_id);
  const jsonTrayUniqueId = JSON.stringify(trayUniqueId);
  const jsonTrayEntityId = JSON.stringify(tray_entity_id);
  const alreadyOnTray = matchedSpool.extra?.['active_tray'] === jsonTrayUniqueId;
  const otherSpoolsOnTray = spools.filter(
    (s) =>
      !s.archived && s.id !== matchedSpool.id &&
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
    message: created
      ? `Automatically created and assigned RFID spool #${matchedSpool.id} to ${tray_entity_id}`
      : `Auto-assigned spool #${matchedSpool.id} to ${tray_entity_id} (matched by spool serial)`,
    details: { spoolId: matchedSpool.id, trayId: tray_entity_id, matchedBy: 'spool_serial', trayUuid: tray_uuid, ...(created ? { created: true } : {}) },
  });

  return {
    status: 'success',
    spool: matchedSpool,
    matchedBy: 'spool_serial',
    ...(markedDried ? { markedDried: true } : {}),
    ...(created ? { created: true } : {}),
  };
}

interface RfidScanContext {
  ha: HomeAssistantClient;
  printers: HAPrinter[];
  client?: SpoolmanClient;
  spools?: Spool[];
}

interface RfidScanResult {
  created: number;
  failed: number;
  changed: boolean;
  error?: string;
}

function loadedRfidTrays(printers: HAPrinter[]) {
  return printers.filter(p => p.brand === 'bambu_lab')
    .flatMap(p => p.ams_units.flatMap(ams => ams.trays))
    .flatMap(tray => {
      const serial = tray.tray_uuid;
      if (typeof serial !== 'string' || !isUsableSerial(normalizeTag(serial))) return [];
      return [{ tray, serial, key: tray.unique_id || tray.entity_id }];
    });
}

// Coalesce overlapping scans of the same loaded serials across the tracker
// and route handlers. A newer discovery with different serials gets its turn.
const scans = processGlobal('rfid-scan', () => ({
  current: null as Promise<RfidScanResult> | null,
  signature: null as string | null,
}));

/** Reconcile loaded RFID spools using the discovery and inventory a caller already has. */
export async function scanLoadedRfidSpools(context?: RfidScanContext): Promise<RfidScanResult> {
  const scan = { created: 0, failed: 0, changed: false };
  if (!await isRfidAutoCreateEnabled()) return scan;
  const discovered = context ? loadedRfidTrays(context.printers) : undefined;
  const signature = discovered ? JSON.stringify(discovered.map(t => [t.tray.entity_id, t.key, normalizeTag(t.serial)]).sort()) : null;
  if (scans.current) {
    if (scans.signature === signature) return scans.current;
    const previous = await scans.current;
    const next = await scanLoadedRfidSpools(context ? { ...context, spools: undefined } : undefined);
    return { ...next, changed: previous.changed || next.changed };
  }

  const run = async (): Promise<RfidScanResult> => {
    try {
      const ha = context?.ha ?? await HomeAssistantClient.fromConnection();
      const connection = context?.client ? null : await prisma.spoolmanConnection.findFirst();
      const client = context?.client ?? (connection ? new SpoolmanClient(connection.url) : null);
      if (!ha || !client) return { ...scan, error: 'Home Assistant and Spoolman must be connected to scan the AMS.' };

      let trays = discovered;
      if (!trays) {
        const { getHiddenPrinters } = await import('@/app/api/printers/setup/route');
        trays = loadedRfidTrays(filterHiddenPrinters(await ha.discoverPrinters(), await getHiddenPrinters()));
      }
      if (trays.length === 0) return scan;

      const needsReconcile = ({ tray, serial, key }: typeof trays[number], inventory: Spool[]) => {
        const { existing, assigned, manuallyAssigned } = inspectTrayInventory(inventory, normalizeTag(serial), [key, tray.entity_id]);
        return existing
          ? !existing.archived && (existing.extra?.active_tray !== JSON.stringify(key) || assigned.some(s => s.id !== existing.id))
          : !manuallyAssigned;
      };
      // Dashboard refreshes already have active inventory. A settled tray needs
      // no more network requests. Consult archived inventory only if necessary.
      const known = context?.spools;
      if (known && !trays.some(t => needsReconcile(t, known))) return scan;
      const inventory = await client.getSpools(true);
      const candidates = trays.filter(t => needsReconcile(t, inventory));
      if (candidates.length === 0) return scan;

      const trayKeys = new Map(trays.map(t => [t.tray.entity_id, t.key]));
      client.setEntityIdResolver(async entityId => trayKeys.get(entityId) || entityId);
      await applyLocationSync(client);
      for (const { tray, serial, key } of candidates) {
        try {
          // Reconfirm live state and inventory inside the creation lock; a webhook
          // could have assigned this spool while the discovery was in flight.
          const result = await findOrCreateRfidSpool(client, serial, [key, tray.entity_id], tray.color,
            () => ha.getState(tray.entity_id));
          if (!result) continue;
          if (result.created) {
            scan.created++;
            scan.changed = true;
          }
          const assignment = await assignRfidSpool(client, result.spool, result.spools, tray.entity_id, key, serial, result.created);
          if (assignment.status === 'success') scan.changed = true;
        } catch (error) {
          scan.failed++;
          scan.changed = true; // A failed response may still have changed the inventory.
          console.warn(`Could not process loaded RFID spool on ${tray.entity_id}:`, error);
        }
      }
    } catch (error) {
      console.warn('Could not scan loaded RFID spools:', error);
      return { ...scan, error: 'Could not scan the AMS. Check the Home Assistant and Spoolman connections.' };
    }
    return scan;
  };

  const current = run();
  scans.current = current;
  scans.signature = signature;
  try {
    return await current;
  } finally {
    scans.current = null;
    scans.signature = null;
  }
}
