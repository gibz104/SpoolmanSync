import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { SpoolmanClient, parseExtraValue } from '@/lib/api/spoolman';
import { HomeAssistantClient } from '@/lib/api/homeassistant';
import { spoolEvents, SPOOL_UPDATED, SpoolUpdateEvent } from '@/lib/events';
import { createActivityLog } from '@/lib/activity-log';
import {
  getWebhookSecret,
  isWebhookAuthEnabled,
  enableWebhookAuth,
  isWebhookAuthPending,
  setWebhookAuthPending,
  isWebhookTokenRotated,
  setWebhookTokenRotated,
  tokensMatch,
  WEBHOOK_TOKEN_HEADER,
} from '@/lib/webhook-secret';
import { isValidTrayUuid, classifyTrayState, isActivePrintState, isPhantomSerialReport } from '@/lib/webhook-helpers';
import { processGlobal } from '@/lib/process-global';
import { trayCarriesSpoolSerial } from '@/lib/creality';
import { applyLocationSync } from '@/lib/spool-location';
import { findVirtualDryerForKey, getVirtualPrinters } from '@/lib/virtual-printers';
import { parseJsonObject } from '@/lib/url-safety';
import {
  NEVER_AUTO_CLEAR_TRAY_KEY,
  NEVER_AUTO_CLEAR_PRINTERS_KEY,
  EMPTY_TRAY_DEBOUNCE_KEY,
  parseNeverAutoClearPrinters,
  parseEmptyTrayDebounceSeconds,
  isAutoClearBlockedByPrinterOptOut,
  scheduleEmptyTrayClear,
  cancelPendingEmptyClear,
} from '@/lib/empty-tray-debounce';

/**
 * Webhook endpoint for Home Assistant automations
 *
 * This endpoint receives tray change events from HA and syncs with Spoolman.
 *
 * Expected payload:
 * {
 *   event: "tray_change",
 *   tray_entity_id: "sensor.x1c_..._tray_1_2",
 *   tray_uuid: "...",  // Bambu spool serial number (unique per spool)
 *   color: "#FFFFFF",
 *   material: "PLA",
 *   remaining_weight: 800
 * }
 */

async function clearRotatedFlagBestEffort(): Promise<void> {
  try {
    if (await isWebhookTokenRotated()) {
      await setWebhookTokenRotated(false);
    }
  } catch (err) {
    console.warn('Could not clear webhook_token_rotated flag:', err);
  }
}

