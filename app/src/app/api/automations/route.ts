import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { HomeAssistantClient, isEmbeddedMode, isAddonMode } from '@/lib/api/homeassistant';
import {
  generateHAConfig, mergeAutomations,
  detectPackagesConfig, addPackagesDirective, addPackageEntry,
  repairDuplicatePackagesDirective,
  stripSpoolmanSyncConfig, toPackageFileContent,
  upsertSecretEntry, HA_SECRET_KEY,
  type MissingEntityReport,
} from '@/lib/ha-config-generator';
import { createActivityLog } from '@/lib/activity-log';
import { getHiddenPrinters } from '@/app/api/printers/setup/route';
import { filterHiddenPrinters } from '@/lib/hidden-printers';
import {
  getOrCreateWebhookSecret,
  isWebhookAuthEnabled,
  enableWebhookAuth,
  isWebhookAuthPending,
  setWebhookAuthPending,
  setWebhookTokenRotated,
  getUseHaSecrets,
  setUseHaSecrets,
} from '@/lib/webhook-secret';
import { parseJsonObject, parseServiceUrl } from '@/lib/url-safety';
import * as fs from 'fs/promises';

interface FileSnapshot {
  existed: boolean;
  pathExisted: boolean;
  content: string;
}

/**
 * Snapshot a config file before mutating it so rollback can restore or remove it.
 * Uses lstat on ENOENT so a dangling symlink is recognized as an existing path
 * and is never unlinked during rollback.
 */
async function snapshotFile(filePath: string): Promise<FileSnapshot> {
  try {
    const content = await fs.readFile(/*turbopackIgnore: true*/ filePath, 'utf-8');
    return { existed: true, pathExisted: true, content };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT') throw err;
    try {
      await fs.lstat(/*turbopackIgnore: true*/ filePath);
      return { existed: false, pathExisted: true, content: '' };
    } catch (lstatErr) {
      const lstatCode = (lstatErr as NodeJS.ErrnoException | null)?.code;
      if (lstatCode !== 'ENOENT') throw lstatErr;
      return { existed: false, pathExisted: false, content: '' };
    }
  }
}

async function revertFile(
  filePath: string,
  snapshot: FileSnapshot,
  label: string,
  failures: string[],
): Promise<void> {
  try {
    if (snapshot.existed) {
      await fs.writeFile(/*turbopackIgnore: true*/ filePath, snapshot.content, 'utf-8');
    } else if (!snapshot.pathExisted) {
      await fs.unlink(/*turbopackIgnore: true*/ filePath);
    }
    console.log(`Reverted ${label}`);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (snapshot.existed || code !== 'ENOENT') {
      console.error(`Failed to revert ${label}:`, err);
      failures.push(label);
    }
  }
}


/**
 * Record any printer-level entities discovery couldn't find.
 *
 * Without this the only trace is a console.warn on the server, so a printer whose
 * `print_weight` is missing looks identical to a healthy one right up until the
 * user notices weight is never deducted. Writing it to the activity log puts it
 * on the Logs page where it is actually findable.
 */
async function logMissingEntities(missing: MissingEntityReport[]): Promise<void> {
  if (missing.length === 0) return;

  const breaking = missing.filter(m => m.breaksUsageTracking);
  const summary = missing
    .map(m => `${m.name || m.prefix} (${m.missing.join(', ')})`)
    .join('; ');

  await createActivityLog({
    type: 'error',
    message: breaking.length > 0
      ? `Usage tracking disabled for ${breaking.length} printer(s). Missing Home Assistant entities: ${summary}`
      : `Missing Home Assistant entities: ${summary}`,
    details: { missingEntities: missing },
  });
}

