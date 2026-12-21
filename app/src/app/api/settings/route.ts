import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { SpoolmanClient } from '@/lib/api/spoolman';
import {
  isEmbeddedMode,
  isAddonMode,
  getEmbeddedHAUrl,
  HomeAssistantClient,
  checkHAOnboardingStatus,
  completeHAOnboarding,
} from '@/lib/api/homeassistant';
import { createActivityLog } from '@/lib/activity-log';
import { reconnectUsageTracker, NEVER_AUTO_LEARN_SERIAL_KEY } from '@/lib/usage/tracker';
import {
  getWebhookSecret,
  isWebhookAuthEnabled,
  isWebhookTokenRotated,
  regenerateWebhookSecret,
  setWebhookTokenRotated,
} from '@/lib/webhook-secret';
import { isPathSegment, parseJsonObject, parseServiceUrl, trimTrailingSlashes } from '@/lib/url-safety';
import {
  NEVER_AUTO_CLEAR_TRAY_KEY,
  NEVER_AUTO_CLEAR_PRINTERS_KEY,
  EMPTY_TRAY_DEBOUNCE_KEY,
  MAX_EMPTY_TRAY_DEBOUNCE_SECONDS,
  parseNeverAutoClearPrinters,
  parseEmptyTrayDebounceSeconds,
} from '@/lib/empty-tray-debounce';
import { PRINTER_ORDER_KEY, isPrinterOrder, mergePrinterOrder, parsePrinterOrder } from '@/lib/printer-order';
import {
  UNASSIGNED_LOCATION_KEY,
  SPOOLMAN_LOCATION_MAX,
  LOCATION_GRANULARITY_KEY,
  parseLocationGranularity,
  rememberGranularity,
} from '@/lib/spool-location';
import { SUGGEST_SPOOLS_KEY } from '@/lib/spool-suggestions';
import { BAMBU_WRITEBACK_KEY } from '@/lib/bambu-writeback';
import { CREALITY_WRITEBACK_KEY } from '@/lib/creality-writeback';
import { AUTO_CREATE_RFID_SPOOLS_KEY, scanLoadedRfidSpools } from '@/lib/rfid-spools';
import {
  PUBLISH_HA_TRAY_SENSORS_KEY,
  PUBLISHED_HA_TRAY_SENSORS_KEY,
  getPublishedHATraySensors,
  isHATraySensorListenerRunning,
  parsePublishedHATraySensors,
  syncHATraySensors,
  triggerHATraySensorSync,
} from '@/lib/ha-tray-sensors';