export async function POST(request: NextRequest) {
  try {
    // Webhook authentication: only enforce once token-carrying automations have
    // actually been applied (see isWebhookAuthEnabled). This prevents previewing
    // automations from prematurely rejecting still-deployed tokenless ones, which
    // would silently halt deductions. Fail open if the flag is set but no secret
    // exists (an inconsistent state) rather than blocking legitimate usage.
    if (await isWebhookAuthEnabled()) {
      const configuredSecret = await getWebhookSecret();
      if (configuredSecret) {
        const provided = request.headers.get(WEBHOOK_TOKEN_HEADER);
        if (!tokensMatch(provided, configuredSecret)) {
          return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }
        // Clear any pending token-rotation reminder once HA authenticates with the
        // current secret (e.g. external-mode or manual-restart users who updated secrets.yaml).
        await clearRotatedFlagBestEffort();
      }
    } else if (await isWebhookAuthPending()) {
      // Add-on auto-configure defers auth enforcement until Home Assistant restarts.
      // If the user restarted HA manually outside SpoolmanSync, the first webhook
      // carrying the matching secret proves the new config is live — enable auth now.
      const configuredSecret = await getWebhookSecret();
      const provided = request.headers.get(WEBHOOK_TOKEN_HEADER);
      if (configuredSecret && tokensMatch(provided, configuredSecret)) {
        await enableWebhookAuth();
        await setWebhookAuthPending(false);
        await clearRotatedFlagBestEffort();
      }
    }

    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const body = parsed.data;
    const { event } = body;

    const spoolmanConnection = await prisma.spoolmanConnection.findFirst();

    if (!spoolmanConnection) {
      console.warn('Webhook received but Spoolman not configured');
      return NextResponse.json({ status: 'ignored', reason: 'spoolman not configured' });
    }

    const client = new SpoolmanClient(spoolmanConnection.url);

    // One Home Assistant client for the whole request, made when first needed.
    let haClientPromise: Promise<HomeAssistantClient | null> | null = null;
    const getHaClient = () => (haClientPromise ??= HomeAssistantClient.fromConnection());

    // Resolve entity_id → unique_id (plus platform, entryId, printStatusEntityId) for tray matching.
    // Spool assignments are stored by unique_id (stable across entity renames),
    // but HA automations send entity_ids. This mapping bridges the two.
    let trayRegistry: Map<
      string,
      { uniqueId: string; platform: string; entryId?: string; printStatusEntityId?: string; printStatusEntityIds?: string[] }
    > | null = null;
    const loadTrayRegistry = async () => {
      if (!trayRegistry) {
        try {
          const haClient = await getHaClient();
          if (haClient) {
            trayRegistry = await haClient.getTrayEntityRegistry();
          }
        } catch (err) {
          console.warn('Could not fetch entity registry for unique_id mapping:', err);
        }
        if (!trayRegistry) trayRegistry = new Map();
      }
      return trayRegistry;
    };
    const resolveToUniqueId = async (entityId: string): Promise<string> => {
      return (await loadTrayRegistry()).get(entityId)?.uniqueId || entityId;
    };

    /**
     * Whether a tray's `tray_uuid` may be treated as a per-spool serial.
     *
     * Backstop for installs still running automations generated before Creality
     * stopped sending its material-type code as a tray_uuid: acting on one
     * auto-assigns whichever spool last carried that code. See
     * trayCarriesSpoolSerial for the unknown-platform behaviour.
     */
    const traySupportsSerial = async (entityId: string): Promise<boolean> => {
      return trayCarriesSpoolSerial((await loadTrayRegistry()).get(entityId)?.platform);
    };

    // Wire up the resolver so all SpoolmanClient write paths defensively
    // convert any entity_id in active_tray to a stable unique_id.
    // This prevents race conditions where concurrent Spoolman API calls
    // revert extra fields to stale data containing entity_ids.
    client.setEntityIdResolver(resolveToUniqueId);

    // Wire up location sync (no-op unless the user enabled it). When enabled,
    // auto-assign/auto-clear will also keep Spoolman's native location field in
    // step with the tray the spool is on.
    await applyLocationSync(client);

    // Usage is tracked by SpoolmanSync itself now (src/lib/usage). Automations
    // generated by older versions still post spool_usage until Auto-configure is
    // re-run (or the YAML re-copied); acting on them would charge every print
    // twice, so they are ignored, with one note per printer tray in the log.
    if (event === 'spool_usage') {
      const tray = String(body.active_tray_id ?? '');
      const seen = processGlobal('webhook:legacy-usage', () => new Set<string>());
      if (!seen.has(tray)) {
        seen.add(tray);
        await createActivityLog({
          type: 'usage_attention',
          message: `Ignored a usage report from an old SpoolmanSync automation in Home Assistant${tray ? ` (${tray})` : ''}. `
            + 'SpoolmanSync now tracks usage itself; re-run Auto-configure, or replace the YAML in Home Assistant, to remove the old automation.',
          details: { trayId: tray, usedWeight: body.used_weight, usedLength: body.used_length },
        });
      }
      return NextResponse.json({ status: 'ignored', reason: 'usage is tracked by SpoolmanSync; remove the old usage automation' });
    }

    // Handle tray_change event - auto-assign spool by serial number or handle empty tray
    if (event === 'tray_change') {
      const tray_entity_id = typeof body.tray_entity_id === 'string' ? body.tray_entity_id : '';
      if (!tray_entity_id) {
        return NextResponse.json({ error: 'tray_entity_id is required' }, { status: 400 });
      }
      const tray_uuid = typeof body.tray_uuid === 'string' ? body.tray_uuid : '';
      const name = typeof body.name === 'string' ? body.name : undefined;
      const material = typeof body.material === 'string' ? body.material : '';
      const current_print_state = typeof body.current_print_state === 'string' ? body.current_print_state : undefined;
      const spools = await client.getSpools();

      // Resolve entity_id to unique_id for matching and assignment
      const trayUniqueId = await resolveToUniqueId(tray_entity_id);
      const trayInfo = (await loadTrayRegistry()).get(tray_entity_id);

      const cancelPendingForTray = () => {
        const a = cancelPendingEmptyClear(trayUniqueId);
        const b = trayUniqueId !== tray_entity_id ? cancelPendingEmptyClear(tray_entity_id) : false;
        return a || b;
      };

      // Classify the reported tray state (issue #65) — see classifyTrayState.
      const trayState = classifyTrayState(name);

      if (trayState === 'transient' || trayState === 'unidentified') {
        cancelPendingForTray();
        // An unidentified spool ("?") can stay that way (see classifyTrayState).
        const reason = trayState === 'unidentified' ? 'unidentified_spool' : 'transient_state';
        await createActivityLog({
          type: 'tray_change_ignored',
          message: reason === 'unidentified_spool'
            ? `Tray ${tray_entity_id} has an unidentified spool (name="?"). Assignment kept.`
            : `Ignored transient tray state for ${tray_entity_id} (name="${name}"). Assignment kept.`,
          details: { trayId: tray_entity_id, reason, name },
        });
        return NextResponse.json({ status: 'ignored', reason });
      }

      if (trayState === 'empty') {
        // Opt-out: users with flaky AMS reporting or passive racks (e.g. AMS 3P, #118)
        // can disable auto-clear globally or per printer. RFID auto-matching stays active.
        const clearSettings = await prisma.settings.findMany({
          where: {
            key: {
              in: [NEVER_AUTO_CLEAR_TRAY_KEY, NEVER_AUTO_CLEAR_PRINTERS_KEY, EMPTY_TRAY_DEBOUNCE_KEY],
            },
          },
        });
        const settingsMap = new Map(clearSettings.map((s) => [s.key, s.value]));
        const globalNeverClear = settingsMap.get(NEVER_AUTO_CLEAR_TRAY_KEY) === 'true';
        const disabledPrinters = parseNeverAutoClearPrinters(settingsMap.get(NEVER_AUTO_CLEAR_PRINTERS_KEY));
        const debounceSeconds = parseEmptyTrayDebounceSeconds(settingsMap.get(EMPTY_TRAY_DEBOUNCE_KEY));

        const optOut = isAutoClearBlockedByPrinterOptOut(globalNeverClear, disabledPrinters, trayInfo?.entryId);
        if (optOut.blocked) {
          cancelPendingForTray();
          const scope = optOut.scope ?? 'global';
          const reason = scope === 'unknown_printer' ? 'printer_identity_unknown' : 'auto_clear_disabled';
          await createActivityLog({
            type: 'tray_empty_detected',
            message: scope === 'unknown_printer'
              ? `Tray ${tray_entity_id} reported empty, but could not verify owning printer while per-printer auto-clear exclusions are active. Assignment kept.`
              : scope === 'printer'
                ? `Tray ${tray_entity_id} reported empty, but auto-clear is off for this printer. Assignment kept.`
                : `Tray ${tray_entity_id} reported empty, but auto-clear is off. Assignment kept.`,
            details: {
              trayId: tray_entity_id,
              reason,
              scope,
              ...(trayInfo?.entryId ? { entryId: trayInfo.entryId } : {}),
            },
          });
          return NextResponse.json({ status: 'ignored', reason, scope });
        }

        // During an active print, an empty tray can be a real AMS runout event.
        // Preserve the assignment so the usage tracker can still charge the
        // ran-out spool for what it fed; unassigning it here would leave that
        // usage with no spool to go to.
        if (isActivePrintState(current_print_state)) {
          cancelPendingForTray();
          await createActivityLog({
            type: 'tray_change_ignored',
            message: `Tray ${tray_entity_id} reported empty while printer is ${current_print_state}. Assignment kept for usage tracking.`,
            details: { trayId: tray_entity_id, reason: 'active_print_empty_tray', currentPrintState: current_print_state },
          });
          return NextResponse.json({ status: 'ignored', reason: 'active_print_empty_tray' });
        }

        const findAssignedOnTray = (list: typeof spools) => {
          const jsonTrayId = JSON.stringify(trayUniqueId);
          const byUnique = list.find(s => s.extra?.['active_tray'] === jsonTrayId);
          if (byUnique) return byUnique;
          const jsonEntityId = JSON.stringify(tray_entity_id);
          return list.find(s => s.extra?.['active_tray'] === jsonEntityId);
        };

        // Optional server-side empty-tray debounce (#118, #65): wait before confirming
        // and unassigning so 1-5s loading or LAN reconnect flaps never clear valid
        // assignments. Responds immediately so HA's rest_command never times out.
        if (debounceSeconds > 0) {
          const assignedSpool = findAssignedOnTray(spools);
          if (!assignedSpool) {
            cancelPendingForTray();
            await createActivityLog({
              type: 'tray_empty_detected',
              message: `Detected empty tray: ${tray_entity_id} (no spool was assigned)`,
              details: { trayId: tray_entity_id, reason: 'no_spool_assigned' },
            });
            return NextResponse.json({
              status: 'ignored',
              reason: 'tray empty and no spool was assigned',
            });
          }

          const expectedSpoolId = assignedSpool.id;
          const capturedEntryId = trayInfo?.entryId;
          const capturedStatusIds = trayInfo?.printStatusEntityIds?.length
            ? trayInfo.printStatusEntityIds
            : (trayInfo?.printStatusEntityId ? [trayInfo.printStatusEntityId] : []);

          scheduleEmptyTrayClear(
            trayUniqueId,
            debounceSeconds * 1000,
            async (isCurrent) => {
              if (!isCurrent()) return;

              const latestClearSettings = await prisma.settings.findMany({
                where: {
                  key: { in: [NEVER_AUTO_CLEAR_TRAY_KEY, NEVER_AUTO_CLEAR_PRINTERS_KEY] },
                },
              });
              if (!isCurrent()) return;
              const latestMap = new Map(latestClearSettings.map((s) => [s.key, s.value]));
              const latestGlobal = latestMap.get(NEVER_AUTO_CLEAR_TRAY_KEY) === 'true';
              const latestPrinters = parseNeverAutoClearPrinters(latestMap.get(NEVER_AUTO_CLEAR_PRINTERS_KEY));

              if (latestGlobal) {
                await createActivityLog({
                  type: 'tray_empty_detected',
                  message: `Cancelled debounced clear for ${tray_entity_id}: auto-clear was turned off. Assignment kept.`,
                  details: { trayId: tray_entity_id, reason: 'auto_clear_disabled', scope: 'global', spoolId: expectedSpoolId },
                });
                return;
              }

              try {
                const liveHaClient = await HomeAssistantClient.fromConnection();
                if (!isCurrent()) return;
                if (!liveHaClient) {
                  await createActivityLog({
                    type: 'tray_change_ignored',
                    message: `Could not confirm empty tray ${tray_entity_id} after debounce (Home Assistant not connected). Assignment kept.`,
                    details: { trayId: tray_entity_id, reason: 'ha_unavailable', spoolId: expectedSpoolId },
                  });
                  return;
                }

                // Re-resolve printer identity/status entities if they were unavailable when scheduled
                let resolvedEntryId = capturedEntryId;
                let statusIds = capturedStatusIds;
                let registryFailed = false;
                if ((!resolvedEntryId && latestPrinters.length > 0) || statusIds.length === 0) {
                  try {
                    const liveReg = await liveHaClient.getTrayEntityRegistry();
                    const liveInfo = liveReg.get(tray_entity_id);
                    if (!resolvedEntryId && liveInfo?.entryId) resolvedEntryId = liveInfo.entryId;
                    if (statusIds.length === 0) {
                      statusIds = liveInfo?.printStatusEntityIds?.length
                        ? liveInfo.printStatusEntityIds
                        : (liveInfo?.printStatusEntityId ? [liveInfo.printStatusEntityId] : []);
                    }
                  } catch {
                    registryFailed = true;
                  }
                }
                if (!isCurrent()) return;

                const latestOptOut = isAutoClearBlockedByPrinterOptOut(false, latestPrinters, resolvedEntryId);
                if (latestOptOut.blocked) {
                  await createActivityLog({
                    type: 'tray_empty_detected',
                    message: latestOptOut.scope === 'unknown_printer'
                      ? `Cancelled debounced clear for ${tray_entity_id}: could not verify owning printer while per-printer auto-clear exclusions are active. Assignment kept.`
                      : `Cancelled debounced clear for ${tray_entity_id}: auto-clear is off for this printer. Assignment kept.`,
                    details: {
                      trayId: tray_entity_id,
                      reason: latestOptOut.scope === 'unknown_printer' ? 'printer_identity_unknown' : 'auto_clear_disabled',
                      scope: latestOptOut.scope,
                      spoolId: expectedSpoolId,
                    },
                  });
                  return;
                }

                const live = await liveHaClient.getState(tray_entity_id);
                if (!isCurrent()) return;
                const liveName = (live?.attributes?.name ?? '').toString();
                const liveNameLower = liveName.toLowerCase();
                const liveState = (live?.state ?? '').toString().toLowerCase();
                const stillEmpty = (liveNameLower === 'empty' || liveName === '')
                  && liveState !== 'unavailable' && liveState !== 'unknown';
                if (!stillEmpty) {
                  await createActivityLog({
                    type: 'tray_change_ignored',
                    message: `Tray ${tray_entity_id} recovered before debounce ended. Assignment kept.`,
                    details: { trayId: tray_entity_id, reason: 'tray_no_longer_empty', liveName, liveState, debounceSeconds },
                  });
                  return;
                }

                if (statusIds.length === 0 && registryFailed) {
                  await createActivityLog({
                    type: 'tray_change_ignored',
                    message: `Could not confirm printer idle state for ${tray_entity_id} after debounce (entity registry unavailable). Assignment kept.`,
                    details: { trayId: tray_entity_id, reason: 'print_status_unavailable', spoolId: expectedSpoolId },
                  });
                  return;
                }

                if (statusIds.length > 0) {
                  let readableStatusCount = 0;
                  for (const statusId of statusIds) {
                    try {
                      const statusLive = await liveHaClient.getState(statusId);
                      if (!isCurrent()) return;
                      const stLower = (statusLive?.state ?? '').toString().trim().toLowerCase();
                      if (stLower && stLower !== 'unavailable' && stLower !== 'unknown') {
                        readableStatusCount++;
                      }
                      if (isActivePrintState(statusLive?.state)) {
                        await createActivityLog({
                          type: 'tray_change_ignored',
                          message: `Tray ${tray_entity_id} reported empty while printer is ${statusLive.state}. Assignment kept for usage tracking.`,
                          details: { trayId: tray_entity_id, reason: 'active_print_empty_tray', currentPrintState: statusLive.state },
                        });
                        return;
                      }
                    } catch {
                      // Try remaining candidates (e.g. versioned `_2` entity); fail safe below if none succeeded
                    }
                  }
                  if (!isCurrent()) return;
                  if (readableStatusCount === 0) {
                    await createActivityLog({
                      type: 'tray_change_ignored',
                      message: `Could not confirm printer idle state for ${tray_entity_id} after debounce. Assignment kept.`,
                      details: { trayId: tray_entity_id, reason: 'print_status_unavailable', spoolId: expectedSpoolId },
                    });
                    return;
                  }
                }
              } catch (err) {
                if (!isCurrent()) return;
                console.warn('Could not re-query live HA state after debounce; preserving assignment:', err);
                await createActivityLog({
                  type: 'tray_change_ignored',
                  message: `Could not confirm empty tray ${tray_entity_id} after debounce (Home Assistant unreachable). Assignment kept.`,
                  details: { trayId: tray_entity_id, reason: 'ha_unreachable', spoolId: expectedSpoolId },
                });
                return;
              }

              if (!isCurrent()) return;
              const freshConn = await prisma.spoolmanConnection.findFirst();
              if (!freshConn || !isCurrent()) return;
              const freshClient = new SpoolmanClient(freshConn.url);
              freshClient.setEntityIdResolver(async (id: string) => (id === tray_entity_id ? trayUniqueId : id));
              await applyLocationSync(freshClient);
              if (!isCurrent()) return;

              const freshSpools = await freshClient.getSpools();
              if (!isCurrent()) return;
              const currentAssigned = findAssignedOnTray(freshSpools);
              if (!currentAssigned || currentAssigned.id !== expectedSpoolId) {
                return;
              }

              // Final generation & expected-tray check immediately before mutating Spoolman
              // (guards against concurrent move to another tray or manual re-assign while
              // lazy location sync queries Home Assistant).
              if (!isCurrent()) return;
              const expectedTrays = trayUniqueId !== tray_entity_id
                ? [trayUniqueId, tray_entity_id]
                : [trayUniqueId];
              const outcome = await freshClient.unassignSpoolFromTrayIfOnTray(
                currentAssigned.id,
                expectedTrays,
                isCurrent,
              );
              if (!outcome.unassigned) {
                return;
              }
              console.log(`Tray ${tray_entity_id} remained empty for ${debounceSeconds}s, unassigned spool #${currentAssigned.id}`);

              const updateEvent: SpoolUpdateEvent = {
                type: 'unassign',
                spoolId: currentAssigned.id,
                spoolName: currentAssigned.filament.name,
                trayId: tray_entity_id,
                timestamp: Date.now(),
              };
              spoolEvents.emit(SPOOL_UPDATED, updateEvent);

              await createActivityLog({
                type: 'spool_unassign',
                message: `Auto-unassigned spool #${currentAssigned.id} from ${tray_entity_id} (tray empty after ${debounceSeconds}s debounce)`,
                details: { spoolId: currentAssigned.id, trayId: tray_entity_id, reason: 'tray_empty_debounced', debounceSeconds },
              });
            },
            trayUniqueId !== tray_entity_id ? [tray_entity_id] : [],
          );

          return NextResponse.json({
            status: 'pending',
            action: 'debounce_scheduled',
            spoolId: expectedSpoolId,
            debounceSeconds,
          });
        }

        // Disarm any leftover debounced clear if debounce was just lowered to 0.
        cancelPendingForTray();

        // Defense-in-depth: re-query the live HA state before unassigning. A 4-5s
        // empty flicker (issue #65) will already have reverted to filament by the
        // time we process this event, so we can detect and ignore it. Fail safe:
        // if HA can't confirm the tray is truly empty, preserve the assignment.
        try {
          const haClient = await getHaClient();
          if (haClient) {
            const live = await haClient.getState(tray_entity_id);
            const liveName = (live?.attributes?.name ?? '').toString();
            const liveNameLower = liveName.toLowerCase();
            const liveState = (live?.state ?? '').toString().toLowerCase();
            const stillEmpty = (liveNameLower === 'empty' || liveName === '')
              && liveState !== 'unavailable' && liveState !== 'unknown';
            if (!stillEmpty) {
              await createActivityLog({
                type: 'tray_change_ignored',
                message: `Tray ${tray_entity_id} reported empty, but live state is not empty. Assignment kept.`,
                details: { trayId: tray_entity_id, reason: 'tray_no_longer_empty', liveName, liveState },
              });
              return NextResponse.json({ status: 'ignored', reason: 'tray_no_longer_empty' });
            }
          } else {
            await createActivityLog({
              type: 'tray_change_ignored',
              message: `Could not confirm empty tray ${tray_entity_id} (Home Assistant not connected). Assignment kept.`,
              details: { trayId: tray_entity_id, reason: 'ha_unavailable' },
            });
            return NextResponse.json({ status: 'ignored', reason: 'ha_unavailable' });
          }
        } catch (err) {
          console.warn('Could not re-query live HA state before unassign; preserving assignment:', err);
          await createActivityLog({
            type: 'tray_change_ignored',
            message: `Could not confirm empty tray ${tray_entity_id} (Home Assistant unreachable). Assignment kept.`,
            details: { trayId: tray_entity_id, reason: 'ha_unreachable' },
          });
          return NextResponse.json({ status: 'ignored', reason: 'ha_unreachable' });
        }

        // Auto-unassign any spool currently assigned to this tray (re-verifying the
        // spool is still on this tray right before PATCH so a concurrent move to
        // another tray during the HA check or lazy location discovery is never wiped).
        const assignedSpool = findAssignedOnTray(spools);

        if (assignedSpool) {
          const expectedTrays = trayUniqueId !== tray_entity_id
            ? [trayUniqueId, tray_entity_id]
            : [trayUniqueId];
          const outcome = await client.unassignSpoolFromTrayIfOnTray(assignedSpool.id, expectedTrays);
          if (!outcome.unassigned) {
            return NextResponse.json({
              status: 'ignored',
              reason: 'spool_moved_or_unassigned',
            });
          }
          console.log(`Tray ${tray_entity_id} is now empty, unassigned spool #${assignedSpool.id}`);

          // Emit real-time update event
          const updateEvent: SpoolUpdateEvent = {
            type: 'unassign',
            spoolId: assignedSpool.id,
            spoolName: assignedSpool.filament.name,
            trayId: tray_entity_id,
            timestamp: Date.now(),
          };
          spoolEvents.emit(SPOOL_UPDATED, updateEvent);

          await createActivityLog({
            type: 'spool_unassign',
            message: `Auto-unassigned spool #${assignedSpool.id} from ${tray_entity_id} (tray empty)`,
            details: { spoolId: assignedSpool.id, trayId: tray_entity_id, reason: 'tray_empty' },
          });

          return NextResponse.json({
            status: 'success',
            action: 'unassigned',
            spoolId: assignedSpool.id,
            reason: 'tray_empty',
          });
        }

        // Log the empty tray detection even though no action was taken
        await createActivityLog({
          type: 'tray_empty_detected',
          message: `Detected empty tray: ${tray_entity_id} (no spool was assigned)`,
          details: { trayId: tray_entity_id, reason: 'no_spool_assigned' },
        });

        return NextResponse.json({
          status: 'ignored',
          reason: 'tray empty and no spool was assigned',
        });
      }

      // Tray has filament - try to auto-match by spool serial number
      // Uses the `tag` field (stored when the usage tracker first bills a spool from this tray)
      if (isValidTrayUuid(tray_uuid) && await traySupportsSerial(tray_entity_id)) {
        // Don't trust a serial on a slot that says it is empty, or one that has
        // already changed back (phantom report, see isPhantomSerialReport).
        // Fails open: without Home Assistant the serial is matched as before.
        let live: { attributes?: Record<string, unknown> } | null = null;
        try {
          const haClient = await getHaClient();
          live = haClient ? await haClient.getState(tray_entity_id) : null;
        } catch (err) {
          console.warn('Could not re-query live HA state before serial match:', err);
        }
        if (isPhantomSerialReport(tray_uuid, live)) {
          await createActivityLog({
            type: 'tray_change_ignored',
            message: `Ignored serial ${tray_uuid} on ${tray_entity_id}: slot reports empty or serial no longer present, assignment kept`,
            details: { trayId: tray_entity_id, reason: 'phantom_serial', trayUuid: tray_uuid },
          });
          return NextResponse.json({ status: 'ignored', reason: 'phantom_serial' });
        }

        // Confirmed non-phantom occupied report — cancel any pending empty-tray clear.
        cancelPendingForTray();

        const matchedSpool = await client.findSpoolByTag(tray_uuid);

        if (matchedSpool) {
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
            return NextResponse.json({
              status: 'unchanged',
              spool: matchedSpool,
              matchedBy: 'spool_serial',
            });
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

          // Check if the spool is leaving another tray (cancel any pending empty-tray
          // clear on that previous tray so it cannot race and wipe the new assignment)
          // or leaving a Virtual Printer marked as a dryer (to auto-stamp last_dried).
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

          return NextResponse.json({
            status: 'success',
            spool: matchedSpool,
            matchedBy: 'spool_serial',
            ...(markedDried ? { markedDried: true } : {}),
          });
        }
      } else {
        // Non-RFID / Creality occupied tray report — cancel any pending empty-tray clear.
        cancelPendingForTray();
      }

      // No serial auto-match. This is NOT the same as "no spool is assigned":
      // the only lookup above is by RFID serial (extra.tag), which SpoolmanSync
      // learns on a spool's first tracked print. A spool that is correctly
      // assigned by hand but has never finished a print reaches this branch too,
      // so the message must say what was actually checked — the old wording
      // ("no matching spool") read as a contradiction of the dashboard.
      const assignedSpool =
        spools.find(s => s.extra?.['active_tray'] === JSON.stringify(trayUniqueId)) ??
        spools.find(s => s.extra?.['active_tray'] === JSON.stringify(tray_entity_id));

      const taggedSpoolCount = client.countTaggedSpools(spools);
      const serialState = !isValidTrayUuid(tray_uuid)
        ? 'no_serial_reported'
        : taggedSpoolCount === 0
          ? 'no_spools_have_serials_yet'
          : 'serial_did_not_match_any_spool';

      // Keep RFID/serial language out of the visible message: non-Bambu spools
      // have no serial at all, so "no serial match" reads as a failure where
      // nothing was even attempted. The serialMatch field in details carries
      // the distinction for debugging.
      const message = assignedSpool
        ? `Tray change: ${tray_entity_id}; spool #${assignedSpool.id} remains assigned.`
        : `Tray change: ${tray_entity_id} has filament but no spool is assigned. Assign a spool in SpoolmanSync to track usage.`;

      console.log(`${message} Printer reports: name="${name}", material="${material}", tray_uuid="${tray_uuid}" (${serialState})`);

      // Log to activity log so users can see all tray changes in the webapp
      await createActivityLog({
        type: 'tray_change_detected',
        message,
        details: {
          trayId: tray_entity_id,
          printerReports: { name, material, tray_uuid },
          // Makes the "is this contradicting the dashboard?" question answerable
          // straight from the log entry.
          assignedSpoolId: assignedSpool?.id ?? null,
          serialMatch: serialState,
          taggedSpoolCount,
          action: assignedSpool ? 'existing_assignment_kept' : 'manual_assignment_required',
        },
      });

      // Emit tray_change event so dashboard can refresh and show warning banner
      const updateEvent: SpoolUpdateEvent = {
        type: 'tray_change',
        trayId: tray_entity_id,
        timestamp: Date.now(),
      };
      spoolEvents.emit(SPOOL_UPDATED, updateEvent);

      return NextResponse.json({
        status: 'no_match',
        message: assignedSpool
          ? `Spool #${assignedSpool.id} remains assigned to this tray.`
          : 'No spool is assigned to this tray. Assign a spool in SpoolmanSync to track usage.',
        assignedSpoolId: assignedSpool?.id ?? null,
        serialMatch: serialState,
        printerReports: { name, material, tray_uuid },
      });
    }

    return NextResponse.json({ status: 'ignored', reason: 'unknown event type' });
  } catch (error) {
    console.error('Webhook error:', error);

    await createActivityLog({
      type: 'error',
      message: 'Webhook processing failed',
      details: { error: error instanceof Error ? error.message : String(error) },
    });

    return NextResponse.json({ error: 'Webhook processing failed' }, { status: 500 });
  }
}

// GET endpoint for testing/verification
export async function GET() {
  return NextResponse.json({
    status: 'ok',
    message: 'SpoolmanSync webhook endpoint',
    events: {
      tray_change: {
        description: 'Auto-assign spool by tray_uuid (Bambu spools only)',
        payload: {
          event: 'tray_change',
          tray_entity_id: 'sensor.x1c_..._tray_1',
          tray_uuid: '...',
          color: '#FFFFFF',
          material: 'PLA',
          current_print_state: 'printing',
        },
      },
    },
  });
}