export async function GET() {
  try {
    const automations = await prisma.automation.findMany({
      orderBy: { createdAt: 'desc' },
    });

    // In addon mode, HA is always connected via Supervisor
    const haConnected = isAddonMode() || !!(await prisma.hAConnection.findFirst());
    const embeddedMode = isEmbeddedMode();
    const addonMode = isAddonMode();
    const useHaSecrets = await getUseHaSecrets();

    return NextResponse.json({
      automations,
      haConnected,
      embeddedMode,
      addonMode,
      useHaSecrets,
      configured: automations.length > 0,
    });
  } catch (error) {
    console.error('Error fetching automations:', error);
    return NextResponse.json({ error: 'Failed to fetch automations' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const body = parsed.data;
    const action = body.action;
    const webhookUrl = typeof body.webhookUrl === 'string' ? body.webhookUrl : '';

    if (action === 'set-use-secrets') {
      const enabled = body.useSecrets === true;
      await setUseHaSecrets(enabled);
      return NextResponse.json({ success: true, useHaSecrets: enabled });
    }

    const haClient = await HomeAssistantClient.fromConnection();
    if (!haClient) {
      return NextResponse.json({ error: 'Home Assistant not configured' }, { status: 400 });
    }

    if (action === 'discover') {
      if (isEmbeddedMode() || isAddonMode()) {
        return NextResponse.json({
          error: 'Manual configuration preview is only available in external mode',
        }, { status: 400 });
      }

      const validWebhookUrl = parseServiceUrl(webhookUrl);
      if (!validWebhookUrl) {
        return NextResponse.json({
          error: 'A valid http:// or https:// webhook URL is required',
        }, { status: 400 });
      }

      // Discover printers and trays, filtering out any removed from SpoolmanSync.
      // By config entry id (#86) - matching the entry title as a substring also
      // dropped printers whose serial merely contained it, which here means
      // generating automations that silently leave those printers untracked.
      const allDiscovered = await haClient.discoverPrinters();
      const printers = filterHiddenPrinters(allDiscovered, await getHiddenPrinters());

      if (printers.length === 0) {
        return NextResponse.json({
          error: 'No Bambu Lab printers found. Please ensure ha-bambulab is configured and printers are added in SpoolmanSync Settings.',
        }, { status: 400 });
      }

      const useSecrets = typeof body.useSecrets === 'boolean'
        ? (await setUseHaSecrets(body.useSecrets), body.useSecrets)
        : await getUseHaSecrets();

      // Use the same config generator as embedded mode for consistency.
      // Generate/inject the webhook secret so the produced automations authenticate.
      const webhookSecret = await getOrCreateWebhookSecret();
      const config = generateHAConfig(printers, validWebhookUrl, webhookSecret, { useSecrets });

      // Return printer registration data so the frontend can register
      // automations in the same per-printer format as auto-configure
      const printerRegistrations = printers.map(p => ({
        prefix: p.prefix,
        name: p.name,
        trayIds: [
          ...p.ams_units.flatMap(ams => ams.trays.map(t => t.entity_id)),
          ...p.external_spools.map(es => es.entity_id),
        ],
      }));

      await logMissingEntities(config.missingEntities);

      return NextResponse.json({
        trayCount: config.trayCount,
        printerCount: config.printerCount,
        automationsYaml: config.automationsYaml,
        configurationYaml: config.configurationAdditions,
        secretsYaml: config.secretsYaml,
        useHaSecrets: useSecrets,
        printerRegistrations,
        missingEntities: config.missingEntities,
      });
    }

    if (action === 'register') {
      // Register automations in our database (after user applies to HA)
      // Uses same per-printer format as auto-configure for consistent stale detection
      const rawRegistrations = body.printerRegistrations;
      if (
        !Array.isArray(rawRegistrations) ||
        !rawRegistrations.every(
          (r): r is { prefix: string; name: string; trayIds: string[] } =>
            !!r &&
            typeof r === 'object' &&
            !Array.isArray(r) &&
            typeof (r as Record<string, unknown>).prefix === 'string' &&
            typeof (r as Record<string, unknown>).name === 'string' &&
            Array.isArray((r as Record<string, unknown>).trayIds) &&
            ((r as Record<string, unknown>).trayIds as unknown[]).every((id) => typeof id === 'string'),
        )
      ) {
        return NextResponse.json({ error: 'printerRegistrations must be an array of printer entries' }, { status: 400 });
      }
      const printerRegistrations = rawRegistrations;

      const currentAutomationIds: string[] = [];
      for (const reg of printerRegistrations) {
        const automationId = `spoolmansync_update_spool_${reg.prefix}`;
        currentAutomationIds.push(automationId);

        await prisma.automation.upsert({
          where: { haAutomationId: automationId },
          create: {
            haAutomationId: automationId,
            trayId: reg.trayIds.join(','),
            printerId: reg.name,
          },
          update: {
            trayId: reg.trayIds.join(','),
            printerId: reg.name,
          },
        });
      }

      // Clean up stale automation records for printers no longer present
      const staleRecords = await prisma.automation.findMany({
        where: {
          haAutomationId: { startsWith: 'spoolmansync_update_spool_' },
          NOT: { haAutomationId: { in: currentAutomationIds } },
        },
      });
      if (staleRecords.length > 0) {
        await prisma.automation.deleteMany({
          where: { id: { in: staleRecords.map(r => r.id) } },
        });
      }

      // Also clean up any legacy external-mode-configured records
      await prisma.automation.deleteMany({
        where: { haAutomationId: 'spoolmansync_external-mode-configured' },
      });

      // The token-carrying automations are now applied — begin enforcing the
      // webhook secret. (Done here, not at preview time, so deductions never break.)
      await enableWebhookAuth();
      await setWebhookAuthPending(false);
      await setWebhookTokenRotated(false);

      const totalTrays = printerRegistrations.reduce((sum: number, r: { trayIds: string[] }) => sum + r.trayIds.length, 0);
      await createActivityLog({
        type: 'automation_created',
        message: `Registered ${printerRegistrations.length} printer(s), ${totalTrays} tray(s)`,
        details: { printerRegistrations },
      });

      return NextResponse.json({ success: true, count: printerRegistrations.length });
    }

    if (action === 'auto-configure') {
      // Auto-configure HA in embedded or addon mode
      if (!isEmbeddedMode() && !isAddonMode()) {
        return NextResponse.json({
          error: 'Auto-configure is only available in embedded or add-on mode',
        }, { status: 400 });
      }

      // Same entry-id filter as the discover action above (#86): a printer that
      // was never removed must keep its automations.
      const allPrinters = await haClient.discoverPrinters();
      const printers = filterHiddenPrinters(allPrinters, await getHiddenPrinters());

      if (printers.length === 0) {
        return NextResponse.json({
          error: 'No Bambu Lab printers found. Please add a printer in SpoolmanSync Settings first.',
        }, { status: 400 });
      }

      // Generate webhook URL
      // Addon mode: host networking, HA Core and addon share localhost
      // Embedded mode: Docker network hostname
      const addonPort = process.env.DIRECT_ACCESS_PORT || '3000';
      const internalWebhookUrl = isAddonMode()
        ? `http://127.0.0.1:${addonPort}/api/webhook`
        : 'http://spoolmansync-app:3000/api/webhook';

      const useSecrets = typeof body.useSecrets === 'boolean'
        ? (await setUseHaSecrets(body.useSecrets), body.useSecrets)
        : await getUseHaSecrets();

      // Generate configuration. Generate/inject the webhook secret so the
      // produced automations authenticate to the webhook.
      const webhookSecret = await getOrCreateWebhookSecret();
      const config = generateHAConfig(printers, internalWebhookUrl, webhookSecret, { useSecrets });

      // Write config files to HA config directory
      // Addon mode: /config/ (mounted via config:rw mapping)
      // Embedded mode: /ha-config/ (Docker volume mount)
      const haConfigPath = isAddonMode() ? '/config' : '/ha-config';
      const automationsPath = `${haConfigPath}/automations.yaml`;
      const configPath = `${haConfigPath}/configuration.yaml`;
      const secretsPath = `${haConfigPath}/secrets.yaml`;

      let secretsSnapshot: FileSnapshot | null = null;
      let automationsSnapshot: FileSnapshot | null = null;
      let configSnapshot: FileSnapshot | null = null;
      let packageSnapshot: FileSnapshot | null = null;
      let packageFilePath = '';
      let automationsWritten = false;
      let packageWritten = false;
      let secretsWritten = false;
      let configWritten = false;

      const rollback = async (): Promise<string[]> => {
        const failures: string[] = [];
        if (configWritten && configSnapshot) {
          await revertFile(configPath, configSnapshot, 'configuration.yaml', failures);
        }
        if (packageWritten && packageFilePath && packageSnapshot) {
          await revertFile(packageFilePath, packageSnapshot, packageFilePath, failures);
        }
        if (secretsWritten && secretsSnapshot) {
          await revertFile(secretsPath, secretsSnapshot, 'secrets.yaml', failures);
        }
        if (automationsWritten && automationsSnapshot) {
          await revertFile(automationsPath, automationsSnapshot, 'automations.yaml', failures);
        }
        return failures;
      };

      try {
        // Validate secrets.yaml upfront before modifying any files (#110).
        let nextSecretsContent = '';
        if (useSecrets) {
          secretsSnapshot = await snapshotFile(secretsPath);
          const secretResult = upsertSecretEntry(secretsSnapshot.content, HA_SECRET_KEY, webhookSecret);
          if (secretResult.conflict) {
            return NextResponse.json({
              error: `Cannot configure automatically: ${secretResult.conflict}.`,
            }, { status: 400 });
          }
          nextSecretsContent = secretResult.content;
        }

        // Read existing configuration.yaml and resolve all package/directive
        // conflicts BEFORE mutating any file on disk (prevents partial writes
        // and split-config !secret references without a matching secrets entry).
        configSnapshot = await snapshotFile(configPath);
        const existingConfig = configSnapshot.content;
        if (!configSnapshot.existed) {
          console.log('No existing configuration.yaml found');
        }

        // Both modes write a package rather than top-level keys, which would
        // collide with any the user already has (HA keeps the last of a
        // duplicate key, so theirs silently stopped loading), and which works
        // when users split their config with !include directives.

        // Step 1: Strip the block versions before packages appended to
        // configuration.yaml, which also held the old usage-tracking helpers.
        let cleanedConfig = stripSpoolmanSyncConfig(existingConfig);
        if (cleanedConfig !== existingConfig) {
          console.log('Stripped legacy SpoolmanSync config block from configuration.yaml');
        }

        // Step 1b: Repair the duplicate-packages state older versions could
        // create (issue #73): our directive inserted alongside the user's own
        // packages: line. Remove ours so detection below finds theirs and the
        // package file lands in the directory HA actually loads.
        const repair = repairDuplicatePackagesDirective(cleanedConfig);
        if (repair.repaired) {
          cleanedConfig = repair.content;
          console.log('Removed duplicate SpoolmanSync packages directive from configuration.yaml (issue #73 repair)');
        }

        // Step 2: Detect current packages configuration style and target path
        const packagesConfig = detectPackagesConfig(cleanedConfig);
        console.log(`Detected packages style: ${packagesConfig.style}`);

        let packageDirPath: string | null = null;
        if (packagesConfig.style === 'directory') {
          packageDirPath = `${haConfigPath}/${packagesConfig.directoryPath}`;
          packageFilePath = `${packageDirPath}/spoolmansync.yaml`;
        } else if (packagesConfig.style === 'named') {
          packageFilePath = `${haConfigPath}/spoolmansync_package.yaml`;
        } else {
          // No packages: create the directory and add the directive
          packageDirPath = `${haConfigPath}/packages`;
          packageFilePath = `${packageDirPath}/spoolmansync.yaml`;
        }

        // Step 3: Compute configuration.yaml changes and fail loudly on any
        // conflict BEFORE touching automations.yaml, packageFilePath, or secrets.yaml.
        let finalConfig = cleanedConfig;
        let configModified = cleanedConfig !== existingConfig; // true if legacy block was stripped or repaired

        if (packagesConfig.style === 'none') {
          // Scenario A: add packages directive. This REFUSES rather than
          // inserting a duplicate when an unrecognized packages: entry already
          // exists (issue #73).
          const directiveResult = addPackagesDirective(finalConfig);
          if (directiveResult.conflict) {
            return NextResponse.json({
              error: `Cannot configure automatically: ${directiveResult.conflict}. ` +
                `No configuration files were modified; configure a packages entry that loads ${packageFilePath}, ` +
                'or share your configuration.yaml formatting at https://github.com/gibz104/SpoolmanSync/issues so detection can be improved.',
            }, { status: 400 });
          }
          finalConfig = directiveResult.content;
          configModified = true;
        } else if (packagesConfig.style === 'named' && !packagesConfig.hasSpoolmansync) {
          // Scenario C: add spoolmansync entry under existing packages block
          const withEntry = addPackageEntry(finalConfig, packagesConfig);
          if (withEntry === finalConfig) {
            return NextResponse.json({
              error: 'Cannot configure automatically: configuration.yaml has a packages: block SpoolmanSync could not add an entry to. ' +
                'No configuration files were modified; add "spoolmansync: !include spoolmansync_package.yaml" under your packages: block yourself, ' +
                'or share your configuration.yaml formatting at https://github.com/gibz104/SpoolmanSync/issues so detection can be improved.',
            }, { status: 400 });
          }
          finalConfig = withEntry;
          configModified = true;
        }

        // Snapshot remaining target files before any writes.
        automationsSnapshot = await snapshotFile(automationsPath);
        if (!automationsSnapshot.existed) {
          console.log('No existing automations.yaml found');
        }
        packageSnapshot = await snapshotFile(packageFilePath);

        // Step 4: Write automations.yaml (preserves user-created automations)
        const mergedAutomationsContent = mergeAutomations(automationsSnapshot.content, config.automationsYaml);
        automationsWritten = true;
        await fs.writeFile(automationsPath, mergedAutomationsContent, 'utf-8');
        console.log('Wrote automations.yaml');

        // Step 5: Write package file
        if (packageDirPath) {
          await fs.mkdir(packageDirPath, { recursive: true });
        }
        const packageContent = toPackageFileContent(config.configurationAdditions);
        packageWritten = true;
        await fs.writeFile(/*turbopackIgnore: true*/ packageFilePath, packageContent, 'utf-8');
        console.log(`Wrote package file: ${packageFilePath}`);

        // Step 6: Write secrets.yaml when !secret mode is enabled (#110).
        // Never write a secrets.yaml.bak file (it could sit outside .gitignore);
        // keep the original contents in memory for rollback if checkConfig fails.
        if (useSecrets && secretsSnapshot) {
          secretsWritten = true;
          if (secretsSnapshot.existed) {
            await fs.writeFile(secretsPath, nextSecretsContent, 'utf-8');
          } else {
            await fs.writeFile(secretsPath, nextSecretsContent, { encoding: 'utf-8', mode: 0o600 });
          }
          console.log('Updated secrets.yaml');
        }

        if (configModified) {
          // Back up before writing
          await fs.writeFile(`${configPath}.bak`, existingConfig, 'utf-8');
          console.log('Backed up configuration.yaml to configuration.yaml.bak');

          configWritten = true;
          await fs.writeFile(configPath, finalConfig, 'utf-8');
          console.log('Wrote modified configuration.yaml');
        }

        if (configModified || secretsWritten) {
          // Validate configuration via HA API.
          // Keep try/catch narrowly around checkConfig() alone so rollback errors
          // are never caught as an unsupported check_config endpoint.
          let checkResult: Awaited<ReturnType<typeof haClient.checkConfig>> | null = null;
          try {
            checkResult = await haClient.checkConfig();
          } catch (validationError) {
            console.warn('Could not validate configuration (HA may not support check_config):', validationError);
            // Continue anyway: the config was written and backed up
          }

          if (checkResult) {
            if (checkResult.result === 'invalid') {
              console.error('Configuration validation failed:', checkResult.errors);
              const rollbackFailures = await rollback();
              if (rollbackFailures.length > 0) {
                return NextResponse.json({
                  error: `Configuration validation failed and some files could not be restored (${rollbackFailures.join(', ')}). Error: ${checkResult.errors}`,
                }, { status: 500 });
              }
              return NextResponse.json({
                error: `Configuration validation failed. Previous configuration files have been restored. Error: ${checkResult.errors}`,
              }, { status: 400 });
            }
            console.log('Configuration validated successfully');
          }
        }

        // If the repair moved us out of the broken duplicate state, the old
        // package file under packages/ is orphaned (that directory is no
        // longer referenced). Best-effort cleanup after validation passes.
        const legacyPackageFile = `${haConfigPath}/packages/spoolmansync.yaml`;
        if (repair.repaired && packageFilePath !== legacyPackageFile) {
          try {
            await fs.unlink(legacyPackageFile);
            console.log('Removed orphaned package file from packages/ (issue #73 repair)');
          } catch { /* already gone - fine */ }
        }
      } catch (writeError) {
        console.error('Failed to write HA config files:', writeError);
        if (configWritten || packageWritten || secretsWritten || automationsWritten) {
          await rollback();
        }
        return NextResponse.json({
          error: 'Failed to write Home Assistant configuration files. Check server logs for details.',
        }, { status: 500 });
      }

      // YAML-configured entities (rest_command, and removing the old usage
      // helpers) require a restart to take effect - automation.reload is not sufficient.
      // In embedded mode, restart automatically (dedicated HA instance, nothing else running).
      // In addon mode, let the user decide when to restart (other integrations may be affected).
      if (isEmbeddedMode()) {
        try {
          console.log('Restarting Home Assistant to load new configuration...');
          await haClient.callService('homeassistant', 'restart', {});
          console.log('HA restart initiated');
        } catch {
          console.log('HA restart initiated (connection dropped as expected)');
        }
      }

      // Register one automation record per printer
      const currentAutomationIds: string[] = [];
      for (const printer of printers) {
        const prefix = printer.prefix;
        const printerTrayIds: string[] = [];
        for (const ams of printer.ams_units) {
          for (const tray of ams.trays) {
            printerTrayIds.push(tray.entity_id);
          }
        }
        for (const extSpool of printer.external_spools) {
          printerTrayIds.push(extSpool.entity_id);
        }

        const automationId = `spoolmansync_update_spool_${prefix}`;
        currentAutomationIds.push(automationId);

        await prisma.automation.upsert({
          where: { haAutomationId: automationId },
          create: {
            haAutomationId: automationId,
            trayId: printerTrayIds.join(','),
            printerId: printer.name,
          },
          update: {
            trayId: printerTrayIds.join(','),
            printerId: printer.name,
          },
        });
      }

      // Clean up stale automation records for printers no longer present
      const staleRecords = await prisma.automation.findMany({
        where: {
          haAutomationId: { startsWith: 'spoolmansync_update_spool_' },
          NOT: { haAutomationId: { in: currentAutomationIds } },
        },
      });
      if (staleRecords.length > 0) {
        await prisma.automation.deleteMany({
          where: { id: { in: staleRecords.map(r => r.id) } },
        });
        console.log(`Cleaned up ${staleRecords.length} stale automation record(s)`);
      }

      const addonMode = isAddonMode();

      // In embedded mode, HA was just restarted above so the token-carrying
      // automations are live immediately. In add-on mode, HA restart is deferred
      // (`needsRestart: true`): keep auth enabled if already on, otherwise mark
      // it pending until HA restarts so existing tokenless rest_commands do not 401.
      if (addonMode) {
        if (await isWebhookAuthEnabled()) {
          await setWebhookAuthPending(false);
        } else {
          await setWebhookAuthPending(true);
        }
      } else {
        await enableWebhookAuth();
        await setWebhookAuthPending(false);
      }
      await setWebhookTokenRotated(false);

      const allTrayIds = printers.flatMap(p => [
        ...p.ams_units.flatMap(ams => ams.trays.map(t => t.entity_id)),
        ...p.external_spools.map(es => es.entity_id),
      ]);

      await createActivityLog({
        type: 'automation_created',
        message: `Auto-configured SpoolmanSync for ${config.printerCount} printer(s), ${config.trayCount} tray(s)`,
        details: { printers: printers.map(p => p.name), trayIds: allTrayIds },
      });

      await logMissingEntities(config.missingEntities);

      return NextResponse.json({
        success: true,
        printerCount: config.printerCount,
        trayCount: config.trayCount,
        missingEntities: config.missingEntities,
        needsRestart: addonMode,
        message: addonMode
          ? `Configuration written for ${config.printerCount} printer(s), ${config.trayCount} tray(s). Home Assistant restart required to apply changes.`
          : `Configured ${config.trayCount} trays successfully. HA is restarting to apply changes.`,
      });
    }

    if (action === 'restart-ha') {
      // Restart Home Assistant on user request
      if (!isEmbeddedMode() && !isAddonMode()) {
        return NextResponse.json({
          error: 'Restart is only available in embedded or add-on mode',
        }, { status: 400 });
      }

      console.log('User requested Home Assistant restart...');
      try {
        await haClient.callService('homeassistant', 'restart', {});
      } catch {
        // Expected: HA goes down immediately on restart, so the HTTP
        // connection drops before a response is sent (504, ECONNRESET, etc).
        // This confirms the restart is working, not an actual failure.
        console.log('HA restart initiated (connection dropped as expected)');
      }

      if (await isWebhookAuthPending()) {
        await enableWebhookAuth();
        await setWebhookAuthPending(false);
      }

      return NextResponse.json({
        success: true,
        message: 'Home Assistant is restarting. This may take a minute.',
      });
    }

    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  } catch (error) {
    console.error('Error managing automations:', error);
    return NextResponse.json({ error: 'Failed to manage automations' }, { status: 500 });
  }
}