export async function GET() {
  try {
    const embeddedMode = isEmbeddedMode();
    const addonMode = isAddonMode();
    const spoolmanConnection = await prisma.spoolmanConnection.findFirst();

    // In add-on mode, HA is always connected via Supervisor
    if (addonMode) {
      // Verify Supervisor connection works
      const client = HomeAssistantClient.forAddon();
      const haConnected = client ? await client.checkConnection() : false;

      // Auto-configure Spoolman from addon config if not already set in DB
      let activeSpoolmanConnection = spoolmanConnection;
      const envSpoolmanUrl = process.env.SPOOLMAN_URL && trimTrailingSlashes(process.env.SPOOLMAN_URL);
      if (!activeSpoolmanConnection && envSpoolmanUrl) {
        try {
          const spoolmanClient = new SpoolmanClient(envSpoolmanUrl);
          const isValid = await spoolmanClient.checkConnection();
          if (isValid) {
            await spoolmanClient.ensureRequiredFieldsExist();
            await prisma.spoolmanConnection.deleteMany();
            await prisma.spoolmanConnection.create({ data: { url: envSpoolmanUrl } });
            activeSpoolmanConnection = { id: '', url: envSpoolmanUrl, createdAt: new Date(), updatedAt: new Date() };
            void scanLoadedRfidSpools().catch(err => console.warn('Could not scan loaded RFID spools:', err));
            console.log(`Spoolman auto-configured from addon config: ${envSpoolmanUrl}`);
            await createActivityLog({ type: 'connection', message: 'Spoolman connected via addon configuration' });
            if (isHATraySensorListenerRunning()) {
              triggerHATraySensorSync({ force: true });
            }
          } else {
            console.log(`Spoolman URL from addon config is not reachable: ${envSpoolmanUrl}`);
          }
        } catch (err) {
          console.error('Failed to auto-configure Spoolman from addon config:', err);
        }
      }

      // Fetch optional settings
      const qrBaseUrlSetting = await prisma.settings.findUnique({ where: { key: 'qr_base_url' } });
      const showLocationSetting = await prisma.settings.findUnique({ where: { key: 'show_spool_location' } });
      const neverAutoClearSetting = await prisma.settings.findUnique({ where: { key: NEVER_AUTO_CLEAR_TRAY_KEY } });
      const neverAutoClearPrintersSetting = await prisma.settings.findUnique({ where: { key: NEVER_AUTO_CLEAR_PRINTERS_KEY } });
      const emptyTrayDebounceSetting = await prisma.settings.findUnique({ where: { key: EMPTY_TRAY_DEBOUNCE_KEY } });
      const autoCreateSpoolsSetting = await prisma.settings.findUnique({ where: { key: AUTO_CREATE_RFID_SPOOLS_KEY } });
      const ignoreColorSetting = await prisma.settings.findUnique({ where: { key: 'ignore_color_mismatch' } });
      const suggestSpoolsSetting = await prisma.settings.findUnique({ where: { key: SUGGEST_SPOOLS_KEY } });
      const neverAutoLearnSetting = await prisma.settings.findUnique({ where: { key: NEVER_AUTO_LEARN_SERIAL_KEY } });
      const bambuWritebackSetting = await prisma.settings.findUnique({ where: { key: BAMBU_WRITEBACK_KEY } });
      const crealityWritebackSetting = await prisma.settings.findUnique({ where: { key: CREALITY_WRITEBACK_KEY } });
      const syncLocationSetting = await prisma.settings.findUnique({ where: { key: 'sync_spoolman_location' } });
      const unassignedLocationSetting = await prisma.settings.findUnique({ where: { key: UNASSIGNED_LOCATION_KEY } });
      const locationGranularitySetting = await prisma.settings.findUnique({ where: { key: LOCATION_GRANULARITY_KEY } });
      const publishHaTraySensorsSetting = await prisma.settings.findUnique({ where: { key: PUBLISH_HA_TRAY_SENSORS_KEY } });
      const publishedHaTraySensorsSetting = await prisma.settings.findUnique({ where: { key: PUBLISHED_HA_TRAY_SENSORS_KEY } });
      const webhookAuthEnabled = await isWebhookAuthEnabled();
      const hasWebhookSecret = !!(await getWebhookSecret());
      const webhookTokenRotated = await isWebhookTokenRotated();

      return NextResponse.json({
        embeddedMode: false,
        addonMode: true,
        directAccessPort: parseInt(process.env.DIRECT_ACCESS_PORT || '3000', 10),
        homeassistant: haConnected ? {
          url: 'Home Assistant (via Supervisor)',
          connected: true,
        } : null,
        spoolman: activeSpoolmanConnection ? {
          url: activeSpoolmanConnection.url,
          connected: true,
        } : null,
        qrBaseUrl: qrBaseUrlSetting?.value || '',
        showSpoolLocation: showLocationSetting?.value === 'true',
        neverAutoClearTray: neverAutoClearSetting?.value === 'true',
        neverAutoClearPrinters: parseNeverAutoClearPrinters(neverAutoClearPrintersSetting?.value),
        emptyTrayDebounceSeconds: parseEmptyTrayDebounceSeconds(emptyTrayDebounceSetting?.value),
        autoCreateRfidSpools: autoCreateSpoolsSetting?.value === 'true',
        ignoreColorMismatch: ignoreColorSetting?.value === 'true',
        suggestSpoolsForSerial: suggestSpoolsSetting?.value === 'true',
        neverAutoLearnSerial: neverAutoLearnSetting?.value === 'true',
        bambuFilamentWriteback: bambuWritebackSetting?.value === 'true',
        crealityFilamentWriteback: crealityWritebackSetting?.value === 'true',
        syncSpoolmanLocation: syncLocationSetting?.value === 'true',
        unassignedSpoolLocation: unassignedLocationSetting?.value ?? '',
        locationGranularity: parseLocationGranularity(locationGranularitySetting?.value),
        publishHaTraySensors: publishHaTraySensorsSetting?.value === 'true',
        publishedHaTraySensors: parsePublishedHATraySensors(publishedHaTraySensorsSetting?.value),
        webhookConfigured: webhookAuthEnabled,
        hasWebhookSecret,
        webhookTokenRotated,
      });
    }

    // In embedded mode, check if HA is reachable
    let haConnected = false;
    let haUrl = '';

    if (embeddedMode) {
      haUrl = getEmbeddedHAUrl();

      // First check if we have a stored connection (from previous onboarding)
      const storedConnection = await prisma.hAConnection.findFirst();

      if (storedConnection) {
        // We have stored credentials, try to use them
        const client = new HomeAssistantClient(
          haUrl,
          storedConnection.accessToken,
          storedConnection.refreshToken,
          storedConnection.expiresAt,
          true,
          storedConnection.clientId
        );
        haConnected = await client.checkConnection();
        console.log('Embedded HA connection with stored token:', haConnected ? 'success' : 'failed');

        // If token-based connection failed, try to re-authenticate with stored admin credentials
        if (!haConnected) {
          const adminCredsSetting = await prisma.settings.findUnique({
            where: { key: 'ha_admin_credentials' },
          });
          if (adminCredsSetting) {
            try {
              const creds = JSON.parse(adminCredsSetting.value);
              console.log('Token invalid, attempting re-authentication with stored credentials...');
              const result = await HomeAssistantClient.loginWithCredentials(
                haUrl, creds.username, creds.password, storedConnection.clientId
              );
              if (result) {
                // Success - update stored tokens
                await prisma.hAConnection.updateMany({
                  data: {
                    accessToken: result.accessToken,
                    refreshToken: result.refreshToken,
                    expiresAt: result.expiresAt,
                  },
                });
                haConnected = true;
                console.log('Auto-recovery successful: re-authenticated with stored credentials');
              } else {
                // Stored credentials are also invalid (password was changed)
                console.log('Auto-recovery failed: stored credentials rejected');
              }
            } catch {
              console.error('Failed to parse admin credentials for auto-recovery');
            }
          }
        }
      }

      if (!haConnected) {
        // Check if HA needs onboarding
        console.log('No stored connection, checking HA onboarding status...');
        const onboardingStatus = await checkHAOnboardingStatus(haUrl);
        console.log('HA onboarding status:', JSON.stringify(onboardingStatus));

        if (onboardingStatus.error) {
          // Couldn't determine onboarding status - HA might not be ready yet
          console.log('Could not check onboarding status, HA may still be starting');
          // haConnected stays false, UI will show "waiting" state
        } else if (onboardingStatus.needsOnboarding) {
          // Auto-complete onboarding
          console.log('HA needs onboarding, completing automatically...');
          const result = await completeHAOnboarding(haUrl);

          if (result.success && result.accessToken) {
            // Store the service account credentials
            await prisma.hAConnection.deleteMany();
            await prisma.hAConnection.create({
              data: {
                url: haUrl,
                clientId: 'http://spoolmansync',
                accessToken: result.accessToken,
                refreshToken: result.refreshToken || null,
                expiresAt: result.expiresAt || null,
              },
            });
            console.log('HA onboarding complete, service account credentials stored');
            reconnectUsageTracker();

            // Store admin login credentials for users to access HA
            if (result.servicePassword) {
              await prisma.settings.upsert({
                where: { key: 'ha_admin_credentials' },
                create: {
                  key: 'ha_admin_credentials',
                  value: JSON.stringify({
                    username: 'admin',
                    password: result.servicePassword,
                  }),
                },
                update: {
                  value: JSON.stringify({
                    username: 'admin',
                    password: result.servicePassword,
                  }),
                },
              });
              console.log('Admin credentials stored for HA access');
            }

            haConnected = true;
          } else {
            console.error('Auto-onboarding failed:', result.error);
          }
        } else {
          // Onboarding already done but we don't have a token
          // This shouldn't happen in normal flow - maybe HA was set up manually
          console.log('Onboarding complete but no stored token - HA may have been set up manually');
          // Try to check if HA API is accessible (it won't be without token)
          const client = HomeAssistantClient.forEmbedded();
          haConnected = await client.checkConnection();
          console.log('Embedded HA connection (no token):', haConnected ? 'success' : 'failed');
        }
      }
    } else {
      const haConnection = await prisma.hAConnection.findFirst();
      if (haConnection) {
        haUrl = haConnection.url;
        haConnected = true;
      }
    }

    // Get admin credentials for embedded mode
    let adminCredentials = null;
    if (embeddedMode && haConnected) {
      const adminCredsSetting = await prisma.settings.findUnique({
        where: { key: 'ha_admin_credentials' },
      });
      if (adminCredsSetting) {
        try {
          const creds = JSON.parse(adminCredsSetting.value);
          // Do NOT return the password here — it would be served to any client on
          // every settings load. Expose only that a password exists; the UI fetches
          // the actual password on explicit user action (POST type 'reveal_ha_password').
          adminCredentials = {
            username: creds.username,
            hasPassword: !!creds.password,
          };
        } catch {
          console.error('Failed to parse admin credentials');
        }
      }

      // Note: If no admin credentials exist, they weren't stored during initial onboarding.
      // This can happen if the HA instance was set up before this feature was added.
      // The credentials can only be created during fresh onboarding - HA's user management
      // API is WebSocket-only, not REST API.
    }

    // Determine HA response:
    // - Connected: { url, connected: true, adminCredentials }
    // - Broken connection in embedded mode (stored connection exists but token invalid): { url, connected: false, error: 'token_invalid' }
    // - Not yet set up (no stored connection, HA still starting): null
    let haResponse = null;
    if (haConnected) {
      haResponse = {
        url: haUrl,
        connected: true,
        adminCredentials, // Only populated in embedded mode
      };
    } else if (embeddedMode && await prisma.hAConnection.findFirst()) {
      // We have a stored connection but it's broken — don't show "Connecting..." spinner
      haResponse = {
        url: haUrl,
        connected: false,
        error: 'token_invalid',
      };
    }
    // else: null — HA hasn't been set up yet (first startup)

    // Fetch optional settings
    const qrBaseUrlSetting = await prisma.settings.findUnique({ where: { key: 'qr_base_url' } });
    const showLocationSetting = await prisma.settings.findUnique({ where: { key: 'show_spool_location' } });
    const neverAutoClearSetting = await prisma.settings.findUnique({ where: { key: NEVER_AUTO_CLEAR_TRAY_KEY } });
    const neverAutoClearPrintersSetting = await prisma.settings.findUnique({ where: { key: NEVER_AUTO_CLEAR_PRINTERS_KEY } });
    const emptyTrayDebounceSetting = await prisma.settings.findUnique({ where: { key: EMPTY_TRAY_DEBOUNCE_KEY } });
    const autoCreateSpoolsSetting = await prisma.settings.findUnique({ where: { key: AUTO_CREATE_RFID_SPOOLS_KEY } });
    const ignoreColorSetting = await prisma.settings.findUnique({ where: { key: 'ignore_color_mismatch' } });
    const suggestSpoolsSetting = await prisma.settings.findUnique({ where: { key: SUGGEST_SPOOLS_KEY } });
    const neverAutoLearnSetting = await prisma.settings.findUnique({ where: { key: NEVER_AUTO_LEARN_SERIAL_KEY } });
    const bambuWritebackSetting = await prisma.settings.findUnique({ where: { key: BAMBU_WRITEBACK_KEY } });
    const crealityWritebackSetting = await prisma.settings.findUnique({ where: { key: CREALITY_WRITEBACK_KEY } });
    const syncLocationSetting = await prisma.settings.findUnique({ where: { key: 'sync_spoolman_location' } });
    const unassignedLocationSetting = await prisma.settings.findUnique({ where: { key: UNASSIGNED_LOCATION_KEY } });
    const locationGranularitySetting = await prisma.settings.findUnique({ where: { key: LOCATION_GRANULARITY_KEY } });
    const publishHaTraySensorsSetting = await prisma.settings.findUnique({ where: { key: PUBLISH_HA_TRAY_SENSORS_KEY } });
    const publishedHaTraySensorsSetting = await prisma.settings.findUnique({ where: { key: PUBLISHED_HA_TRAY_SENSORS_KEY } });
    const webhookAuthEnabled = await isWebhookAuthEnabled();
    const hasWebhookSecret = !!(await getWebhookSecret());
    const webhookTokenRotated = await isWebhookTokenRotated();

    return NextResponse.json({
      embeddedMode,
      addonMode: false,
      homeassistant: haResponse,
      spoolman: spoolmanConnection ? {
        url: spoolmanConnection.url,
        connected: true,
      } : null,
      qrBaseUrl: qrBaseUrlSetting?.value || '',
      showSpoolLocation: showLocationSetting?.value === 'true',
      neverAutoClearTray: neverAutoClearSetting?.value === 'true',
      neverAutoClearPrinters: parseNeverAutoClearPrinters(neverAutoClearPrintersSetting?.value),
      emptyTrayDebounceSeconds: parseEmptyTrayDebounceSeconds(emptyTrayDebounceSetting?.value),
      autoCreateRfidSpools: autoCreateSpoolsSetting?.value === 'true',
      ignoreColorMismatch: ignoreColorSetting?.value === 'true',
      suggestSpoolsForSerial: suggestSpoolsSetting?.value === 'true',
      neverAutoLearnSerial: neverAutoLearnSetting?.value === 'true',
      bambuFilamentWriteback: bambuWritebackSetting?.value === 'true',
      crealityFilamentWriteback: crealityWritebackSetting?.value === 'true',
      syncSpoolmanLocation: syncLocationSetting?.value === 'true',
      unassignedSpoolLocation: unassignedLocationSetting?.value ?? '',
      locationGranularity: parseLocationGranularity(locationGranularitySetting?.value),
      publishHaTraySensors: publishHaTraySensorsSetting?.value === 'true',
      publishedHaTraySensors: parsePublishedHATraySensors(publishedHaTraySensorsSetting?.value),
      webhookConfigured: webhookAuthEnabled,
      hasWebhookSecret,
      webhookTokenRotated,
    });
  } catch (error) {
    console.error('Error fetching settings:', error);
    return NextResponse.json({ error: 'Failed to fetch settings' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const body = parsed.data;
    const { type, url, config } = body;

    if (type === 'filter_config') {
      // Save spool filter configuration
      await prisma.settings.upsert({
        where: { key: 'spool_filter_config' },
        create: {
          key: 'spool_filter_config',
          value: JSON.stringify(config || []),
        },
        update: {
          value: JSON.stringify(config || []),
        },
      });

      return NextResponse.json({ success: true });
    }

    if (type === 'reconnect_ha') {
      // Re-authenticate with HA using provided credentials (embedded mode only)
      if (!isEmbeddedMode()) {
        return NextResponse.json({ error: 'Not available in this mode' }, { status: 400 });
      }
      const { username, password } = body;
      if (typeof username !== 'string' || !username || typeof password !== 'string' || !password) {
        return NextResponse.json({ error: 'Username and password are required' }, { status: 400 });
      }

      const haUrl = getEmbeddedHAUrl();
      const storedConnection = await prisma.hAConnection.findFirst();
      const clientId = storedConnection?.clientId || 'http://spoolmansync';

      const result = await HomeAssistantClient.loginWithCredentials(haUrl, username, password, clientId);
      if (!result) {
        return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
      }

      // Update stored tokens
      await prisma.hAConnection.updateMany({
        data: {
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
          expiresAt: result.expiresAt,
        },
      });
      reconnectUsageTracker();

      // Update stored admin credentials so future auto-recovery uses the new password
      await prisma.settings.upsert({
        where: { key: 'ha_admin_credentials' },
        create: {
          key: 'ha_admin_credentials',
          value: JSON.stringify({ username, password }),
        },
        update: {
          value: JSON.stringify({ username, password }),
        },
      });

      await createActivityLog({
        type: 'connection',
        message: 'Home Assistant reconnected with updated credentials',
      });

      return NextResponse.json({ success: true });
    }

    if (type === 'printer_order') {
      // The order the user put the printers in on the dashboard (#105).
      if (!isPrinterOrder(body.order)) {
        return NextResponse.json({ error: 'order must be a list of printers' }, { status: 400 });
      }
      const stored = await prisma.settings.findUnique({ where: { key: PRINTER_ORDER_KEY } });
      const value = JSON.stringify(mergePrinterOrder(body.order, parsePrinterOrder(stored?.value)));
      await prisma.settings.upsert({
        where: { key: PRINTER_ORDER_KEY },
        create: { key: PRINTER_ORDER_KEY, value },
        update: { value },
      });
      return NextResponse.json({ success: true });
    }

    if (type === 'show_spool_location') {
      const enabled = body.enabled === true;
      await prisma.settings.upsert({
        where: { key: 'show_spool_location' },
        create: { key: 'show_spool_location', value: String(enabled) },
        update: { value: String(enabled) },
      });
      return NextResponse.json({ success: true });
    }

    if (type === 'sync_spoolman_location') {
      // When enabled, assigning a spool to a tray (real AMS/CFS or virtual
      // printer) also writes Spoolman's native `location` field, and unassigning
      // clears it (guarded so manual locations survive). Defaults off.
      const enabled = body.enabled === true;
      await prisma.settings.upsert({
        where: { key: 'sync_spoolman_location' },
        create: { key: 'sync_spoolman_location', value: String(enabled) },
        update: { value: String(enabled) },
      });
      return NextResponse.json({ success: true });
    }

    if (type === 'unassigned_spool_location') {
      // Optional "holding pen": where an unassigned spool's location goes
      // instead of being cleared. Empty (the default) keeps the clear behavior.
      // Only consulted while sync_spoolman_location is on — see
      // getUnassignedLocation() — so it is inert on its own.
      // Require an explicit string so a malformed request can't silently wipe a
      // configured holding pen; clearing it is `location: ''`.
      if (typeof body.location !== 'string') {
        return NextResponse.json(
          { error: 'location must be a string (use an empty string to clear it)' },
          { status: 400 }
        );
      }
      const location = body.location.trim().slice(0, SPOOLMAN_LOCATION_MAX);
      await prisma.settings.upsert({
        where: { key: UNASSIGNED_LOCATION_KEY },
        create: { key: UNASSIGNED_LOCATION_KEY, value: location },
        update: { value: location },
      });
      return NextResponse.json({ success: true, location });
    }

    if (type === 'location_granularity') {
      // How precise the written location label is: 'tray' ("X1C - AMS 1 Tray 3")
      // or 'ams' ("X1C - AMS 1"), so spools in one AMS share a location (#85).
      // Only consulted while sync_spoolman_location is on, so it is inert on its
      // own. Labels written under the old value are migrated by
      // reconcileSpoolLocations() on the next dashboard load.
      if (body.granularity !== 'tray' && body.granularity !== 'ams') {
        return NextResponse.json(
          { error: "granularity must be 'tray' or 'ams'" },
          { status: 400 }
        );
      }
      const granularity = body.granularity;
      await prisma.settings.upsert({
        where: { key: LOCATION_GRANULARITY_KEY },
        create: { key: LOCATION_GRANULARITY_KEY, value: granularity },
        update: { value: granularity },
      });
      // Remember that labels may now exist in this shape, so switching back can
      // recognize and migrate them instead of stranding them.
      await rememberGranularity(granularity);
      return NextResponse.json({ success: true, granularity });
    }

    if (type === AUTO_CREATE_RFID_SPOOLS_KEY) {
      const enabled = body.enabled === true;
      await prisma.settings.upsert({
        where: { key: AUTO_CREATE_RFID_SPOOLS_KEY },
        create: { key: AUTO_CREATE_RFID_SPOOLS_KEY, value: String(enabled) },
        update: { value: String(enabled) },
      });
      const initialScan = enabled ? await scanLoadedRfidSpools() : undefined;
      return NextResponse.json({ success: true, initialScan });
    }

    if (type === NEVER_AUTO_CLEAR_TRAY_KEY) {
      // When enabled, the webhook never auto-unassigns a spool on an empty-tray
      // report (issue #65). Defaults off to preserve existing auto-clear behavior.
      const enabled = body.enabled === true;
      await prisma.settings.upsert({
        where: { key: NEVER_AUTO_CLEAR_TRAY_KEY },
        create: { key: NEVER_AUTO_CLEAR_TRAY_KEY, value: String(enabled) },
        update: { value: String(enabled) },
      });
      return NextResponse.json({ success: true });
    }

    if (type === NEVER_AUTO_CLEAR_PRINTERS_KEY) {
      // Per-printer opt-out for automatic empty-tray clearing (issue #118).
      // Stores HA printer config entry IDs; RFID auto-assignment stays active.
      if (!Array.isArray(body.entryIds) || body.entryIds.length > 100) {
        return NextResponse.json({ error: 'entryIds must be an array of printer IDs' }, { status: 400 });
      }
      const entryIds: string[] = [];
      for (const raw of body.entryIds) {
        if (typeof raw !== 'string' || !isPathSegment(raw.trim())) {
          return NextResponse.json({ error: 'Each entryId must be a valid printer ID' }, { status: 400 });
        }
        const trimmed = raw.trim();
        if (!entryIds.includes(trimmed)) entryIds.push(trimmed);
      }
      await prisma.settings.upsert({
        where: { key: NEVER_AUTO_CLEAR_PRINTERS_KEY },
        create: { key: NEVER_AUTO_CLEAR_PRINTERS_KEY, value: JSON.stringify(entryIds) },
        update: { value: JSON.stringify(entryIds) },
      });
      return NextResponse.json({ success: true, neverAutoClearPrinters: entryIds });
    }

    if (type === EMPTY_TRAY_DEBOUNCE_KEY) {
      // Server-side debounce before auto-clearing an empty tray (issue #118, #65).
      const seconds = body.seconds;
      if (
        typeof seconds !== 'number' ||
        !Number.isInteger(seconds) ||
        seconds < 0 ||
        seconds > MAX_EMPTY_TRAY_DEBOUNCE_SECONDS
      ) {
        return NextResponse.json(
          { error: `seconds must be an integer between 0 and ${MAX_EMPTY_TRAY_DEBOUNCE_SECONDS}` },
          { status: 400 }
        );
      }
      await prisma.settings.upsert({
        where: { key: EMPTY_TRAY_DEBOUNCE_KEY },
        create: { key: EMPTY_TRAY_DEBOUNCE_KEY, value: String(seconds) },
        update: { value: String(seconds) },
      });
      return NextResponse.json({ success: true, emptyTrayDebounceSeconds: seconds });
    }

    if (type === 'ignore_color_mismatch') {
      // Compare material only on the dashboard's "possible wrong spool" check.
      // For tags that report a color the physical spool doesn't have, no Spoolman
      // value can ever match, so the warning is otherwise unclearable (issue #79).
      const enabled = body.enabled === true;
      await prisma.settings.upsert({
        where: { key: 'ignore_color_mismatch' },
        create: { key: 'ignore_color_mismatch', value: String(enabled) },
        update: { value: String(enabled) },
      });
      return NextResponse.json({ success: true });
    }

    if (type === SUGGEST_SPOOLS_KEY) {
      // Suggest spools for a Bambu spool whose serial no spool has yet, and let
      // the user save the serial to the one they pick right away (issue #104).
      // Off by default: the serial is then learned on the spool's first print.
      const enabled = body.enabled === true;
      await prisma.settings.upsert({
        where: { key: SUGGEST_SPOOLS_KEY },
        create: { key: SUGGEST_SPOOLS_KEY, value: String(enabled) },
        update: { value: String(enabled) },
      });
      return NextResponse.json({ success: true });
    }

    if (type === NEVER_AUTO_LEARN_SERIAL_KEY) {
      // Stop automatic Bambu RFID serial learning during prints for users who
      // populate spool tags in Spoolman themselves (issue #111). Existing tags
      // are still used for auto-assignment when a spool is loaded.
      const enabled = body.enabled === true;
      await prisma.settings.upsert({
        where: { key: NEVER_AUTO_LEARN_SERIAL_KEY },
        create: { key: NEVER_AUTO_LEARN_SERIAL_KEY, value: String(enabled) },
        update: { value: String(enabled) },
      });
      return NextResponse.json({ success: true });
    }

    if (type === BAMBU_WRITEBACK_KEY) {
      // Push assigned spool material, color, and nozzle temps to non-RFID Bambu
      // Lab AMS/external trays via HA's bambu_lab.set_filament service. Off by default.
      const enabled = body.enabled === true;
      await prisma.settings.upsert({
        where: { key: BAMBU_WRITEBACK_KEY },
        create: { key: BAMBU_WRITEBACK_KEY, value: String(enabled) },
        update: { value: String(enabled) },
      });
      return NextResponse.json({ success: true });
    }

    if (type === CREALITY_WRITEBACK_KEY) {
      // Push assigned spool material, color, and nozzle temps to Creality CFS
      // slots via HA's ha_creality_ws.set_cfs_material service. Off by default.
      const enabled = body.enabled === true;
      await prisma.settings.upsert({
        where: { key: CREALITY_WRITEBACK_KEY },
        create: { key: CREALITY_WRITEBACK_KEY, value: String(enabled) },
        update: { value: String(enabled) },
      });
      return NextResponse.json({ success: true });
    }

    if (type === PUBLISH_HA_TRAY_SENSORS_KEY) {
      // Opt-in publishing of per-tray Spoolman sensors (`sensor.spoolmansync_*`)
      // via Home Assistant's REST API (#117). Off by default.
      if (typeof body.enabled !== 'boolean') {
        return NextResponse.json({ error: 'enabled must be a boolean' }, { status: 400 });
      }
      const enabled = body.enabled;
      await prisma.settings.upsert({
        where: { key: PUBLISH_HA_TRAY_SENSORS_KEY },
        create: { key: PUBLISH_HA_TRAY_SENSORS_KEY, value: String(enabled) },
        update: { value: String(enabled) },
      });
      try {
        const result = await syncHATraySensors({ force: true });
        return NextResponse.json({
          success: true,
          publishHaTraySensors: enabled,
          publishedHaTraySensors: result.published,
          updated: result.updated,
          removed: result.removed,
          failed: result.failed,
          ...(result.error ? { syncError: result.error } : {}),
        });
      } catch (err) {
        console.warn('[Settings] Failed to sync HA tray sensors after toggle:', err instanceof Error ? err.message : err);
        const existingPublished = await getPublishedHATraySensors().catch(() => []);
        return NextResponse.json({
          success: true,
          publishHaTraySensors: enabled,
          publishedHaTraySensors: existingPublished,
          updated: 0,
          removed: 0,
          failed: 0,
          syncError: 'Failed to sync tray sensors with Home Assistant.',
        });
      }
    }

    if (type === 'sync_ha_tray_sensors') {
      const enabledSetting = await prisma.settings.findUnique({ where: { key: PUBLISH_HA_TRAY_SENSORS_KEY } });
      if (enabledSetting?.value !== 'true') {
        return NextResponse.json({ error: 'Enable Home Assistant tray sensors first' }, { status: 400 });
      }
      const result = await syncHATraySensors({ force: true });
      if (result.error) {
        return NextResponse.json({
          error: result.error,
          publishedHaTraySensors: result.published,
          updated: result.updated,
          removed: result.removed,
          failed: result.failed,
        }, { status: result.errorCode === 'unconfigured' ? 400 : 502 });
      }
      return NextResponse.json({
        success: true,
        publishedHaTraySensors: result.published,
        updated: result.updated,
        skipped: result.skipped,
        removed: result.removed,
        failed: result.failed,
      });
    }

    if (type === 'regenerate_webhook_secret') {
      // Rotate the webhook shared secret if it was exposed (#110).
      // Do not echo the new secret here; Automations renders it when needed.
      await regenerateWebhookSecret();
      await setWebhookTokenRotated(true);
      await createActivityLog({
        type: 'connection',
        message: isEmbeddedMode()
          ? 'Webhook token regenerated. Open Automations and click Reconfigure Automations to apply it.'
          : 'Webhook token regenerated. Update your Home Assistant configuration and restart Home Assistant.',
      });
      return NextResponse.json({ success: true });
    }

    if (type === 'reveal_ha_password') {
      // Return the stored HA admin password only on explicit user action, rather
      // than including it in every settings GET response (avoids passive exposure).
      if (!isEmbeddedMode()) {
        return NextResponse.json({ error: 'Not available in this mode' }, { status: 400 });
      }
      const adminCredsSetting = await prisma.settings.findUnique({ where: { key: 'ha_admin_credentials' } });
      if (!adminCredsSetting) {
        return NextResponse.json({ error: 'No admin credentials stored' }, { status: 404 });
      }
      try {
        const creds = JSON.parse(adminCredsSetting.value);
        return NextResponse.json({ username: creds.username, password: creds.password });
      } catch {
        return NextResponse.json({ error: 'Failed to read admin credentials' }, { status: 500 });
      }
    }

    if (type === 'qr_base_url') {
      // Save QR code base URL override
      const typed = typeof url === 'string' ? url.trim() : '';
      const qrBaseUrl = typed && parseServiceUrl(typed);
      if (typed && !qrBaseUrl) {
        return NextResponse.json({ error: 'The QR code base URL must start with http:// or https://' }, { status: 400 });
      }
      if (qrBaseUrl) {
        await prisma.settings.upsert({
          where: { key: 'qr_base_url' },
          create: { key: 'qr_base_url', value: qrBaseUrl },
          update: { value: qrBaseUrl },
        });
      } else {
        await prisma.settings.deleteMany({ where: { key: 'qr_base_url' } });
      }
      return NextResponse.json({ success: true });
    }

    if (type === 'spoolman') {
      // Validate input before constructing the client (avoid a 500 on bad
      // input). Only http(s): the server connects to this address.
      const spoolmanUrl = parseServiceUrl(url);
      if (!spoolmanUrl) {
        return NextResponse.json({ error: 'A Spoolman URL starting with http:// or https:// is required' }, { status: 400 });
      }

      // Validate Spoolman connection
      const client = new SpoolmanClient(spoolmanUrl);
      const connectionCheck = await client.checkConnectionDetailed();

      if (!connectionCheck.ok) {
        return NextResponse.json({ error: connectionCheck.error || 'Cannot connect to Spoolman' }, { status: 400 });
      }

      // Ensure required extra fields exist in Spoolman
      // This includes active_tray (for tray assignments) and barcode (for QR scanning)
      try {
        await client.ensureRequiredFieldsExist();
      } catch (error) {
        console.error('Failed to ensure required fields:', error);
        return NextResponse.json({
          error: 'Connected to Spoolman but failed to configure required extra fields. Please check Spoolman logs.',
        }, { status: 500 });
      }

      // Upsert connection
      await prisma.spoolmanConnection.deleteMany();
      await prisma.spoolmanConnection.create({
        data: { url: spoolmanUrl },
      });

      // The new connection can now reconcile loaded RFID spools.
      void scanLoadedRfidSpools().catch(err => console.warn('Could not scan loaded RFID spools:', err));

      // Log activity
      await createActivityLog({
        type: 'connection',
        message: 'Spoolman connected successfully',
      });

      if (isHATraySensorListenerRunning()) {
        triggerHATraySensorSync({ force: true });
      }

      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: 'Invalid settings type' }, { status: 400 });
  } catch (error) {
    console.error('Error saving settings:', error);
    return NextResponse.json({ error: 'Failed to save settings' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { action } = parsed.data;

    if (action === 'regenerate-ha-password') {
      // Password regeneration is not supported - HA's user management API
      // is only available via WebSocket, not REST API.
      // To change the password, users need to:
      // 1. Login to HA with the current credentials
      // 2. Go to Profile settings and change the password
      // Note: The access token used by SpoolmanSync will continue to work
      // even if the password is changed, since we use token-based auth.
      return NextResponse.json({
        error: 'Password regeneration is not supported. To change the password, please login to Home Assistant directly and update it in your Profile settings. This will not affect SpoolmanSync functionality.',
      }, { status: 400 });
    }

    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  } catch (error) {
    console.error('Error updating settings:', error);
    return NextResponse.json({ error: 'Failed to update settings' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { type } = parsed.data;

    if (type === 'homeassistant') {
      await prisma.hAConnection.deleteMany();
      reconnectUsageTracker();

      // Log activity
      await createActivityLog({
        type: 'connection',
        message: 'Home Assistant disconnected',
      });

      return NextResponse.json({ success: true });
    }

    if (type === 'spoolman') {
      await prisma.spoolmanConnection.deleteMany();

      // Log activity
      await createActivityLog({
        type: 'connection',
        message: 'Spoolman disconnected',
      });

      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: 'Invalid settings type' }, { status: 400 });
  } catch (error) {
    console.error('Error deleting settings:', error);
    return NextResponse.json({ error: 'Failed to delete settings' }, { status: 500 });
  }
}
