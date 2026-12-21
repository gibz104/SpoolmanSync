import { NextRequest, NextResponse } from 'next/server';
import { renamedTrayUniqueId } from '@/lib/tray-id';
import prisma from '@/lib/db';
import { HomeAssistantClient } from '@/lib/api/homeassistant';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { getHiddenPrinters } from '@/app/api/printers/setup/route';
import { getVirtualPrinters, virtualPrintersToHAPrinters, migrateVirtualKeys, withVirtualLock } from '@/lib/virtual-printers';
import { detectTrayMismatch } from '@/lib/tray-mismatch';
import { SUGGEST_SPOOLS_KEY, suggestSpoolsForTray } from '@/lib/spool-suggestions';
import { reconcileSpoolLocations } from '@/lib/spool-location';
import { filterHiddenPrinters } from '@/lib/hidden-printers';
import { PRINTER_ORDER_KEY, parsePrinterOrder, sortPrinters } from '@/lib/printer-order';
import { isTrayWritebackEligible } from '@/lib/bambu-writeback';
import { isCrealityTrayWritebackEligible } from '@/lib/creality-writeback';
import { evaluateUnitMoisture, getMoistureConfig, syncHumidityAlerts, type EnrichedPrinterForMoisture } from '@/lib/moisture';
import { isNetworkError } from '@/lib/network-error';
import { scanLoadedRfidSpools } from '@/lib/rfid-spools';

