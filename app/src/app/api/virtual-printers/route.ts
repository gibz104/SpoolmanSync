import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import prisma from '@/lib/db';
import {
  getVirtualPrinters,
  saveVirtualPrinters,
  virtualSlotKey,
  nextSlotNumber,
  rekeyVirtualAssignments,
  migrateVirtualKeys,
  withVirtualLock,
  sanitizeSensorEntityId,
  VirtualPrinter,
  VirtualSlot,
} from '@/lib/virtual-printers';
import { HomeAssistantClient, type HASensorOption } from '@/lib/api/homeassistant';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, SPOOL_UPDATED } from '@/lib/events';
import { isLocationSyncEnabled, applyLocationSync, virtualLocationLabel } from '@/lib/spool-location';
import { isPositiveSafeInt, parseJsonObject } from '@/lib/url-safety';

const MAX_SLOTS = 16;
const MAX_NAME_LENGTH = 100;

async function getSpoolmanClient(): Promise<SpoolmanClient | null> {
  const conn = await prisma.spoolmanConnection.findFirst();
  if (!conn) return null;
  const client = new SpoolmanClient(conn.url);
  // Wire location sync so slot/printer removal guard-clears the location field
  // (or parks the spool in the configured holding pen).
  await applyLocationSync(client);
  return client;
}

/** 503 returned for operations that must re-key/clear Spoolman but have no client. */
function spoolmanRequired(): NextResponse {
  return NextResponse.json(
    { error: 'Spoolman is not connected, so spool assignments cannot be updated. Connect Spoolman and try again.' },
    { status: 503 },
  );
}

/** Case-insensitive name-collision check among virtual printers. */
function nameTaken(printers: VirtualPrinter[], name: string, exceptId?: string): boolean {
  const n = name.trim().toLowerCase();
  return printers.some((p) => p.id !== exceptId && p.name.trim().toLowerCase() === n);
}

/**
 * Clear Spoolman assignments for the given virtual slot keys. Propagates errors
 * so callers can keep the model and Spoolman in sync (don't drop a slot/printer
 * from the model if its assignment couldn't be cleared).
 */
async function unassignKeys(client: SpoolmanClient, keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  const spools = await client.getSpools(true);
  const jsonKeys = new Set(keys.map((k) => JSON.stringify(k)));
  for (const spool of spools) {
    const raw = spool.extra?.['active_tray'];
    if (raw && jsonKeys.has(raw)) await client.unassignSpoolFromTray(spool.id);
  }
}

export async function GET(request: NextRequest) {
  try {
    const client = await getSpoolmanClient();
    if (client) await withVirtualLock(() => migrateVirtualKeys(client));
    const virtualPrinters = await getVirtualPrinters();

    let haSensors: { humidity: HASensorOption[]; temperature: HASensorOption[] } | undefined;
    if (request.nextUrl.searchParams.get('includeSensors') === 'true') {
      try {
        const ha = await HomeAssistantClient.fromConnection();
        if (ha) haSensors = await ha.getEnvironmentSensors();
      } catch (err) {
        console.warn('Could not fetch Home Assistant environment sensors:', err);
      }
    }

    return NextResponse.json({ virtualPrinters, ...(haSensors ? { haSensors } : {}) });
  } catch (error) {
    console.error('Error fetching virtual printers:', error);
    return NextResponse.json({ error: 'Failed to fetch virtual printers' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const body = parsed.data;
    if (typeof body.name !== 'string') {
      return NextResponse.json({ error: 'A name is required' }, { status: 400 });
    }
    const name = body.name.trim();
    if (!name) {
      return NextResponse.json({ error: 'A name is required' }, { status: 400 });
    }
    if (name.length > MAX_NAME_LENGTH) {
      return NextResponse.json({ error: `Name must be ${MAX_NAME_LENGTH} characters or fewer` }, { status: 400 });
    }
    const rawSlotCount = typeof body.slotCount === 'number'
      ? body.slotCount
      : typeof body.slotCount === 'string'
        ? parseInt(body.slotCount, 10)
        : 1;
    const slotCount = Number.isFinite(rawSlotCount)
      ? Math.min(Math.max(Math.trunc(rawSlotCount) || 1, 1), MAX_SLOTS)
      : 1;

    return await withVirtualLock(async () => {
      const client = await getSpoolmanClient();
      if (client) await migrateVirtualKeys(client);

      const printers = await getVirtualPrinters();
      if (nameTaken(printers, name)) {
        return NextResponse.json({ error: `A virtual printer named "${name}" already exists` }, { status: 409 });
      }

      const slots: VirtualSlot[] = Array.from({ length: slotCount }, (_, i) => ({ id: randomUUID(), number: i + 1 }));
      const humidityEntityId = sanitizeSensorEntityId(body.humidityEntityId);
      const temperatureEntityId = sanitizeSensorEntityId(body.temperatureEntityId);
      const isDryer = body.isDryer === true ? true : undefined;
      const printer: VirtualPrinter = {
        id: randomUUID(),
        name,
        slots,
        ...(humidityEntityId ? { humidityEntityId } : {}),
        ...(temperatureEntityId ? { temperatureEntityId } : {}),
        ...(isDryer ? { isDryer } : {}),
      };
      printers.push(printer);
      await saveVirtualPrinters(printers);

      await createActivityLog({
        type: 'virtual_printer_created',
        message: `Created virtual printer "${name}" with ${slotCount} slot(s)`,
        details: { id: printer.id, slotCount },
      });

      spoolEvents.emit(SPOOL_UPDATED, {
        type: 'refresh',
        timestamp: Date.now(),
      });

      return NextResponse.json({ success: true, virtualPrinter: printer });
    });
  } catch (error) {
    console.error('Error creating virtual printer:', error);
    return NextResponse.json({ error: 'Failed to create virtual printer' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const body = parsed.data;
    if (typeof body.id !== 'string' || !body.id.trim()) {
      return NextResponse.json({ error: 'A printer id is required' }, { status: 400 });
    }
    const id = body.id;

    // Validate all request inputs BEFORE mutating Spoolman or local state.
    let newName: string | undefined;
    if ('name' in body && body.name !== undefined) {
      if (typeof body.name !== 'string') {
        return NextResponse.json({ error: 'Name must be a string' }, { status: 400 });
      }
      const trimmed = body.name.trim();
      if (!trimmed) {
        return NextResponse.json({ error: 'Name cannot be empty' }, { status: 400 });
      }
      if (trimmed.length > MAX_NAME_LENGTH) {
        return NextResponse.json({ error: `Name must be ${MAX_NAME_LENGTH} characters or fewer` }, { status: 400 });
      }
      newName = trimmed;
    }

    let action: '' | 'addSlot' | 'removeSlot' = '';
    if ('action' in body && body.action !== undefined && body.action !== '') {
      if (body.action !== 'addSlot' && body.action !== 'removeSlot') {
        return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
      }
      action = body.action;
    }

    let slotNumber: number | undefined;
    if (action === 'removeSlot') {
      const rawSlot = body.slotNumber;
      const parsedSlot = typeof rawSlot === 'number'
        ? rawSlot
        : typeof rawSlot === 'string' && /^\d+$/.test(rawSlot.trim())
          ? Number(rawSlot.trim())
          : NaN;
      if (!isPositiveSafeInt(parsedSlot)) {
        return NextResponse.json({ error: 'A valid slotNumber is required' }, { status: 400 });
      }
      slotNumber = parsedSlot;
    }

    return await withVirtualLock(async () => {
      const client = await getSpoolmanClient();
      if (client) await migrateVirtualKeys(client);

      const printers = await getVirtualPrinters();
      const printer = printers.find((p) => p.id === id);
      if (!printer) {
        return NextResponse.json({ error: 'Virtual printer not found' }, { status: 404 });
      }

      const isRenaming = newName !== undefined && newName !== printer.name;
      if (newName !== undefined && newName.toLowerCase() !== printer.name.toLowerCase() && nameTaken(printers, newName, id)) {
        return NextResponse.json({ error: `A virtual printer named "${newName}" already exists` }, { status: 409 });
      }
      if (action === 'addSlot' && printer.slots.length >= MAX_SLOTS) {
        return NextResponse.json({ error: `Maximum of ${MAX_SLOTS} slots` }, { status: 400 });
      }

      const removingExistingSlot = action === 'removeSlot' && slotNumber !== undefined && printer.slots.some((s) => s.number === slotNumber);
      if ((isRenaming || removingExistingSlot) && !client) {
        return spoolmanRequired();
      }

      // Rename — re-key the affected Spoolman assignments so nothing orphans.
      const oldName = printer.name;
      let renameRollback: Array<{ oldKey: string; newKey: string; oldLocation?: string; newLocation?: string }> | null = null;
      if (isRenaming && newName !== undefined) {
        // When location sync is on, a rename also moves the location string
        // (old name -> new name) for spools whose location still matches.
        const syncLocation = await isLocationSyncEnabled();
        const locationRemap = syncLocation
          ? { oldLocation: virtualLocationLabel(oldName), newLocation: virtualLocationLabel(newName) }
          : {};
        const remap = printer.slots.map((s) => ({
          oldKey: virtualSlotKey(oldName, s.number),
          newKey: virtualSlotKey(newName, s.number),
          ...locationRemap,
        }));
        await rekeyVirtualAssignments(client!, remap); // atomic: rolls back + throws on failure
        renameRollback = printer.slots.map((s) => ({
          oldKey: virtualSlotKey(newName, s.number),
          newKey: virtualSlotKey(oldName, s.number),
          ...(syncLocation
            ? { oldLocation: virtualLocationLabel(newName), newLocation: virtualLocationLabel(oldName) }
            : {}),
        }));
        printer.name = newName;
      }

      // Explicit slot actions (avoids fragile full-array reconciliation).
      if (action === 'addSlot') {
        printer.slots.push({ id: randomUUID(), number: nextSlotNumber(printer.slots) });
      } else if (removingExistingSlot && slotNumber !== undefined) {
        try {
          // Clear the assignment first; only drop the slot if that succeeded.
          await unassignKeys(client!, [virtualSlotKey(printer.name, slotNumber)]);
        } catch (err) {
          if (renameRollback) {
            try {
              await rekeyVirtualAssignments(client!, renameRollback);
            } catch { /* best-effort rollback */ }
            printer.name = oldName;
          }
          throw err;
        }
        printer.slots = printer.slots.filter((s) => s.number !== slotNumber);
      }

      // Optional linked HA sensors and active-dryer flag
      if ('humidityEntityId' in body) {
        const clean = sanitizeSensorEntityId(body.humidityEntityId);
        if (clean) printer.humidityEntityId = clean;
        else delete printer.humidityEntityId;
      }
      if ('temperatureEntityId' in body) {
        const clean = sanitizeSensorEntityId(body.temperatureEntityId);
        if (clean) printer.temperatureEntityId = clean;
        else delete printer.temperatureEntityId;
      }
      if (typeof body.isDryer === 'boolean') {
        if (body.isDryer) printer.isDryer = true;
        else delete printer.isDryer;
      }

      await saveVirtualPrinters(printers);
      spoolEvents.emit(SPOOL_UPDATED, {
        type: 'refresh',
        timestamp: Date.now(),
      });
      return NextResponse.json({ success: true, virtualPrinter: printer });
    });
  } catch (error) {
    console.error('Error updating virtual printer:', error);
    return NextResponse.json({ error: 'Failed to update virtual printer' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const body = parsed.data;
    if (typeof body.id !== 'string' || !body.id.trim()) {
      return NextResponse.json({ error: 'A printer id is required' }, { status: 400 });
    }
    const id = body.id;

    return await withVirtualLock(async () => {
      const client = await getSpoolmanClient();
      if (client) await migrateVirtualKeys(client);

      const printers = await getVirtualPrinters();
      const removed = printers.find((p) => p.id === id);
      if (!removed) {
        return NextResponse.json({ error: 'Virtual printer not found' }, { status: 404 });
      }
      // If it has slots, we must be able to clear their assignments first.
      if (!client && removed.slots.length > 0) return spoolmanRequired();

      if (client) await unassignKeys(client, removed.slots.map((s) => virtualSlotKey(removed.name, s.number)));
      await saveVirtualPrinters(printers.filter((p) => p.id !== id));

      await createActivityLog({
        type: 'virtual_printer_deleted',
        message: `Deleted virtual printer "${removed.name}"`,
        details: { id: removed.id },
      });

      spoolEvents.emit(SPOOL_UPDATED, {
        type: 'refresh',
        timestamp: Date.now(),
      });

      return NextResponse.json({ success: true });
    });
  } catch (error) {
    console.error('Error deleting virtual printer:', error);
    return NextResponse.json({ error: 'Failed to delete virtual printer' }, { status: 500 });
  }
}