export async function GET(request?: NextRequest) {
  try {
    const discoverOnly = request?.nextUrl?.searchParams.get('discoverOnly') === 'true';
    const haClient = await HomeAssistantClient.fromConnection();
    const spoolmanConnection = discoverOnly ? null : await prisma.spoolmanConnection.findFirst();

    if (!haClient) {
      return NextResponse.json({ error: 'Home Assistant not configured' }, { status: 400 });
    }

    let allPrinters: Awaited<ReturnType<typeof haClient.discoverPrinters>>;
    try {
      allPrinters = await haClient.discoverPrinters();
    } catch (haError) {
      console.error('Error discovering printers from Home Assistant:', haError);
      const rawMsg = haError instanceof Error ? haError.message : '';
      let message = 'Could not load printers from Home Assistant. Check your Home Assistant connection and logs.';
      if (isNetworkError(haError)) {
        message = 'Could not reach Home Assistant to load printers. Check your Home Assistant connection and logs.';
      } else if (/websocket|auth/i.test(rawMsg)) {
        message = 'Home Assistant WebSocket or authentication failed while loading printers. Check your Home Assistant connection and logs.';
      }
      return NextResponse.json({ error: message }, { status: 502 });
    }

    // Filter out printers removed from SpoolmanSync, by config entry id (#86)
    const hiddenPrintersList = await getHiddenPrinters();
    const printers = filterHiddenPrinters(allPrinters, hiddenPrintersList);
    if (allPrinters.length > 0 && printers.length === 0) {
      console.warn(
        `[Printers] All ${allPrinters.length} discovered printer(s) are hidden in SpoolmanSync settings (hidden entry_ids: ${hiddenPrintersList.map(h => h.entryId).join(', ') || 'none'}).`
      );
    }

    // Used by the Automations page to check whether real Home Assistant printers
    // exist without coupling that check to Spoolman availability or virtual printers.
    if (discoverOnly) {
      return NextResponse.json({ printers });
    }

    // Merge in user-defined virtual printers (dry boxes / dryers, issue #67).
    // They have no HA printer entity and no automation record, so they're enriched
    // with spool data (and any linked HA humidity/temperature sensors) below.
    const storedVirtualPrinters = await getVirtualPrinters();
    let virtualSensorStates: Map<string, Awaited<ReturnType<typeof haClient.getStates>>[number]> | undefined;
    const linkedSensorIds = [...new Set(
      storedVirtualPrinters.flatMap((vp) => [vp.humidityEntityId, vp.temperatureEntityId].filter((id): id is string => Boolean(id)))
    )];
    if (linkedSensorIds.length > 0) {
      try {
        const states = await haClient.getStatesForEntities(linkedSensorIds);
        virtualSensorStates = new Map(states.map((s) => [s.entity_id, s]));
      } catch (err) {
        console.warn('Could not read HA sensor states for virtual printers:', err);
      }
    }
    const virtualPrinters = virtualPrintersToHAPrinters(storedVirtualPrinters, virtualSensorStates);
    printers.push(...virtualPrinters);

    // If Spoolman is configured, enrich with spool data
    if (spoolmanConnection) {
      const spoolmanClient = new SpoolmanClient(spoolmanConnection.url);

      let spools: Awaited<ReturnType<typeof spoolmanClient.getSpools>>;
      try {
        // One-time: migrate legacy virtual-slot keys to the friendly format before
        // we match assignments, so re-keyed spools resolve to their virtual slots.
        // Serialized so it can't clobber a concurrent virtual-printer mutation.
        await withVirtualLock(() => migrateVirtualKeys(spoolmanClient));

        spools = await spoolmanClient.getSpools();
      } catch (spoolmanError) {
        console.error('Error loading spools from Spoolman:', spoolmanError);
        const rawMsg = spoolmanError instanceof Error ? spoolmanError.message : '';
        const hostGuard = /SPOOLMAN_ALLOWED_HOSTS|unknown host|does not answer to/i.test(rawMsg);
        return NextResponse.json(
          {
            error: hostGuard
              ? 'Spoolman refused this hostname. Add it to SPOOLMAN_ALLOWED_HOSTS in Spoolman and refresh.'
              : 'Could not load spools from Spoolman. Check your Spoolman URL and connection in Settings.',
          },
          { status: 502 }
        );
      }

      // Refresh the inventory returned to the dashboard if the RFID scan changed it.
      try {
        const scan = await scanLoadedRfidSpools({ ha: haClient, printers, client: spoolmanClient, spools });
        if (scan.changed) spools = await spoolmanClient.getSpools();
      } catch (err) {
        console.warn('RFID spool reconcile failed (non-fatal):', err);
      }

      // Build entity_id → unique_id map from discovered trays for migration.
      // This map includes CURRENT entity_ids only. For renamed entities,
      // the old entity_id won't be in this map — we handle that with
      // a fallback unique_id-suffix match below.
      const entityIdToUniqueId = new Map<string, string>();
      // Also build a set of all known unique_ids for fallback matching
      const allUniqueIds = new Set<string>();
      for (const printer of printers) {
        // Skip virtual printers: their friendly keys (virtual_<name>_tray_N) end
        // in _tray_N and would otherwise become a target for the renamed-real-tray
        // suffix-fallback below, which could re-point a real spool onto a dry box.
        if (printer.is_virtual) continue;
        for (const ams of printer.ams_units) {
          for (const tray of ams.trays) {
            if (tray.unique_id) {
              entityIdToUniqueId.set(tray.entity_id, tray.unique_id);
              allUniqueIds.add(tray.unique_id);
            }
          }
        }
        for (const ext of printer.external_spools) {
          if (ext.unique_id) {
            entityIdToUniqueId.set(ext.entity_id, ext.unique_id);
            allUniqueIds.add(ext.unique_id);
          }
        }
      }

      // Set up resolver so any SpoolmanClient writes also sanitize
      spoolmanClient.setEntityIdResolver(async (entityId: string) => {
        return entityIdToUniqueId.get(entityId) || entityId;
      });

      // Build tray-spool map and migrate entity_id → unique_id in one pass.
      // On upgrade, existing spools have entity_ids stored in active_tray.
      // Convert them to stable unique_ids so assignments survive entity renames.
      // After the first run, all values are already unique_ids, so the
      // startsWith('sensor.') check short-circuits and no API calls are made.
      const traySpoolMap = new Map<string, typeof spools[0]>();
      for (const spool of spools) {
        const raw = spool.extra?.['active_tray'];
        if (!raw || raw === '' || raw === 'null' || raw === '""' || raw === '\"\"') continue;
        let cleanId = raw.replace(/^"|"$/g, '');
        if (!cleanId) continue;

        // Migrate: if it's an entity_id, convert to unique_id
        if (cleanId.startsWith('sensor.')) {
          // Try exact match first (entity hasn't been renamed)
          let uniqueId = entityIdToUniqueId.get(cleanId);

          // Fallback: the entity was renamed, so the old entity_id isn't in the map.
          uniqueId ??= renamedTrayUniqueId(cleanId, allUniqueIds);

          if (uniqueId) {
            const newExtra: Record<string, string> = {};
            if (spool.extra) {
              for (const [key, value] of Object.entries(spool.extra)) {
                newExtra[key] = value;
              }
            }
            newExtra['active_tray'] = JSON.stringify(uniqueId);
            await spoolmanClient.updateSpool(spool.id, { extra: newExtra });
            spool.extra!['active_tray'] = JSON.stringify(uniqueId);
            cleanId = uniqueId;
            console.log(`[Migration] Spool #${spool.id}: active_tray converted from entity_id to unique_id`);
          }
        }

        traySpoolMap.set(cleanId, spool);
      }

      // Heal stale location labels after a printer rename in HA. Locations are
      // only written at assignment time, so without this a renamed printer left
      // every assigned spool parked under the old name until manually
      // re-assigned. Runs AFTER the entity_id → unique_id migration above so
      // just-migrated assignments resolve in the same load, and BEFORE
      // enrichment so the response carries the healed locations. Hand-set
      // locations are never touched (see reconcileSpoolLocations).
      try {
        await reconcileSpoolLocations(spoolmanClient, printers, spools);
      } catch (err) {
        console.warn('Location label reconcile failed (non-fatal):', err);
      }

      // Opt-out for tags whose reported color doesn't describe the physical
      // spool (issue #79). Read once, not per tray.
      const ignoreColorSetting = await prisma.settings.findUnique({ where: { key: 'ignore_color_mismatch' } });
      const ignoreColor = ignoreColorSetting?.value === 'true';

      // Opt-in: spools that could be a Bambu spool whose serial no spool has
      // yet, listed first in the tray's assignment dialog (issue #104).
      const suggestSetting = await prisma.settings.findUnique({ where: { key: SUGGEST_SPOOLS_KEY } });
      const suggest = suggestSetting?.value === 'true';
      const moistureConfig = await getMoistureConfig();

      // Enrich printer data with spool info, mismatch detection, Bambu write-back
      // eligibility, and per-unit moisture summaries.
      const virtualWithHumidity = new Set(
        storedVirtualPrinters.filter((vp) => Boolean(vp.humidityEntityId)).map((vp) => `virtual_${vp.id}`)
      );
      const enrichedForMoisture: EnrichedPrinterForMoisture[] = [];

      for (const printer of printers) {
        const moistureUnits: EnrichedPrinterForMoisture['ams_units'] = [];
        for (const ams of printer.ams_units) {
          const assignedInUnit: Array<{ trayKey: string; spool: typeof spools[0] }> = [];
          for (const tray of ams.trays) {
            const trayKey = tray.unique_id || tray.entity_id;
            const assignedSpool = (tray.unique_id ? traySpoolMap.get(tray.unique_id) : undefined)
              ?? traySpoolMap.get(tray.entity_id);
            const trayRecord = tray as unknown as Record<string, unknown>;
            if (isTrayWritebackEligible(printer, tray) || isCrealityTrayWritebackEligible(printer, tray)) {
              trayRecord.can_sync_to_printer = true;
            }

            if (assignedSpool) {
              trayRecord.assigned_spool = assignedSpool;
              assignedInUnit.push({ trayKey, spool: assignedSpool });

              const mismatch = detectTrayMismatch(tray, assignedSpool, { brand: printer.brand, ignoreColor });
              if (mismatch) {
                trayRecord.mismatch = mismatch;
              }
            }
            if (suggest) {
              const suggested = suggestSpoolsForTray(tray, trayKey, printer.brand, spools);
              if (suggested.length > 0) trayRecord.suggested_spool_ids = suggested.map(s => s.id);
            }
          }

          const moisture = evaluateUnitMoisture(ams.environment, assignedInUnit, moistureConfig.overrideMaxHumidity);
          if (moisture) {
            (ams as unknown as Record<string, unknown>).moisture = moisture;
          }
          const sensorMissing = printer.is_virtual
            ? virtualWithHumidity.has(printer.prefix) && typeof moisture?.effectiveHumidityPercent !== 'number'
            : typeof moisture?.effectiveHumidityPercent !== 'number';
          moistureUnits.push({
            ...ams,
            moisture,
            assignedTrays: assignedInUnit,
            sensorMissing,
          });
        }
        enrichedForMoisture.push({
          name: printer.name,
          prefix: printer.prefix,
          ams_units: moistureUnits,
        });
        for (const extSpool of printer.external_spools) {
          const assignedSpool = (extSpool.unique_id ? traySpoolMap.get(extSpool.unique_id) : undefined)
            ?? traySpoolMap.get(extSpool.entity_id);
          const extRecord = extSpool as unknown as Record<string, unknown>;
          if (isTrayWritebackEligible(printer, extSpool) || isCrealityTrayWritebackEligible(printer, extSpool)) {
            extRecord.can_sync_to_printer = true;
          }
          if (assignedSpool) {
            extRecord.assigned_spool = assignedSpool;
          }
          if (suggest) {
            const suggested = suggestSpoolsForTray(extSpool, extSpool.unique_id || extSpool.entity_id, printer.brand, spools);
            if (suggested.length > 0) extRecord.suggested_spool_ids = suggested.map(s => s.id);
          }
        }
      }

      // Evaluate & dispatch/dismiss high-humidity alerts asynchronously (non-blocking).
      void syncHumidityAlerts(enrichedForMoisture)
        .catch((err) => console.warn('Humidity alert check failed (non-fatal):', err));
    }

    // Check if automations are stale (entity_ids changed or new trays added)
    // Only check printers that are in-scope (not hidden) AND have automation records
    let automationsStale = false;
    try {
      const automations = await prisma.automation.findMany();
      if (automations.length > 0) {
        // Build a map of printer prefix → configured tray entity_ids
        // Automation haAutomationId format: spoolmansync_update_spool_{prefix}
        const configuredByPrefix = new Map<string, Set<string>>();
        for (const automation of automations) {
          const prefix = automation.haAutomationId.replace('spoolmansync_update_spool_', '');
          const ids = new Set<string>();
          for (const id of automation.trayId.split(',')) {
            if (id.trim()) ids.add(id.trim());
          }
          configuredByPrefix.set(prefix, ids);
        }

        // For each in-scope printer that has an automation record, compare entity_ids
        for (const printer of printers) {
          const configuredIds = configuredByPrefix.get(printer.prefix);
          if (!configuredIds) continue; // No automation record for this printer — skip

          // Collect current tray entity_ids for this printer
          const currentIds = new Set<string>();
          for (const ams of printer.ams_units) {
            for (const tray of ams.trays) {
              currentIds.add(tray.entity_id);
            }
          }
          for (const ext of printer.external_spools) {
            currentIds.add(ext.entity_id);
          }

          // Stale: a configured entity_id no longer exists (renamed or removed)
          for (const id of configuredIds) {
            if (!currentIds.has(id)) { automationsStale = true; break; }
          }
          if (automationsStale) break;

          // Missing: a current entity_id isn't covered by automations (new AMS/tray)
          for (const id of currentIds) {
            if (!configuredIds.has(id)) { automationsStale = true; break; }
          }
          if (automationsStale) break;
        }
      }
    } catch {
      // Non-critical check, don't block the response
    }

    // In the order the user put them in on the dashboard (#105).
    const order = await prisma.settings.findUnique({ where: { key: PRINTER_ORDER_KEY } });
    return NextResponse.json({ printers: sortPrinters(printers, parsePrinterOrder(order?.value)), automationsStale });
  } catch (error) {
    console.error('Error fetching printers:', error);
    return NextResponse.json({ error: 'Failed to fetch printers' }, { status: 500 });
  }
}
