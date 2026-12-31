/**
 * Home Assistant API client
 * Supports both OAuth2 (external) and trusted networks (embedded) authentication
 *
 * Entity discovery uses HA's WebSocket API to fetch the entity/device registries.
 * Bambu Lab printers are matched by translation_key (stable metadata set by ha-bambulab).
 * Creality printers are matched by entity_id patterns from ha_creality_ws.
 */

import prisma from '@/lib/db';
import WebSocket from 'ws';
import { normalizeCrealityColorHex, isCrealityEmptySlot } from '@/lib/creality';
import { isNetworkError } from '@/lib/network-error';
import { pathSegment } from '@/lib/url-safety';
import { isValidTrayUuid } from '@/lib/webhook-helpers';

export interface HAState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed: string;
  last_updated: string;
}

export interface HAAutomation {
  id: string;
  alias: string;
  description?: string;
  trigger: unknown[];
  condition?: unknown[];
  action: unknown[];
  mode?: string;
}

export type PrinterBrand = 'bambu_lab' | 'creality' | 'virtual';

export interface HAPrinter {
  brand: PrinterBrand;
  entity_id: string;
  name: string;
  state: string;
  prefix: string;  // Stable prefix for YAML entity naming (derived from unique_id)
  entry_id?: string;  // HA config entry this printer belongs to — the stable identity
                      // used to match printers the user removed (see hidden-printers.ts)
  device_id?: string;  // HA device of the printer itself, for services that target one
  ams_units: HAAMS[];
  external_spools: HATray[];
  current_stage_entity?: string;
  print_weight_entity?: string;
  print_progress_entity?: string;
  job_name_entity?: string;    // Bambu subtask_name: the job the printer is running
  gcode_file_entity?: string;  // Bambu gcode_file
  skipped_objects_entity?: string;  // Bambu: how many objects the user skipped mid-print
  used_material_entity?: string;  // Creality's used_material_length sensor (cm)
  is_virtual?: boolean;  // True for user-defined virtual printers (dry boxes/dryers)
}

export interface HAAMSEnvironment {
  /** Exact relative humidity (0-100%) from AMS 2 Pro/HT/3H/3P, Creality CFS, or linked HA sensor. */
  humidity_percent?: number;
  /** Bambu classic AMS humidity index as exposed by ha-bambulab (1 = driest .. 5 = wettest). */
  humidity_index?: number;
  /** Temperature reading in HA's configured unit (°C or °F). */
  temperature?: number;
  temperature_unit?: string;
  /** AMS 2 Pro / AMS HT / AMS 3H active drying state and remaining minutes. */
  drying_active?: boolean;
  drying_remaining_minutes?: number;
  /** Backing HA entity IDs (for WebSocket drying-finish watch / diagnostics). */
  humidity_entity_id?: string;
  temperature_entity_id?: string;
  drying_entity_id?: string;
  /** All discovered drying remaining-time entity IDs for this unit (e.g. multi-zone AMS 3H). */
  drying_entity_ids?: string[];
  /** Active `drying_blocked` reason codes from ha-bambulab 3.0.2+ (e.g. `insufficient_power`, `filament_at_ams_outlet`). */
  drying_blocked_reasons?: string[];
}

export interface HASensorOption {
  entity_id: string;
  name: string;
  state: string;
  unit?: string;
}

export interface HAAMS {
  entity_id: string;
  name: string;
  ams_number: number;  // 1-4 for regular AMS, 17 for A2L AMS Lite, 33 for AMS 3H, 34 for AMS 3P, 128+ for AMS HT
  device_id?: string;  // HA device id for AMS services (e.g. start_filament_drying)
  model?: string;      // HA device model (e.g. "AMS 2 Pro", "AMS HT", "AMS 3H", "AMS 3P", "AMS Lite")
  can_dry?: boolean;   // True when unit supports bambu_lab.start_filament_drying
  max_drying_temp?: number; // 85 for AMS HT and AMS 3H, 65 for AMS 2 Pro
  trays: HATray[];
  environment?: HAAMSEnvironment;
  is_dryer?: boolean;
}

// HA Entity/Device Registry types (fetched via WebSocket API)
/** Partial entity registry entry returned by HA WS `config/entity_registry/list`. */
interface EntityRegistryEntry {
  entity_id: string;
  platform: string;
  device_id: string | null;
  translation_key: string | null;
  translation_placeholders: Record<string, string> | null;
  disabled_by: string | null;
  unique_id: string;
}

/** Extended entity registry entry returned by HA WS `config/entity_registry/get_entries`. */
export interface ExtEntityRegistryEntry extends EntityRegistryEntry {
  device_class?: string | null;
  original_device_class?: string | null;
}

interface DeviceRegistryEntry {
  id: string;
  identifiers: [string, string][];
  via_device_id: string | null;
  manufacturer: string | null;
  model: string | null;
  name: string | null;
  name_by_user: string | null;
  // The config entry the device came from. HA sends all three: config_entry_id is
  // the current field, primary_config_entry and config_entries are older ones kept
  // for backwards compatibility (slated for removal in HA 2027.8 / 2027.10).
  config_entry_id?: string | null;
  primary_config_entry?: string | null;
  config_entries?: string[];
}

export interface HATray {
  entity_id: string;
  unique_id?: string;     // Stable ID from entity registry (survives entity renames)
  tray_number: number;
  is_external?: boolean;  // True for external spool slots
  slot_name?: string;     // Label for an external spool slot that needs one: the name the
                          // user gave the device in HA, else "External 1"/"External 2" on a
                          // printer with two slots. Left unset when the plain "External" the
                          // UI already shows is right, so single-slot printers are unchanged.
  name?: string;  // Filament name from RFID (e.g., "Matte Dark Blue")
  color?: string;
  material?: string;
  tray_uuid?: string;  // Spool serial number (unique per physical spool). Bambu only —
                       // Creality exposes no per-spool identifier (see src/lib/creality.ts).
  remaining_weight?: number;
  remaining_weight_g?: number; // AMS estimate in grams
  creality_box_id?: number;   // Creality CFS box_id for ha_creality_ws.set_cfs_material
  creality_slot_id?: number;  // Creality CFS 0-based slot_id (0-3) for set_cfs_material
}

/**
 * The config entry a device belongs to — i.e. which printer the user added.
 *
 * Read from whichever field this HA core sends, newest first, so the id is
 * available on both current and older cores. Printers are matched by this id
 * rather than by their title or name, which users can rename and which
 * collide across printers (issue #86).
 */
export function deviceConfigEntryId(device: {
  config_entry_id?: string | null;
  primary_config_entry?: string | null;
  config_entries?: string[];
} | undefined): string | undefined {
  if (!device) return undefined;
  return device.config_entry_id
    || device.primary_config_entry
    || device.config_entries?.[0]
    || undefined;
}

/**
 * Match a Creality entity by the key its entity_id ends with, allowing the
 * `_2`, `_3` suffix Home Assistant adds when an object_id is already taken (two
 * printers of the same model with no hostname, say). Missing the suffix made
 * such a printer invisible: never listed, never assignable, never tracked.
 */
function crealityKey(key: string): RegExp {
  return new RegExp(`_${key}(?:_\\d+)?$`);
}

/**
 * Check if running in embedded HA mode
 */
export function isEmbeddedMode(): boolean {
  return process.env.HA_MODE === 'embedded';
}

/**
 * Check if running as a Home Assistant add-on
 * Add-ons use the Supervisor API with SUPERVISOR_TOKEN for authentication
 */
export function isAddonMode(): boolean {
  return process.env.HA_MODE === 'addon' && !!process.env.SUPERVISOR_TOKEN;
}

/**
 * Get the Supervisor API URL for add-on mode
 * The Supervisor proxies requests to Home Assistant Core
 * Note: We return the base URL without /api since the fetch method adds it
 */
export function getSupervisorHAUrl(): string {
  return 'http://supervisor/core';
}

/**
 * Get the Supervisor token for add-on authentication
 */
export function getSupervisorToken(): string | null {
  return process.env.SUPERVISOR_TOKEN || null;
}

/**
 * Get the embedded HA URL
 */
export function getEmbeddedHAUrl(): string {
  return process.env.HA_URL || 'http://homeassistant:8123';
}

/**
 * Onboarding status response
 */
interface OnboardingStep {
  step: string;
  done: boolean;
}

/**
 * Check if HA needs onboarding (accessible without auth)
 */
export async function checkHAOnboardingStatus(baseUrl: string): Promise<{ needsOnboarding: boolean; steps?: string[]; error?: string }> {
  try {
    console.log(`Checking HA onboarding status at ${baseUrl}/api/onboarding`);
    const response = await fetch(`${baseUrl}/api/onboarding`);
    console.log(`Onboarding check response: ${response.status}`);

    if (response.status === 404) {
      // Onboarding complete - API returns 404 when done
      console.log('Onboarding already complete (404)');
      return { needsOnboarding: false };
    }
    if (response.status === 200) {
      // HA API returns an array of steps directly
      const steps: OnboardingStep[] = await response.json();
      console.log('Onboarding data:', JSON.stringify(steps));
      const pendingSteps = steps.filter(s => !s.done).map(s => s.step);
      if (pendingSteps.length > 0) {
        console.log('Onboarding needed, pending steps:', pendingSteps);
        return { needsOnboarding: true, steps: pendingSteps };
      }
      console.log('All onboarding steps complete');
      return { needsOnboarding: false };
    }
    // Unexpected status - HA might not be ready
    console.error('Unexpected onboarding status:', response.status);
    return { needsOnboarding: false, error: `Unexpected status: ${response.status}` };
  } catch (err) {
    console.error('Error checking HA onboarding:', err);
    return { needsOnboarding: false, error: err instanceof Error ? err.message : 'Unknown error' };
  }
}

/**
 * Generate a random password for HA accounts
 */
export function generateRandomPassword(length: number = 16): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*';
  let password = '';
  const randomValues = new Uint32Array(length);
  crypto.getRandomValues(randomValues);
  for (let i = 0; i < length; i++) {
    password += chars[randomValues[i] % chars.length];
  }
  return password;
}

/**
 * Complete HA onboarding automatically (for embedded mode)
 * Creates a service account for SpoolmanSync to use internally
 * Returns the access token and service password if successful
 */
export async function completeHAOnboarding(baseUrl: string): Promise<{
  success: boolean;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: Date | null;
  servicePassword?: string;
  error?: string;
}> {
  try {
    console.log('Starting automatic HA onboarding...');

    // Generate random password for service account
    const servicePassword = generateRandomPassword();

    // Step 1: Create owner user for HA access
    // This user is used both by SpoolmanSync (via access token) and by users to login to HA
    const userResponse = await fetch(`${baseUrl}/api/onboarding/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'http://spoolmansync',
        name: 'Admin',
        username: 'admin',
        password: servicePassword,
        language: 'en',
      }),
    });

    if (!userResponse.ok) {
      const error = await userResponse.text();
      console.error('Failed to create user:', error);
      return { success: false, error: `Failed to create user: ${error}` };
    }

    const userData = await userResponse.json();
    const authCode = userData.auth_code;
    console.log('User created, got auth code');

    // Step 2: Exchange auth code for tokens
    const tokenResponse = await fetch(`${baseUrl}/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        client_id: 'http://spoolmansync',
      }),
    });

    if (!tokenResponse.ok) {
      const error = await tokenResponse.text();
      console.error('Failed to get tokens:', error);
      return { success: false, error: `Failed to get tokens: ${error}` };
    }

    const tokens = await tokenResponse.json();
    const accessToken = tokens.access_token;
    const refreshToken = tokens.refresh_token;
    console.log('Got access token');

    // Step 3: Complete core config
    await fetch(`${baseUrl}/api/onboarding/core_config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify({}),
    });
    console.log('Core config done');

    // Step 4: Skip analytics
    await fetch(`${baseUrl}/api/onboarding/analytics`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify({}),
    });
    console.log('Analytics done');

    // Step 5: Complete integration step
    // client_id and redirect_uri are required by HA's schema
    await fetch(`${baseUrl}/api/onboarding/integration`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        client_id: 'http://spoolmansync',
        redirect_uri: `${baseUrl}/`,
      }),
    });
    console.log('Integration done');

    console.log('HA onboarding completed successfully!');
    // Calculate token expiry (HA tokens typically expire in 30 min)
    const expiresAt = tokens.expires_in
      ? new Date(Date.now() + tokens.expires_in * 1000)
      : null;
    return { success: true, accessToken, refreshToken, expiresAt, servicePassword };
  } catch (err) {
    console.error('Error during HA onboarding:', err);
    return { success: false, error: err instanceof Error ? err.message : 'Unknown error' };
  }
}

export class HomeAssistantClient {
  private baseUrl: string;
  private clientId: string;
  private accessToken: string | null;
  private refreshToken: string | null;
  private expiresAt: Date | null;
  private embeddedMode: boolean;
  private addonMode: boolean;
  private refreshPromise: Promise<void> | null = null;

  /**
   * Authenticate with HA using username/password via the login flow API.
   * Used to re-authenticate when refresh tokens are invalidated (e.g., password change).
   *
   * Three-step flow:
   * 1. POST /auth/login_flow - start flow, get flow_id
   * 2. POST /auth/login_flow/{flow_id} - submit credentials, get auth code
   * 3. POST /auth/token - exchange auth code for tokens
   *
   * Returns null on any failure (invalid credentials, HA unreachable, etc.)
   */
  static async loginWithCredentials(
    baseUrl: string,
    username: string,
    password: string,
    clientId: string = 'http://spoolmansync'
  ): Promise<{ accessToken: string; refreshToken: string; expiresAt: Date } | null> {
    try {
      // Step 1: Start the login flow
      const flowResponse = await fetch(`${baseUrl}/auth/login_flow`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: clientId,
          handler: ['homeassistant', null],
          redirect_uri: `${clientId}/`,
        }),
      });

      if (!flowResponse.ok) {
        console.error('Failed to start login flow:', flowResponse.status);
        return null;
      }

      const flowData = await flowResponse.json();
      const flowId = flowData.flow_id;

      // Step 2: Submit credentials
      const loginResponse = await fetch(`${baseUrl}/auth/login_flow/${flowId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: clientId,
          username,
          password,
        }),
      });

      if (!loginResponse.ok) {
        console.error('Login flow submission failed:', loginResponse.status);
        return null;
      }

      const loginData = await loginResponse.json();

      if (loginData.type !== 'create_entry') {
        console.error('Login flow did not create entry:', loginData.type, loginData.errors);
        return null;
      }

      const authCode = loginData.result;

      // Step 3: Exchange auth code for tokens
      const tokenResponse = await fetch(`${baseUrl}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCode,
          client_id: clientId,
        }),
      });

      if (!tokenResponse.ok) {
        console.error('Token exchange failed:', tokenResponse.status);
        return null;
      }

      const tokens = await tokenResponse.json();
      const expiresAt = new Date(Date.now() + (tokens.expires_in || 1800) * 1000);

      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt,
      };
    } catch (err) {
      console.error('loginWithCredentials failed:', err);
      return null;
    }
  }

  constructor(
    baseUrl: string,
    accessToken?: string | null,
    refreshToken?: string | null,
    expiresAt?: Date | null,
    embeddedMode: boolean = false,
    clientId: string = 'http://spoolmansync',
    addonMode: boolean = false
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.clientId = clientId;
    this.accessToken = accessToken || null;
    this.refreshToken = refreshToken || null;
    this.expiresAt = expiresAt || null;
    this.embeddedMode = embeddedMode;
    this.addonMode = addonMode;
  }

  /**
   * Create a client for embedded mode (trusted networks, no auth needed)
   */
  static forEmbedded(): HomeAssistantClient {
    return new HomeAssistantClient(
      getEmbeddedHAUrl(),
      null,
      null,
      null,
      true
    );
  }

  /**
   * Create a client for add-on mode (uses Supervisor token)
   * The Supervisor token never expires while the add-on is running
   */
  static forAddon(): HomeAssistantClient | null {
    const token = getSupervisorToken();
    if (!token) {
      console.error('SUPERVISOR_TOKEN not available in add-on mode');
      return null;
    }
    return new HomeAssistantClient(
      getSupervisorHAUrl(),
      token,
      null, // No refresh token needed - Supervisor manages this
      null, // Token doesn't expire while add-on runs
      false,
      'http://spoolmansync',
      true // addonMode
    );
  }

  /**
   * Create a client from the stored connection or embedded/addon mode
   * Returns null if no valid connection/credentials exist
   */
  static async fromConnection(): Promise<HomeAssistantClient | null> {
    // Add-on mode: use Supervisor token, no database lookup needed
    if (isAddonMode()) {
      return HomeAssistantClient.forAddon();
    }

    // Check for stored connection first (works for both embedded and external)
    const connection = await prisma.hAConnection.findFirst();

    if (isEmbeddedMode()) {
      const haUrl = getEmbeddedHAUrl();
      // In embedded mode, require stored credentials from auto-onboarding
      if (connection) {
        return new HomeAssistantClient(
          haUrl,
          connection.accessToken,
          connection.refreshToken,
          connection.expiresAt,
          true,
          connection.clientId
        );
      }
      // No stored connection - auto-onboarding hasn't completed yet
      // The settings API handles onboarding, so return null here
      return null;
    }

    // External mode - require stored connection
    if (!connection) return null;

    return new HomeAssistantClient(
      connection.url,
      connection.accessToken,
      connection.refreshToken,
      connection.expiresAt,
      false,
      connection.clientId
    );
  }

  // Refresh the token this many ms before it actually expires, so the token
  // doesn't lapse between the expiry check and the subsequent API call.
  private static readonly TOKEN_REFRESH_MARGIN_MS = 60_000;

  /**
   * Refresh the access token if expired (or about to expire)
   */
  private async ensureValidToken(): Promise<void> {
    // Add-on mode: Supervisor token is always valid while add-on runs
    if (this.addonMode) {
      return;
    }

    // If no expiry set, or not expiring within the safety margin, token is valid
    if (
      !this.expiresAt ||
      new Date(Date.now() + HomeAssistantClient.TOKEN_REFRESH_MARGIN_MS) < this.expiresAt
    ) {
      return;
    }

    // If no refresh token, can't refresh
    if (!this.refreshToken) {
      throw new Error('Access token expired and no refresh token available');
    }

    // Coalesce concurrent refreshes: if one is already in flight, await it
    // instead of firing a second refresh request.
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = this.refreshAccessToken();
    try {
      await this.refreshPromise;
    } finally {
      this.refreshPromise = null;
    }
  }

  /**
   * Perform the actual token refresh against HA's /auth/token endpoint.
   */
  private async refreshAccessToken(): Promise<void> {
    // Refresh the token
    // Note: HA requires client_id for refresh token requests (must match original OAuth client_id)
    const response = await fetch(`${this.baseUrl}/auth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.refreshToken!,
        client_id: this.clientId,
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(
        `Failed to refresh HA access token: ${response.status}${body ? ` - ${body}` : ''}`
      );
    }

    const tokens = await response.json();
    this.accessToken = tokens.access_token;
    // Mirror loginWithCredentials: default to 1800s (30 min) if HA omits expires_in,
    // otherwise the token would be treated as never-expiring.
    this.expiresAt = new Date(Date.now() + (tokens.expires_in || 1800) * 1000);

    // HA may rotate the refresh token. Only adopt it when present so a response
    // without one doesn't clobber the stored refresh token with undefined/null.
    if (tokens.refresh_token) {
      this.refreshToken = tokens.refresh_token;
    }

    // Update stored tokens (only if we have a token)
    if (this.accessToken) {
      await prisma.hAConnection.updateMany({
        data: {
          accessToken: this.accessToken,
          expiresAt: this.expiresAt,
          // Persist the rotated refresh token only when HA returned a new one.
          ...(tokens.refresh_token ? { refreshToken: this.refreshToken } : {}),
        },
      });
    }
  }

  private async fetch<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    // Ensure token is valid before making request (only for OAuth mode)
    await this.ensureValidToken();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...options.headers as Record<string, string>,
    };

    // Add auth header if we have a token
    if (this.accessToken) {
      headers['Authorization'] = `Bearer ${this.accessToken}`;
    }

    const response = await fetch(`${this.baseUrl}/api${endpoint}`, {
      ...options,
      headers,
      signal: options.signal ?? AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`HA API error: ${response.status} - ${error}`);
    }

    return response.json();
  }

  /** Base URL this client talks to (the Supervisor proxy in add-on mode). */
  get url(): string {
    return this.baseUrl;
  }

  /** A currently valid access token, for the usage tracker's long-lived WebSocket. */
  async currentAccessToken(): Promise<string | null> {
    await this.ensureValidToken();
    return this.accessToken;
  }

  /**
   * Check if connection is valid
   */
  async checkConnection(): Promise<boolean> {
    try {
      // Ensure token is fresh before checking
      await this.ensureValidToken();

      const headers: Record<string, string> = {};
      if (this.accessToken) {
        headers['Authorization'] = `Bearer ${this.accessToken}`;
      }

      const response = await fetch(`${this.baseUrl}/api/`, { headers });
      console.log(`HA connection check to ${this.baseUrl}/api/ - status: ${response.status}`);
      return response.ok;
    } catch (err) {
      console.error(`HA connection check failed:`, err);
      return false;
    }
  }

  /**
   * Get all states
   */
  async getStates(): Promise<HAState[]> {
    return this.fetch('/states');
  }

  /**
   * Get states for a specific entity
   */
  async getState(entityId: string, signal?: AbortSignal): Promise<HAState> {
    return this.fetch(
      `/states/${pathSegment(entityId, 'entity ID')}`,
      signal ? { signal } : {}
    );
  }

  /**
   * Create or update a runtime state entity via Home Assistant's REST API
   * (`POST /api/states/<entity_id>`). Used for opt-in tray spool sensors (#117).
   */
  async setState(
    entityId: string,
    state: string,
    attributes: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<HAState> {
    return this.fetch(
      `/states/${pathSegment(entityId, 'entity ID')}`,
      {
        method: 'POST',
        body: JSON.stringify({ state, attributes }),
        ...(signal ? { signal } : {}),
      }
    );
  }

  /**
   * Delete a runtime state entity via Home Assistant's REST API
   * (`DELETE /api/states/<entity_id>`). Treats HTTP 404 as success (already absent)
   * and does not parse a JSON body because HA returns an empty 200 response.
   */
  async deleteState(entityId: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    const safeEntityId = pathSegment(entityId, 'entity ID');
    await this.ensureValidToken();

    const headers: Record<string, string> = {};
    if (this.accessToken) {
      headers['Authorization'] = `Bearer ${this.accessToken}`;
    }

    const response = await fetch(
      `${this.baseUrl}/api/states/${safeEntityId}`,
      {
        method: 'DELETE',
        headers,
        signal: signal ?? AbortSignal.timeout(15_000),
      }
    );

    if (response.status === 404 || response.ok) {
      return;
    }

    const error = await response.text();
    throw new Error(`HA API error: ${response.status} - ${error}`);
  }

  /**
   * Fetch states for a specific list of entity IDs with bounded concurrency.
   * Isolates SpoolmanSync from unrelated Home Assistant integrations that break
   * global `GET /api/states` (for example, non-JSON-serializable state attributes).
   *
   * - Individual 404s (registered entity with no current state) are skipped.
   * - Auth/OAuth refresh errors and HA-wide outages (network errors, 502/503/504,
   *   timeouts) abort the batch immediately via a shared AbortController and
   *   always rethrow even if earlier entities succeeded.
   * - Entity-isolated errors (HTTP 500, malformed JSON, invalid entity ID) are
   *   logged and skipped while other entities succeed; if every non-404 entity
   *   fails (0 states recovered), the first error is rethrown.
   */
  async getStatesForEntities(entityIds: string[], batchTimeoutMs = 30_000): Promise<HAState[]> {
    const uniqueIds = [...new Set(entityIds.map((id) => (id ? id.trim() : '')).filter(Boolean))];
    if (uniqueIds.length === 0) return [];

    // Validate/refresh OAuth token once upfront so an expired/revoked refresh token
    // fails fast before launching concurrent worker waves.
    await this.ensureValidToken();

    const MAX_CONCURRENCY = 10;
    const results: HAState[] = [];
    let nextIndex = 0;
    let isolatedFailures = 0;
    let firstIsolatedError: unknown = null;
    let fatalError: unknown = null;

    const batchController = new AbortController();
    const batchTimer = setTimeout(() => {
      batchController.abort(new DOMException('Timed out fetching HA entity states', 'TimeoutError'));
    }, batchTimeoutMs);

    const recordFatal = (err: unknown) => {
      if (!fatalError) {
        fatalError = batchController.signal.aborted && batchController.signal.reason !== undefined
          ? batchController.signal.reason
          : err;
        if (!batchController.signal.aborted) {
          batchController.abort(err);
        }
      }
    };

    const worker = async () => {
      while (!fatalError && !batchController.signal.aborted) {
        const idx = nextIndex++;
        if (idx >= uniqueIds.length) return;
        const entityId = uniqueIds[idx];
        try {
          const perRequestSignal = AbortSignal.any([batchController.signal, AbortSignal.timeout(15_000)]);
          const state = await this.getState(entityId, perRequestSignal);
          results.push(state);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/^HA API error: 404\b/.test(msg)) {
            continue;
          }
          if (isHAAuthError(err) || isHAOutageError(err)) {
            recordFatal(err);
            return;
          }
          isolatedFailures++;
          firstIsolatedError ??= err;
          console.warn(`[HA] Failed to fetch state for ${entityId}: ${msg}`);
        }
      }
    };

    try {
      const workerCount = Math.min(MAX_CONCURRENCY, uniqueIds.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    } finally {
      clearTimeout(batchTimer);
    }

    if (fatalError) throw fatalError;
    if (batchController.signal.aborted) {
      throw batchController.signal.reason ?? new DOMException('Timed out fetching HA entity states', 'TimeoutError');
    }
    if (results.length === 0 && isolatedFailures > 0) {
      throw firstIsolatedError;
    }
    return results;
  }

  /**
   * Send commands over a one-shot WebSocket connection to HA.
   * Opens WS, authenticates, sends all commands, collects results, then closes.
   */
  private async wsCommand<T>(commands: Array<{ type: string; [key: string]: unknown }>): Promise<T[]> {
    await this.ensureValidToken();

    // Build WS URL from base URL
    const wsUrl = this.baseUrl
      .replace(/^http:\/\//, 'ws://')
      .replace(/^https:\/\//, 'wss://')
      + '/api/websocket';

    return new Promise<T[]>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const results: T[] = new Array(commands.length);
      let received = 0;
      let nextId = 1;
      let settled = false;

      const finishResolve = (val: T[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        ws.close();
        resolve(val);
      };

      const finishReject = (err: Error, closeSocket = true) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (closeSocket) ws.close();
        reject(err);
      };

      const timeout = setTimeout(() => {
        const err = new Error('WebSocket command timed out after 30s');
        err.name = 'TimeoutError';
        finishReject(err);
      }, 30000);

      ws.on('message', (data: WebSocket.Data) => {
        if (settled) return;
        let msg: { type?: string; message?: string; success?: boolean; error?: unknown; id?: number; result?: T };
        try {
          msg = JSON.parse(data.toString());
        } catch (parseErr) {
          finishReject(new Error(`WebSocket invalid JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`));
          return;
        }

        if (msg.type === 'auth_required') {
          ws.send(JSON.stringify({
            type: 'auth',
            access_token: this.accessToken,
          }));
        } else if (msg.type === 'auth_ok') {
          for (const cmd of commands) {
            ws.send(JSON.stringify({ id: nextId++, ...cmd }));
          }
        } else if (msg.type === 'auth_invalid') {
          finishReject(new Error(`WebSocket authentication failed: ${msg.message || 'invalid token'}`));
        } else if (msg.type === 'result') {
          if (!msg.success) {
            finishReject(new Error(`WebSocket command failed: ${JSON.stringify(msg.error)}`));
            return;
          }
          const idx = (msg.id ?? 0) - 1; // ids are 1-based
          if (idx >= 0 && idx < commands.length) {
            results[idx] = msg.result as T;
            received++;
            if (received === commands.length) {
              finishResolve(results);
            }
          }
        }
      });

      ws.on('error', (err: Error) => {
        finishReject(new Error(`WebSocket error: ${err.message}`, { cause: err }), false);
      });

      ws.on('close', (code: number, reason: Buffer) => {
        const reasonText = reason?.toString('utf8').trim();
        finishReject(
          new Error(`WebSocket closed before response (code ${code}${reasonText ? `: ${reasonText}` : ''})`),
          false,
        );
      });
    });
  }

  /**
   * Fetch entity and device registries via WebSocket API.
   * These contain translation_key and device hierarchy data that the REST API doesn't expose.
   */
  async getEntityAndDeviceRegistry(): Promise<{
    entities: EntityRegistryEntry[];
    devices: DeviceRegistryEntry[];
  }> {
    const [entities, devices] = await this.wsCommand<EntityRegistryEntry[] | DeviceRegistryEntry[]>([
      { type: 'config/entity_registry/list' },
      { type: 'config/device_registry/list' },
    ]);
    return {
      entities: entities as unknown as EntityRegistryEntry[],
      devices: devices as unknown as DeviceRegistryEntry[],
    };
  }

  /**
   * Fetch extended entity registry entries via `config/entity_registry/get_entries`.
   * Unlike `config/entity_registry/list` (which returns HA's `as_partial_dict` without
   * `device_class` or `original_device_class`), `get_entries` returns full metadata.
   */
  async getExtendedEntityRegistryEntries(
    entityIds: string[]
  ): Promise<Record<string, ExtEntityRegistryEntry | null>> {
    const uniqueIds = [...new Set(entityIds.map((id) => (id ? id.trim() : '')).filter(Boolean))];
    if (uniqueIds.length === 0) return {};

    const CHUNK_SIZE = 250;
    const commands: Array<{ type: string; entity_ids: string[] }> = [];
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      commands.push({
        type: 'config/entity_registry/get_entries',
        entity_ids: uniqueIds.slice(i, i + CHUNK_SIZE),
      });
    }

    const responses = await this.wsCommand<Record<string, ExtEntityRegistryEntry | null>>(commands);
    const merged: Record<string, ExtEntityRegistryEntry | null> = {};
    for (const chunk of responses) {
      if (chunk && typeof chunk === 'object') {
        Object.assign(merged, chunk);
      }
    }
    return merged;
  }

  /**
   * Discover Bambu Lab printers using translation_key from the HA entity/device registries.
   *
   * translation_key is stable metadata set by ha-bambulab regardless of entity renames
   * or HA language settings. This replaces the regex-based approach that required
   * maintaining patterns for 17+ languages and broke on renamed entities.
   *
   * Discovery algorithm:
   * 1. Fetch entity + device registries via WebSocket (for translation_key, device hierarchy)
   * 2. Fetch all states via REST (for current values/attributes)
   * 3. Find printers: bambu_lab entities with translation_key === 'print_status'
   * 4. Walk device tree: printer → child devices (AMS, external spool) via via_device_id
   * 5. Classify child device entities by translation_key (tray_1-9, external_spool, etc.)
   */
  async discoverPrinters(): Promise<HAPrinter[]> {
    const [registryResult, statesResult] = await Promise.allSettled([
      this.getEntityAndDeviceRegistry(),
      this.getStates(),
    ]);

    if (registryResult.status === 'rejected') {
      throw registryResult.reason;
    }

    const { entities, devices } = registryResult.value;
    let states: HAState[];
    if (statesResult.status === 'fulfilled') {
      states = statesResult.value;
    } else if (isGlobalStatesFallbackError(statesResult.reason)) {
      // Unrelated HA integrations can crash global GET /api/states with HTTP 500
      // (e.g. non-JSON-serializable extra_state_attributes) or make it time out.
      // Because the WebSocket registry call already succeeded, fetch only our own
      // Bambu / Creality sensor states individually so SpoolmanSync keeps working.
      const candidateIds = entities
        .filter((e) =>
          !e.disabled_by &&
          e.entity_id.startsWith('sensor.') &&
          (e.platform === 'bambu_lab' || e.platform === 'ha_creality_ws')
        )
        .map((e) => e.entity_id);
      const reason = statesResult.reason instanceof Error
        ? statesResult.reason.message
        : String(statesResult.reason);
      console.warn(
        `[HA Discovery] Global /api/states failed (${reason}); falling back to per-entity state fetch for ${candidateIds.length} printer sensor(s).`
      );
      states = await this.getStatesForEntities(candidateIds);
    } else {
      throw statesResult.reason;
    }

    const stateMap = new Map(states.map(s => [s.entity_id, s]));

    // Build device → entities map (only bambu_lab sensor.* entities, non-disabled).
    // Excluding non-sensor domains (e.g. number.* external heater thresholds) prevents
    // setpoints from matching explicit humidity/temperature/drying rules and keeps the
    // fast path consistent with the per-entity fallback above.
    const bambuEntities = entities.filter(
      e => e.platform === 'bambu_lab' && !e.disabled_by && e.entity_id.startsWith('sensor.')
    );
    const deviceEntityMap = new Map<string, EntityRegistryEntry[]>();
    for (const entity of bambuEntities) {
      if (!entity.device_id) continue;
      if (!deviceEntityMap.has(entity.device_id)) {
        deviceEntityMap.set(entity.device_id, []);
      }
      deviceEntityMap.get(entity.device_id)!.push(entity);
    }

    // Find all print_status entities (identifies printers)
    const printerEntities = bambuEntities.filter(e =>
      getEffectiveTranslationKey(e) === 'print_status'
    );

    // Deduplicate by device_id — ha-bambulab may create versioned entities
    const laserDeviceIds = collectBambuLaserDeviceIds(entities, devices);
    const seenDevices = new Set<string>();
    const skippedPrintStatusNoDevice: string[] = [];
    const skippedLaserDevices: string[] = [];
    const printers: HAPrinter[] = [];

    for (const printerEntity of printerEntities) {
      if (!printerEntity.device_id) {
        skippedPrintStatusNoDevice.push(printerEntity.entity_id);
        continue;
      }
      if (seenDevices.has(printerEntity.device_id)) continue;
      seenDevices.add(printerEntity.device_id);

      // Skip standalone Bambu Lab laser engravers/cutters (e.g. R1, ha-bambulab #2552):
      // they share print_status/print_progress MQTT entities but have no FDM filament hardware.
      if (laserDeviceIds.has(printerEntity.device_id)) {
        const laserDevice = devices.find(d => d.id === printerEntity.device_id);
        skippedLaserDevices.push(laserDevice?.name_by_user || laserDevice?.name || printerEntity.entity_id);
        continue;
      }

      // If multiple print_status entities exist for this device, pick the best one
      const printStatusCandidates = printerEntities.filter(e => e.device_id === printerEntity.device_id);
      const bestPrinterEntity = pickBestEntity(printStatusCandidates, stateMap);
      if (!bestPrinterEntity) continue;

      const printerState = stateMap.get(bestPrinterEntity.entity_id);
      const printerDevice = devices.find(d => d.id === bestPrinterEntity.device_id);

      // Derive stable prefix from unique_id (always {Model}_{Serial}_{key})
      const prefix = bestPrinterEntity.unique_id
        .replace(/_print_status$/, '')
        .toLowerCase();

      const name = printerDevice?.name_by_user || printerDevice?.name || prefix;

      // Find child devices (AMS units, external spools) via device hierarchy
      const childDevices = devices.filter(d => d.via_device_id === bestPrinterEntity.device_id);

      // Classify child devices by their entities' translation_keys
      const amsUnits: HAAMS[] = [];
      const externalSpools: HATray[] = [];

      for (const childDevice of childDevices) {
        const childEntities = deviceEntityMap.get(childDevice.id) || [];

        // Check for tray entities (tray_1 through tray_9) → this is an AMS device
        const trayEntities = childEntities.filter(e => {
          const key = getEffectiveTranslationKey(e);
          return key !== null && /^tray_[1-9]$/.test(key);
        });

        // Check for external_spool entity → this is an External Spool device
        const extSpoolEntities = childEntities.filter(e =>
          getEffectiveTranslationKey(e) === 'external_spool'
        );

        if (trayEntities.length > 0) {
          // The AMS 3H (H3C nine-tray) and AMS 3P (P3C seven-tray) are distinct
          // rack AMS device types, and an A2L's AMS Lite sits on bus unit 16
          // (device name suffix `_AMS_17`). Detect them before numbering so they
          // keep their own display names and stable numeric ids.
          const isAms3h = isAms3hDevice(childDevice);
          const isAms3p = !isAms3h && isAms3pDevice(childDevice);
          const parsedAmsNumber = parseAmsNumber(childDevice);
          const isAmsLiteMixed = !isAms3h && !isAms3p && parsedAmsNumber === AMS_LITE_MIXED_NUMBER;
          const amsNumber = isAms3h ? AMS_3H_NUMBER : isAms3p ? AMS_3P_NUMBER : parsedAmsNumber;
          const dryingBlockedEntity = pickBestEntity(
            childEntities.filter(e => getEffectiveTranslationKey(e) === 'drying_blocked'),
            stateMap
          );
          const humidityIndexEntity = pickBestEntity(
            childEntities.filter(e => getEffectiveTranslationKey(e) === 'humidity_index'),
            stateMap
          );
          // Rack AMS units (AMS 3H / AMS 3P) report per-zone humidity and temperature
          // rather than a single cabinet reading. Pick the highest (worst-case) reading.
          const zoneHumidityEntities = childEntities.filter(e => getEffectiveTranslationKey(e) === 'zone_humidity');
          const zoneTempEntities = childEntities.filter(e => getEffectiveTranslationKey(e) === 'zone_temperature');

          // Match explicit translation_key first; only fall back to device_class when
          // no explicit key matched AND no zone_* entities exist. Explicitly exclude
          // drying_temperature so AMS 2 Pro / AMS HT heater sensors never pollute cabinet temp.
          const explicitHumidityEntities = childEntities.filter(e => {
            const key = getEffectiveTranslationKey(e);
            return key === 'humidity' || key === 'ams_humidity';
          });
          const humidityPctEntity = explicitHumidityEntities.length > 0
            ? pickBestEntity(explicitHumidityEntities, stateMap)
            : zoneHumidityEntities.length === 0
              ? pickBestEntity(
                  childEntities.filter(e => {
                    if (!e.entity_id.startsWith('sensor.')) return false;
                    const key = getEffectiveTranslationKey(e);
                    if (key === 'humidity_index' || key === 'zone_humidity') return false;
                    const st = stateMap.get(e.entity_id);
                    return st?.attributes.device_class === 'humidity';
                  }),
                  stateMap
                )
              : undefined;

          const explicitTempEntities = childEntities.filter(e => {
            const key = getEffectiveTranslationKey(e);
            return key === 'ams_temp' || key === 'temperature';
          });
          const tempEntity = explicitTempEntities.length > 0
            ? pickBestEntity(explicitTempEntities, stateMap)
            : zoneTempEntities.length === 0
              ? pickBestEntity(
                  childEntities.filter(e => {
                    if (!e.entity_id.startsWith('sensor.')) return false;
                    const key = getEffectiveTranslationKey(e);
                    if (key === 'zone_temperature' || key === 'drying_temperature' || key === 'drying_temp') {
                      return false;
                    }
                    if (
                      /(?:^|_)drying_temp(?:erature)?(?:_\d+)?$/i.test(e.entity_id) ||
                      /_drying_temp(?:erature)?$/i.test(e.unique_id || '')
                    ) {
                      return false;
                    }
                    const st = stateMap.get(e.entity_id);
                    return st?.attributes.device_class === 'temperature';
                  }),
                  stateMap
                )
              : undefined;

          const dryingEntities = childEntities.filter(e => {
            const key = getEffectiveTranslationKey(e);
            return key !== null && isDryingTranslationKey(key);
          });
          const dryingEntity = pickBestEntity(dryingEntities, stateMap);

          const environment: HAAMSEnvironment = {};
          if (humidityPctEntity) {
            const st = stateMap.get(humidityPctEntity.entity_id);
            const val = parseFloat(st?.state ?? '');
            if (Number.isFinite(val) && val >= 0 && val <= 100) {
              environment.humidity_percent = Math.round(val);
              environment.humidity_entity_id = humidityPctEntity.entity_id;
            }
          }
          if (environment.humidity_percent === undefined && zoneHumidityEntities.length > 0) {
            let maxHum = -1;
            let maxId: string | undefined;
            for (const ze of zoneHumidityEntities) {
              const st = stateMap.get(ze.entity_id);
              const val = parseFloat(st?.state ?? '');
              if (Number.isFinite(val) && val >= 0 && val <= 100 && val > maxHum) {
                maxHum = val;
                maxId = ze.entity_id;
              }
            }
            if (maxHum >= 0 && maxId) {
              environment.humidity_percent = Math.round(maxHum);
              environment.humidity_entity_id = maxId;
            }
          }
          if (humidityIndexEntity) {
            const st = stateMap.get(humidityIndexEntity.entity_id);
            const val = parseInt(st?.state ?? '', 10);
            if (Number.isFinite(val) && val >= 1 && val <= 5) {
              environment.humidity_index = val;
              if (!environment.humidity_entity_id) environment.humidity_entity_id = humidityIndexEntity.entity_id;
            }
          }
          if (tempEntity) {
            const st = stateMap.get(tempEntity.entity_id);
            const val = parseFloat(st?.state ?? '');
            if (Number.isFinite(val) && val > -50 && val < 200) {
              environment.temperature = Math.round(val * 10) / 10;
              environment.temperature_unit = typeof st?.attributes.unit_of_measurement === 'string'
                ? st.attributes.unit_of_measurement
                : '°C';
              environment.temperature_entity_id = tempEntity.entity_id;
            }
          }
          if (environment.temperature === undefined && zoneTempEntities.length > 0) {
            let maxTemp = -Infinity;
            let bestZone: { entityId: string; unit: string } | undefined;
            for (const ze of zoneTempEntities) {
              const st = stateMap.get(ze.entity_id);
              const val = parseFloat(st?.state ?? '');
              if (Number.isFinite(val) && val > -50 && val < 200 && val > maxTemp) {
                maxTemp = val;
                bestZone = {
                  entityId: ze.entity_id,
                  unit: typeof st?.attributes.unit_of_measurement === 'string' ? st.attributes.unit_of_measurement : '°C',
                };
              }
            }
            if (bestZone && Number.isFinite(maxTemp)) {
              environment.temperature = Math.round(maxTemp * 10) / 10;
              environment.temperature_unit = bestZone.unit;
              environment.temperature_entity_id = bestZone.entityId;
            }
          }
          if (dryingEntities.length > 0) {
            environment.drying_entity_ids = [...new Set(dryingEntities.map((de) => de.entity_id))];
            let maxActiveMinutes = 0;
            let maxActiveEntityId: string | undefined;
            let inactiveEntityId: string | undefined;

            for (const de of dryingEntities) {
              const mins = parseDryingRemainingMinutes(stateMap.get(de.entity_id));
              if (mins === null) continue;
              if (mins > 0) {
                if (mins > maxActiveMinutes) {
                  maxActiveMinutes = mins;
                  maxActiveEntityId = de.entity_id;
                }
              } else if (!inactiveEntityId) {
                inactiveEntityId = de.entity_id;
              }
            }

            if (maxActiveEntityId) {
              environment.drying_entity_id = maxActiveEntityId;
              environment.drying_active = true;
              environment.drying_remaining_minutes = maxActiveMinutes;
            } else if (inactiveEntityId) {
              const bestDryingMins = dryingEntity ? parseDryingRemainingMinutes(stateMap.get(dryingEntity.entity_id)) : null;
              environment.drying_entity_id = bestDryingMins === 0 ? dryingEntity!.entity_id : inactiveEntityId;
              environment.drying_active = false;
              environment.drying_remaining_minutes = 0;
            } else if (dryingEntity) {
              environment.drying_entity_id = dryingEntity.entity_id;
            }
          }

          if (dryingBlockedEntity) {
            const st = stateMap.get(dryingBlockedEntity.entity_id);
            const stateReason = typeof st?.state === 'string' ? st.state.trim().toLowerCase() : '';
            if (stateReason && stateReason !== 'unavailable' && stateReason !== 'none') {
              const rawReasons = Array.isArray(st?.attributes?.reasons)
                ? st.attributes.reasons
                    .filter((r): r is string => typeof r === 'string')
                    .map((r) => r.trim().toLowerCase())
                    .filter((r) => r.length > 0 && r !== 'none' && r !== 'unavailable')
                : [];
              const reasons = rawReasons.length > 0
                ? [...new Set(rawReasons)]
                : stateReason !== 'unknown'
                  ? [stateReason]
                  : [];
              if (reasons.length > 0) {
                environment.drying_blocked_reasons = reasons;
              }
            }
          }

          const hasEnv = Object.keys(environment).length > 0;
          const amsModel = childDevice.model?.trim() || undefined;
          const isAmsHt = amsNumber >= 128 || /ams[- ]?ht/i.test(amsModel ?? '');
          const isAms2 = /^ams\s*2(\s+pro)?$/i.test(amsModel ?? '');
          const isNonDryingModel = isAms3p || isAmsLiteMixed || /^ams(\s+lite)?$/i.test(amsModel ?? '');
          const dryingBlockedState = (stateMap.get(dryingBlockedEntity?.entity_id ?? '')?.state ?? '').trim().toLowerCase();
          const dryingBlockedAvailable = Boolean(
            dryingBlockedEntity &&
            dryingBlockedState.length > 0 &&
            dryingBlockedState !== 'unavailable' &&
            dryingBlockedState !== 'unknown'
          );
          const canDry = Boolean(
            childDevice.id &&
            !isNonDryingModel &&
            (isAms2 || isAmsHt || isAms3h || Boolean(dryingEntity) || dryingBlockedAvailable)
          );
          // Bambu Studio dryer specs (ha-bambulab PR #2524): AMS 2 Pro caps at 65 C;
          // AMS HT and AMS 3H support up to 85 C.
          const maxDryingTemp = canDry ? (isAmsHt || isAms3h ? 85 : 65) : undefined;
          const ams: HAAMS = {
            entity_id: humidityIndexEntity?.entity_id || humidityPctEntity?.entity_id || zoneHumidityEntities[0]?.entity_id || trayEntities[0].entity_id,
            name: isAms3h
              ? AMS_3H_NAME
              : isAms3p
                ? AMS_3P_NAME
                : isAmsLiteMixed
                  ? AMS_LITE_NAME
                  : amsNumber >= 128
                    ? `AMS HT${amsNumber > 128 ? ` ${amsNumber - 127}` : ''}`
                    : `AMS ${amsNumber}`,
            ams_number: amsNumber,
            device_id: childDevice.id,
            ...(amsModel ? { model: amsModel } : {}),
            ...(canDry ? { can_dry: true, max_drying_temp: maxDryingTemp } : {}),
            trays: [],
            ...(hasEnv ? { environment } : {}),
          };

          for (const trayEntity of trayEntities) {
            const key = getEffectiveTranslationKey(trayEntity)!;
            const trayNum = parseInt(key.replace('tray_', ''), 10);

            // If multiple entities for same tray (versioned), pick the best
            const sameTray = trayEntities.filter(e => getEffectiveTranslationKey(e) === key);
            const bestTray = pickBestEntity(sameTray, stateMap);
            if (!bestTray || bestTray.entity_id !== trayEntity.entity_id) continue;

            const trayState = stateMap.get(bestTray.entity_id);
            ams.trays.push({
              entity_id: bestTray.entity_id,
              unique_id: bestTray.unique_id,
              tray_number: trayNum,
              name: trayState?.attributes.name as string,
              color: trayState?.attributes.color as string,
              material: trayState?.attributes.type as string,
              tray_uuid: trayState?.attributes.tray_uuid as string,
              remaining_weight: trayState?.attributes.remain as number,
              remaining_weight_g: amsRemainingWeightGrams(trayState),
            });
          }

          // Sort trays by tray number
          ams.trays.sort((a, b) => a.tray_number - b.tray_number);
          amsUnits.push(ams);
        }

        if (extSpoolEntities.length > 0) {
          const bestExt = pickBestEntity(extSpoolEntities, stateMap);
          if (!bestExt) continue;

          const extState = stateMap.get(bestExt.entity_id);

          externalSpools.push({
            entity_id: bestExt.entity_id,
            unique_id: bestExt.unique_id,
            tray_number: 0,
            is_external: true,
            // Only a deliberate rename in HA. ha-bambulab always names the device
            // itself ("X2D_<serial>_ExternalSpool"), so taking device.name would
            // put that serial in the dashboard and in Spoolman locations for every
            // user who never renamed anything.
            slot_name: childDevice.name_by_user?.trim() || undefined,
            name: extState?.attributes.name as string,
            color: extState?.attributes.color as string,
            material: extState?.attributes.type as string,
            tray_uuid: extState?.attributes.tray_uuid as string,
            remaining_weight: extState?.attributes.remain as number,
          });
        }
      }

      // Sort AMS units by number, external spools by index derived from unique_id
      amsUnits.sort((a, b) => a.ams_number - b.ams_number);
      externalSpools.sort((a, b) => {
        const aEntity = bambuEntities.find(e => e.entity_id === a.entity_id);
        const bEntity = bambuEntities.find(e => e.entity_id === b.entity_id);
        return getExternalSpoolIndex(aEntity?.unique_id || '') - getExternalSpoolIndex(bEntity?.unique_id || '');
      });

      // Dual-nozzle printers (H2D, X2D, ...) expose two external spool slots, and
      // calling both "External" left them indistinguishable in the UI and sharing
      // one Spoolman location. Number them by the index in their unique_id, which
      // is also what the sort above orders them by. A slot the user renamed in HA
      // keeps that name. Printers with a single slot stay unlabeled.
      if (externalSpools.length > 1) {
        for (const ext of externalSpools) {
          if (ext.slot_name) continue;
          ext.slot_name = `External ${getExternalSpoolIndex(ext.unique_id || '')}`;
        }
      }

      // Find printer-level entities by translation_key
      const printerDeviceEntities = deviceEntityMap.get(bestPrinterEntity.device_id!) || [];

      const findPrinterEntity = (key: string) => {
        const candidates = printerDeviceEntities.filter(e => getEffectiveTranslationKey(e) === key);
        return pickBestEntity(candidates, stateMap);
      };

      const printer: HAPrinter = {
        brand: 'bambu_lab',
        entity_id: bestPrinterEntity.entity_id,
        name,
        state: printerState?.state || 'unknown',
        prefix,
        entry_id: deviceConfigEntryId(printerDevice),
        device_id: bestPrinterEntity.device_id ?? undefined,
        ams_units: amsUnits,
        external_spools: externalSpools,
        current_stage_entity: findPrinterEntity('stage')?.entity_id,
        print_weight_entity: findPrinterEntity('print_weight')?.entity_id,
        print_progress_entity: findPrinterEntity('print_progress')?.entity_id,
        job_name_entity: findPrinterEntity('subtask_name')?.entity_id,
        gcode_file_entity: findPrinterEntity('gcode_file')?.entity_id,
        skipped_objects_entity: findPrinterEntity('skipped_objects')?.entity_id,
      };

      printers.push(printer);
    }

    // Log Bambu discovery gaps only when zero Bambu printers were found despite bambu_lab entities existing
    const allBambuEntities = entities.filter(e => e.platform === 'bambu_lab');
    if (printers.length === 0 && allBambuEntities.length > 0) {
      const disabledPrintStatus = allBambuEntities.filter(
        e =>
          Boolean(e.disabled_by) &&
          getEffectiveTranslationKey(e) === 'print_status' &&
          (!e.device_id || !laserDeviceIds.has(e.device_id))
      );
      const disabledLaserDevices = [...new Set(
        allBambuEntities
          .filter(
            e =>
              Boolean(e.disabled_by) &&
              getEffectiveTranslationKey(e) === 'print_status' &&
              e.device_id !== null &&
              laserDeviceIds.has(e.device_id)
          )
          .map(e => {
            const dev = devices.find(d => d.id === e.device_id);
            return dev?.name_by_user || dev?.name || e.entity_id;
          })
      )];
      const allSkippedLasers = [...new Set([...skippedLaserDevices, ...disabledLaserDevices])];
      const deviceById = new Map(devices.map(d => [d.id, d]));
      const onlyNonPrinterBambuEntities =
        laserDeviceIds.size > 0 &&
        allBambuEntities.every(e => {
          if (!e.device_id) return false;
          if (laserDeviceIds.has(e.device_id)) return true;
          const dev = deviceById.get(e.device_id);
          return Boolean(dev && isNonPrinterBambuModel(dev.model));
        });
      if (disabledPrintStatus.length > 0) {
        console.warn(
          `[HA Discovery] Found ${disabledPrintStatus.length} disabled bambu_lab print_status entity(ies) (${disabledPrintStatus.map(e => e.entity_id).join(', ')}). Enable the print_status sensor in Home Assistant so SpoolmanSync can discover the printer.`
        );
      } else if (skippedPrintStatusNoDevice.length > 0) {
        console.warn(
          `[HA Discovery] Found bambu_lab print_status entity(ies) with no device_id (${skippedPrintStatusNoDevice.join(', ')}); cannot link printer devices.`
        );
      } else if (onlyNonPrinterBambuEntities) {
        const suffix = allSkippedLasers.length > 0 ? ` (${allSkippedLasers.join(', ')})` : '';
        console.log(
          `[HA Discovery] Skipped ${allSkippedLasers.length || 1} Bambu Lab laser engraver device(s)${suffix}; no 3D printers found.`
        );
      } else {
        const sampleSensors = [...new Set(
          allBambuEntities
            .filter(e => !e.disabled_by && e.entity_id.startsWith('sensor.'))
            .map(e => (e.translation_key ? `key:${e.translation_key}` : `id:${e.entity_id}`))
        )].slice(0, 12);
        console.warn(
          `[HA Discovery] Found ${allBambuEntities.length} bambu_lab entity(ies) in Home Assistant, but none with translation_key="print_status"${sampleSensors.length > 0 ? ` (sample sensors: ${sampleSensors.join(', ')})` : ''}.`
        );
      }
    }

    // Discover Creality printers from ha_creality_ws integration
    const crealityPrinters = this.discoverCrealityPrinters(entities, devices, stateMap);
    printers.push(...crealityPrinters);

    if (printers.length === 0 && allBambuEntities.length === 0) {
      const crealityEntityCount = entities.filter(e => e.platform === 'ha_creality_ws').length;
      console.warn(
        `[HA Discovery] Discovered 0 printers (entity registry has ${entities.length} total entity(ies), 0 bambu_lab, ${crealityEntityCount} ha_creality_ws).`
      );
    }

    // Single-spool / non-AMS printers (e.g. Ender 3 V3 KE with no CFS) expose no
    // assignable slot, so they can't be tracked. Synthesize one virtual external
    // spool slot for any discovered printer that has zero AMS units and zero
    // external spools, so the user can assign a spool to it (issue #68). The
    // synthetic id has no backing HA entity; it is used purely as the assignment
    // key (active_tray), so it never passes through the entity_id→unique_id
    // resolver and survives unchanged end-to-end.
    for (const printer of printers) {
      if (printer.ams_units.length === 0 && printer.external_spools.length === 0) {
        const syntheticId = `${printer.prefix}_virtual_external_spool`;
        printer.external_spools.push({
          entity_id: syntheticId,
          unique_id: syntheticId,
          tray_number: 0,
          is_external: true,
        });
      }
    }

    return printers;
  }

  /**
   * Discover Creality printers from ha_creality_ws integration.
   * Uses entity_id pattern matching (ha_creality_ws doesn't use translation_key).
   *
   * Entity patterns:
   *   Print status:     sensor.<name>_print_status
   *   CFS slot:         sensor.<name>_cfs_box_<N>_slot_<M>_filament/color/percent
   *   CFS external:     sensor.<name>_cfs_external_filament/color/percent
   *   Used material:    sensor.<name>_used_material_length
   *   Print progress:   sensor.<name>_print_progress
   */
  private discoverCrealityPrinters(
    entities: EntityRegistryEntry[],
    devices: DeviceRegistryEntry[],
    stateMap: Map<string, HAState>,
  ): HAPrinter[] {
    const crealityEntities = entities.filter(
      e => e.platform === 'ha_creality_ws' && !e.disabled_by && e.entity_id.startsWith('sensor.')
    );
    if (crealityEntities.length === 0) return [];

    // Build device → entities map
    const deviceEntityMap = new Map<string, EntityRegistryEntry[]>();
    for (const entity of crealityEntities) {
      if (!entity.device_id) continue;
      if (!deviceEntityMap.has(entity.device_id)) {
        deviceEntityMap.set(entity.device_id, []);
      }
      deviceEntityMap.get(entity.device_id)!.push(entity);
    }

    // Find printer devices by print_status entity
    const printerEntities = crealityEntities.filter(e =>
      crealityKey('print_status').test(e.entity_id)
    );

    const seenDevices = new Set<string>();
    const printers: HAPrinter[] = [];

    for (const printerEntity of printerEntities) {
      if (!printerEntity.device_id || seenDevices.has(printerEntity.device_id)) continue;
      seenDevices.add(printerEntity.device_id);

      const printStatusCandidates = printerEntities.filter(e => e.device_id === printerEntity.device_id);
      const bestPrinterEntity = pickBestEntity(printStatusCandidates, stateMap);
      if (!bestPrinterEntity) continue;

      const printerState = stateMap.get(bestPrinterEntity.entity_id);
      const printerDevice = devices.find(d => d.id === bestPrinterEntity.device_id);

      // Derive prefix from entity_id: remove "sensor." prefix and "_print_status"
      // suffix. A collision suffix is kept: it is what tells two such printers apart.
      const prefix = bestPrinterEntity.entity_id
        .replace(/^sensor\./, '')
        .replace(/_print_status(_\d+)?$/, '$1');

      const name = printerDevice?.name_by_user || printerDevice?.name || prefix;

      // Gather all entities for this printer — include device entities and child device entities
      const allPrinterEntities: EntityRegistryEntry[] = [
        ...(deviceEntityMap.get(bestPrinterEntity.device_id!) || []),
      ];

      // Also check child devices (CFS boxes may be child devices)
      const childDevices = devices.filter(d => d.via_device_id === bestPrinterEntity.device_id);
      for (const childDevice of childDevices) {
        allPrinterEntities.push(...(deviceEntityMap.get(childDevice.id) || []));
      }

      // Find CFS slot entities by pattern matching and deduplicate by (boxNum, slotNum)
      // using pickBestEntity so stale unavailable entities never duplicate slots or beat active _2 entities.
      const cfsSlotPattern = /cfs_box_(\d+)_slot_(\d+)_filament(?:_\d+)?$/;
      const slotFilamentEntities = allPrinterEntities.filter(e =>
        cfsSlotPattern.test(e.entity_id)
      );

      const slotCandidatesByBox = new Map<number, Map<number, EntityRegistryEntry[]>>();
      for (const slotEntity of slotFilamentEntities) {
        const match = slotEntity.entity_id.match(cfsSlotPattern)!;
        const boxNum = parseInt(match[1], 10);
        const slotNum = parseInt(match[2], 10);

        let boxSlots = slotCandidatesByBox.get(boxNum);
        if (!boxSlots) {
          boxSlots = new Map<number, EntityRegistryEntry[]>();
          slotCandidatesByBox.set(boxNum, boxSlots);
        }
        const candidates = boxSlots.get(slotNum) ?? [];
        candidates.push(slotEntity);
        boxSlots.set(slotNum, candidates);
      }

      // Group deduplicated slots by box number
      const boxMap = new Map<number, HATray[]>();
      for (const [boxNum, slotMap] of slotCandidatesByBox) {
        const trays: HATray[] = [];
        for (const [slotNum, candidates] of slotMap) {
          const bestSlotEntity = pickBestEntity(candidates, stateMap);
          if (!bestSlotEntity) continue;

          const slotState = stateMap.get(bestSlotEntity.entity_id);
          const attrs = slotState?.attributes || {};

          const attrBoxId = typeof attrs.box_id === 'number' && Number.isInteger(attrs.box_id) && attrs.box_id >= 0
            ? attrs.box_id
            : boxNum;
          const attrSlotId = typeof attrs.slot_id === 'number' && Number.isInteger(attrs.slot_id) && attrs.slot_id >= 0 && attrs.slot_id <= 3
            ? attrs.slot_id
            : slotNum - 1;

          trays.push({
            entity_id: bestSlotEntity.entity_id,
            unique_id: bestSlotEntity.unique_id,
            tray_number: slotNum,
            name: attrs.name as string,
            color: normalizeCrealityColorHex(attrs.color_hex),
            material: attrs.type as string,
            creality_box_id: attrBoxId,
            creality_slot_id: attrSlotId,
            // Deliberately NO tray_uuid: the slot's `rfid` attribute is Creality's
            // material-type code, not a per-spool serial. See src/lib/creality.ts.
          });
        }
        if (trays.length > 0) {
          boxMap.set(boxNum, trays);
        }
      }

      // Build HAAMS units from box map
      const amsUnits: HAAMS[] = [];
      for (const [boxNum, trays] of boxMap) {
        // Find humidity and temperature entities for this CFS box
        const humidityPattern = new RegExp(`[._]cfs_box_${boxNum}_humidity(?:_\\d+)?$`);
        const tempPattern = new RegExp(`[._]cfs_box_${boxNum}_temp(?:erature)?(?:_\\d+)?$`);
        const humidityEntity = pickBestEntity(
          allPrinterEntities.filter(e => humidityPattern.test(e.entity_id)),
          stateMap
        );
        const tempEntity = pickBestEntity(
          allPrinterEntities.filter(e => tempPattern.test(e.entity_id)),
          stateMap
        );

        const environment: HAAMSEnvironment = {};
        if (humidityEntity) {
          const st = stateMap.get(humidityEntity.entity_id);
          const val = parseFloat(st?.state ?? '');
          if (Number.isFinite(val) && val >= 0 && val <= 100) {
            environment.humidity_percent = Math.round(val);
            environment.humidity_entity_id = humidityEntity.entity_id;
          }
        }
        if (tempEntity) {
          const st = stateMap.get(tempEntity.entity_id);
          const val = parseFloat(st?.state ?? '');
          if (Number.isFinite(val) && val > -50 && val < 200) {
            environment.temperature = Math.round(val * 10) / 10;
            environment.temperature_unit = typeof st?.attributes.unit_of_measurement === 'string'
              ? st.attributes.unit_of_measurement
              : '°C';
            environment.temperature_entity_id = tempEntity.entity_id;
          }
        }

        trays.sort((a, b) => a.tray_number - b.tray_number);

        amsUnits.push({
          entity_id: humidityEntity?.entity_id || trays[0].entity_id,
          name: `CFS Box ${boxNum}`,
          ams_number: boxNum,
          trays,
          ...(Object.keys(environment).length > 0 ? { environment } : {}),
        });
      }
      amsUnits.sort((a, b) => a.ams_number - b.ams_number);

      // Find external filament entity
      const externalSpools: HATray[] = [];
      const extFilamentEntity = pickBestEntity(
        allPrinterEntities.filter(e => crealityKey('cfs_external_filament').test(e.entity_id)),
        stateMap
      );
      if (extFilamentEntity) {
        const extState = stateMap.get(extFilamentEntity.entity_id);
        const attrs = extState?.attributes || {};
        const extBoxId = typeof attrs.box_id === 'number' && Number.isInteger(attrs.box_id) && attrs.box_id >= 0
          ? attrs.box_id
          : undefined;
        const extSlotId = typeof attrs.slot_id === 'number' && Number.isInteger(attrs.slot_id) && attrs.slot_id >= 0 && attrs.slot_id <= 3
          ? attrs.slot_id
          : undefined;
        externalSpools.push({
          entity_id: extFilamentEntity.entity_id,
          unique_id: extFilamentEntity.unique_id,
          tray_number: 0,
          is_external: true,
          name: attrs.name as string,
          color: normalizeCrealityColorHex(attrs.color_hex),
          material: attrs.type as string,
          ...(extBoxId !== undefined && extSlotId !== undefined
            ? { creality_box_id: extBoxId, creality_slot_id: extSlotId }
            : {}),
          // Deliberately NO tray_uuid: the slot's `rfid` attribute is Creality's
          // material-type code, not a per-spool serial. See src/lib/creality.ts.
        });
      }

      // Find print-related entities
      const usedMaterialEntity = pickBestEntity(
        allPrinterEntities.filter(e => crealityKey('used_material_length').test(e.entity_id)),
        stateMap
      );
      const printProgressEntity = pickBestEntity(
        allPrinterEntities.filter(e => crealityKey('print_progress').test(e.entity_id)),
        stateMap
      );

      printers.push({
        brand: 'creality',
        entity_id: bestPrinterEntity.entity_id,
        name,
        state: printerState?.state || 'unknown',
        prefix,
        entry_id: deviceConfigEntryId(printerDevice),
        device_id: bestPrinterEntity.device_id ?? undefined,
        ams_units: amsUnits,
        external_spools: externalSpools,
        print_progress_entity: printProgressEntity?.entity_id,
        used_material_entity: usedMaterialEntity?.entity_id,
      });
    }

    return printers;
  }

  /**
   * Get a mapping of entity_id → unique_id for all printer integration entities.
   * Used by the webhook handler to convert entity_ids to stable unique_ids.
   */
  async getEntityIdToUniqueIdMap(): Promise<Map<string, string>> {
    const registry = await this.getTrayEntityRegistry();
    return new Map([...registry].map(([entityId, { uniqueId }]) => [entityId, uniqueId]));
  }

  /**
   * entity_id → { uniqueId, platform, entryId, printStatusEntityId } for the supported printer integrations.
   *
   * Callers that need the platform, owning config entry, or printer status entity
   * as well as the unique_id must use this rather than pairing getEntityIdToUniqueIdMap()
   * with a second lookup: each call opens its own WebSocket connection, and the webhook
   * runs on every tray change.
   */
  async getTrayEntityRegistry(): Promise<
    Map<
      string,
      {
        uniqueId: string;
        platform: string;
        entryId?: string;
        printStatusEntityId?: string;
        printStatusEntityIds?: string[];
      }
    >
  > {
    const supportedPlatforms = new Set(['bambu_lab', 'ha_creality_ws']);
    const { entities, devices } = await this.getEntityAndDeviceRegistry();
    const deviceById = new Map((devices ?? []).map(d => [d.id, d]));

    const findRootDeviceId = (deviceId: string | null): string | null => {
      if (!deviceId) return null;
      let currentId: string | null = deviceId;
      const visited = new Set<string>();
      while (currentId && !visited.has(currentId)) {
        visited.add(currentId);
        const parentId: string | null = deviceById.get(currentId)?.via_device_id ?? null;
        if (!parentId || !deviceById.has(parentId)) return currentId;
        currentId = parentId;
      }
      return currentId;
    };

    const printStatusByPrinterDevice = new Map<string, string[]>();
    const addPrintStatus = (deviceId: string, entityId: string) => {
      const list = printStatusByPrinterDevice.get(deviceId) ?? [];
      if (!list.includes(entityId)) list.push(entityId);
      printStatusByPrinterDevice.set(deviceId, list);
    };
    for (const entity of entities) {
      if (entity.disabled_by || !entity.device_id || !entity.entity_id.startsWith('sensor.')) continue;
      if (entity.platform === 'bambu_lab' && getEffectiveTranslationKey(entity) === 'print_status') {
        addPrintStatus(entity.device_id, entity.entity_id);
      } else if (entity.platform === 'ha_creality_ws' && crealityKey('print_status').test(entity.entity_id)) {
        addPrintStatus(entity.device_id, entity.entity_id);
      }
    }

    const map = new Map<
      string,
      {
        uniqueId: string;
        platform: string;
        entryId?: string;
        printStatusEntityId?: string;
        printStatusEntityIds?: string[];
      }
    >();
    for (const entity of entities) {
      if (!supportedPlatforms.has(entity.platform)) continue;
      const dev = entity.device_id ? deviceById.get(entity.device_id) : undefined;
      const rootDeviceId = findRootDeviceId(entity.device_id);
      const rootDev = rootDeviceId ? deviceById.get(rootDeviceId) : undefined;
      const entryId = deviceConfigEntryId(rootDev) ?? deviceConfigEntryId(dev);
      const printStatusEntityIds = rootDeviceId ? printStatusByPrinterDevice.get(rootDeviceId) : undefined;
      const printStatusEntityId = printStatusEntityIds?.[0];
      map.set(entity.entity_id, {
        uniqueId: entity.unique_id,
        platform: entity.platform,
        ...(entryId ? { entryId } : {}),
        ...(printStatusEntityId ? { printStatusEntityId } : {}),
        ...(printStatusEntityIds && printStatusEntityIds.length > 0 ? { printStatusEntityIds } : {}),
      });
    }
    return map;
  }

  /** Remove entries from HA's entity registry (orphans whose configuration is gone). */
  async removeRegistryEntities(entityIds: string[]): Promise<void> {
    if (entityIds.length === 0) return;
    await this.wsCommand(entityIds.map(entity_id => ({ type: 'config/entity_registry/remove', entity_id })));
  }

  /**
   * Create an automation
   */
  async createAutomation(automation: HAAutomation): Promise<void> {
    await this.fetch('/services/automation/reload', { method: 'POST' });
    // Note: Creating automations via API requires config file modifications
    // We'll use the automation config entry instead
  }

  /**
   * Validate Home Assistant configuration without restarting.
   * Returns { result: 'valid', errors: null } on success,
   * or { result: 'invalid', errors: '...' } on failure.
   */
  async checkConfig(): Promise<{ result: 'valid' | 'invalid'; errors: string | null }> {
    return this.fetch('/config/core/check_config', { method: 'POST' });
  }

  /**
   * Call a webhook
   */
  async callWebhook(webhookId: string, data: Record<string, unknown>): Promise<void> {
    await fetch(`${this.baseUrl}/api/webhook/${pathSegment(webhookId, 'webhook ID')}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    });
  }

  /**
   * Fire an event
   */
  async fireEvent(eventType: string, eventData: Record<string, unknown>): Promise<void> {
    await this.fetch(`/events/${pathSegment(eventType, 'event type')}`, {
      method: 'POST',
      body: JSON.stringify(eventData),
    });
  }

  /**
   * Call a Home Assistant service
   */
  async callService(
    domain: string,
    service: string,
    serviceData: Record<string, unknown> = {}
  ): Promise<void> {
    await this.fetch(`/services/${pathSegment(domain, 'service domain')}/${pathSegment(service, 'service')}`, {
      method: 'POST',
      body: JSON.stringify(serviceData),
    });
  }

  /**
   * Call a Home Assistant service that returns response data (`SupportsResponse.ONLY/OPTIONAL`).
   */
  async callServiceWithResponse<T = unknown>(
    domain: string,
    service: string,
    serviceData: Record<string, unknown> = {}
  ): Promise<T> {
    return this.fetch<T>(
      `/services/${pathSegment(domain, 'service domain')}/${pathSegment(service, 'service')}?return_response`,
      {
        method: 'POST',
        body: JSON.stringify(serviceData),
        signal: AbortSignal.timeout(10_000),
      }
    );
  }

  /**
   * List available `notify.<service>` targets registered in Home Assistant
   * (e.g. mobile_app_pixel, pushover). Excludes internal non-push entries.
   */
  async getNotifyServices(): Promise<string[]> {
    const domains = await this.fetch<Array<{ domain: string; services?: Record<string, unknown> }>>('/services');
    const notifyDomain = domains.find((d) => d.domain === 'notify');
    if (!notifyDomain?.services) return [];
    const excluded = new Set(['persistent_notification', 'send_message']);
    return Object.keys(notifyDomain.services)
      .filter((name) => !excluded.has(name))
      .sort((a, b) => a.localeCompare(b));
  }

  /**
   * Ask Home Assistant's template engine for all sensor entity IDs whose live
   * `device_class` attribute is `humidity` or `temperature`. This never serializes
   * unrelated integrations' state attributes (so a broken third-party integration
   * crashing global `/api/states` cannot break it) and includes YAML/template/MQTT
   * sensors that lack entity-registry metadata.
   */
  async getEnvironmentSensorIdsViaTemplate(): Promise<string[]> {
    const raw = await this.fetch<unknown>('/template', {
      method: 'POST',
      body: JSON.stringify({ template: ENV_SENSOR_TEMPLATE }),
    });
    if (!Array.isArray(raw)) {
      throw new Error('Unexpected response from HA /api/template');
    }
    return raw.filter((id): id is string => typeof id === 'string' && id.startsWith('sensor.'));
  }

  /**
   * List Home Assistant humidity and temperature sensors for linking to Virtual
   * Printers (dry boxes / dryers).
   */
  async getEnvironmentSensors(): Promise<{ humidity: HASensorOption[]; temperature: HASensorOption[] }> {
    let states: HAState[];
    try {
      states = await this.getStates();
    } catch (err) {
      if (!isGlobalStatesFallbackError(err)) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      let candidateIds: string[];
      try {
        candidateIds = await this.getEnvironmentSensorIdsViaTemplate();
      } catch (templateErr) {
        if (isHAAuthError(templateErr) || isNetworkError(templateErr) || templateErr instanceof TypeError) {
          throw templateErr;
        }
        const tplReason = templateErr instanceof Error ? templateErr.message : String(templateErr);
        console.warn(
          `[HA] /api/template fallback failed (${tplReason}); falling back to extended entity registry.`
        );
        const { entities } = await this.getEntityAndDeviceRegistry();
        const sensorIds = entities
          .filter((e) => !e.disabled_by && e.entity_id.startsWith('sensor.'))
          .map((e) => e.entity_id);
        if (sensorIds.length === 0) {
          candidateIds = [];
        } else {
          const extended = await this.getExtendedEntityRegistryEntries(sensorIds);
          candidateIds = sensorIds.filter((id) => {
            const entry = extended[id];
            if (!entry || entry.disabled_by) return false;
            const dc = entry.device_class ?? entry.original_device_class;
            return dc === 'humidity' || dc === 'temperature';
          });
        }
      }
      console.warn(
        `[HA] Global /api/states failed (${reason}); falling back to per-entity state fetch for ${candidateIds.length} environment sensor(s).`
      );
      states = await this.getStatesForEntities(candidateIds);
    }
    const humidity: HASensorOption[] = [];
    const temperature: HASensorOption[] = [];

    for (const s of states) {
      if (!s.entity_id.startsWith('sensor.')) continue;
      const deviceClass = s.attributes.device_class;
      const name = typeof s.attributes.friendly_name === 'string' && s.attributes.friendly_name.trim()
        ? s.attributes.friendly_name.trim()
        : s.entity_id;
      const unit = typeof s.attributes.unit_of_measurement === 'string'
        ? s.attributes.unit_of_measurement
        : undefined;

      if (deviceClass === 'humidity') {
        humidity.push({ entity_id: s.entity_id, name, state: s.state, unit });
      } else if (deviceClass === 'temperature') {
        temperature.push({ entity_id: s.entity_id, name, state: s.state, unit });
      }
    }

    humidity.sort((a, b) => a.name.localeCompare(b.name));
    temperature.sort((a, b) => a.name.localeCompare(b.name));
    return { humidity, temperature };
  }

  // ============================================
  // Config Flow API (for setting up integrations)
  // ============================================

  /**
   * Start a new config flow for an integration
   */
  async startConfigFlow(domain: string): Promise<ConfigFlowResult> {
    return this.fetch('/config/config_entries/flow', {
      method: 'POST',
      body: JSON.stringify({ handler: domain }),
    });
  }

  /**
   * Continue a config flow with user input
   * Note: HA returns 400 with errors object for validation failures
   */
  async continueConfigFlow(flowId: string, userInput: Record<string, unknown>): Promise<ConfigFlowResult> {
    // The ID comes from the browser: checked, it cannot point this POST, and
    // the token sent with it, at any other Home Assistant endpoint.
    const flow = pathSegment(flowId, 'config flow ID');
    await this.ensureValidToken();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    // Add auth header if we have a token
    if (this.accessToken) {
      headers['Authorization'] = `Bearer ${this.accessToken}`;
    }

    const response = await fetch(`${this.baseUrl}/api/config/config_entries/flow/${flow}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(userInput),
    });

    // For config flows, 400 errors typically mean validation failed
    if (response.status === 400) {
      const errorBody = await response.json();
      console.log('Config flow 400 response:', JSON.stringify(errorBody));

      // If the response contains full form data (data_schema, step_id), return it as-is
      // This handles cases where HA returns 400 but with a valid form to display
      if (errorBody.data_schema && errorBody.step_id) {
        return errorBody as ConfigFlowResult;
      }

      // If it just has errors, return a synthetic form result with the current step
      // but mark it specially so frontend knows it's a validation error
      if (errorBody.errors) {
        return {
          flow_id: flowId,
          type: 'form',
          handler: errorBody.handler || 'unknown',
          step_id: 'error',
          errors: errorBody.errors,
        } as ConfigFlowResult;
      }

      throw new Error(`HA API error: ${response.status} - ${JSON.stringify(errorBody)}`);
    }

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`HA API error: ${response.status} - ${error}`);
    }

    const result = await response.json();
    console.log('Config flow response:', JSON.stringify({ type: result.type, step_id: result.step_id, hasErrors: !!result.errors }));
    return result;
  }

  /**
   * Get the current state of a config flow
   */
  async getConfigFlow(flowId: string): Promise<ConfigFlowResult> {
    return this.fetch(`/config/config_entries/flow/${pathSegment(flowId, 'config flow ID')}`);
  }

  /**
   * Delete/abort a config flow
   */
  async deleteConfigFlow(flowId: string): Promise<void> {
    await this.fetch(`/config/config_entries/flow/${pathSegment(flowId, 'config flow ID')}`, {
      method: 'DELETE',
    });
  }

  /**
   * Get all config entries for a domain
   */
  async getConfigEntries(domain?: string): Promise<ConfigEntry[]> {
    const url = domain
      ? `/config/config_entries/entry?domain=${domain}`
      : '/config/config_entries/entry';
    return this.fetch(url);
  }

  /**
   * Delete a config entry
   */
  async deleteConfigEntry(entryId: string): Promise<void> {
    await this.fetch(`/config/config_entries/entry/${pathSegment(entryId, 'config entry ID')}`, {
      method: 'DELETE',
    });
  }

  // ============================================
  // User Management API (for embedded mode admin user)
  // ============================================

  /**
   * Get all users in Home Assistant
   */
  async getUsers(): Promise<HAUser[]> {
    // HA uses WebSocket for user listing, but we can use the REST API
    // by calling the /api/config/auth/list endpoint
    return this.fetch('/config/auth/list');
  }

  /**
   * Create a new user in Home Assistant
   */
  async createUser(name: string, username: string, password: string, isAdmin: boolean = false): Promise<HAUser> {
    return this.fetch('/config/auth/create', {
      method: 'POST',
      body: JSON.stringify({
        name,
        username,
        password,
        group_ids: isAdmin ? ['system-admin'] : ['system-users'],
        local_only: false,
      }),
    });
  }

  /**
   * Delete a user from Home Assistant
   */
  async deleteUser(userId: string): Promise<void> {
    await this.fetch('/config/auth/delete', {
      method: 'POST',
      body: JSON.stringify({ user_id: userId }),
    });
  }

  /**
   * Create or recreate the admin user with a new password
   * Returns the new password
   */
  async resetAdminUser(adminUsername: string = 'admin'): Promise<{ userId: string; password: string }> {
    // First, try to find and delete existing admin user
    try {
      const users = await this.getUsers();
      const existingAdmin = users.find(u => u.username === adminUsername);
      if (existingAdmin) {
        console.log(`Deleting existing admin user: ${existingAdmin.id}`);
        await this.deleteUser(existingAdmin.id);
      }
    } catch (err) {
      console.log('No existing admin user to delete or error listing users:', err);
    }

    // Create new admin user with random password
    const newPassword = generateRandomPassword();
    const newUser = await this.createUser(
      'Admin',
      adminUsername,
      newPassword,
      true // isAdmin
    );

    console.log(`Created new admin user: ${newUser.id}`);
    return { userId: newUser.id, password: newPassword };
  }
}

// Config flow types
export interface ConfigFlowResult {
  flow_id: string;
  type: 'form' | 'create_entry' | 'abort' | 'external' | 'external_done' | 'menu';
  handler: string;
  step_id: string;
  data_schema?: ConfigFlowSchema[];
  errors?: Record<string, string>;
  description_placeholders?: Record<string, string>;
  title?: string;
  result?: ConfigEntry;
  menu_options?: string[];
  reason?: string; // Abort reason when type is 'abort'
}

export interface ConfigFlowSchema {
  name: string;
  type: string;
  required?: boolean;
  default?: unknown;
  description?: { suggested_value?: unknown };
}

export interface ConfigEntry {
  entry_id: string;
  domain: string;
  title: string;
  source: string;
  state: string;
  supports_options: boolean;
  supports_remove_device: boolean;
  supports_unload: boolean;
  disabled_by: string | null;
}

export interface HAUser {
  id: string;
  username: string;
  name: string;
  is_owner: boolean;
  is_active: boolean;
  local_only: boolean;
  system_generated: boolean;
  group_ids: string[];
  credentials: Array<{ type: string }>;
}

// =============================================================================
// Helper functions for translation_key-based discovery
// =============================================================================

const DRYING_TRANSLATION_KEYS = new Set([
  'dry_time',
  'remaining_drying_time',
  'ams_drying_time',
  'drying_time',
  'zone_remaining_drying_time',
  'zone_dry_time',
  'zone_drying_time',
]);

function isDryingTranslationKey(key: string): boolean {
  return DRYING_TRANSLATION_KEYS.has(key) || /^zone_\d+_(?:remaining_drying_time|drying_time|dry_time)$/.test(key);
}

/**
 * Convert an AMS remaining drying time sensor state into minutes, honoring
 * Home Assistant's `unit_of_measurement` (ha-bambulab v3.0+ uses hours `h`).
 * Returns `null` when unavailable/unknown/non-numeric, `0` when inactive, or
 * a positive integer number of minutes when active.
 */
function parseDryingRemainingMinutes(st: HAState | undefined): number | null {
  if (!st || st.state === 'unavailable' || st.state === 'unknown') return null;
  const val = parseFloat(st.state);
  if (!Number.isFinite(val) || val < 0) return null;
  if (val === 0) return 0;

  const unit = typeof st.attributes.unit_of_measurement === 'string'
    ? st.attributes.unit_of_measurement.trim().toLowerCase()
    : '';
  let minutes = val;
  if (unit === 'h' || unit === 'hr' || unit === 'hrs' || unit === 'hour' || unit === 'hours') {
    minutes = val * 60;
  } else if (unit === 's' || unit === 'sec' || unit === 'secs' || unit === 'second' || unit === 'seconds') {
    minutes = val / 60;
  }
  return Math.max(1, Math.round(minutes));
}

/**
 * Get the effective translation_key for an entity.
 * Falls back to parsing the unique_id suffix for very old ha-bambulab versions
 * that don't set translation_key.
 */
function getEffectiveTranslationKey(entity: EntityRegistryEntry): string | null {
  const uid = entity.unique_id || '';
  if (entity.translation_key) {
    // ha-bambulab v2.2.21+ uses translation_key="tray" with translation_placeholders
    // instead of per-tray keys like "tray_1". Try placeholders first, then unique_id fallback.
    if (entity.translation_key === 'tray') {
      if (entity.translation_placeholders?.tray_number) {
        return `tray_${entity.translation_placeholders.tray_number}`;
      }
      // Placeholders not in WS response — extract tray number from unique_id
      const trayMatch = uid.match(/_tray_(\d+)$/);
      if (trayMatch) return `tray_${trayMatch[1]}`;
    }
    return entity.translation_key;
  }

  // Zone sensors have numbered unique_ids (e.g. "..._zone_1_humidity_raw", "..._zone_1_temp",
  // "..._zone_1_remaining_drying_time"). Check before generic suffixes like `_humidity` or `_dry_time`.
  if (/(?:_zone_\d+_humidity(?:_raw)?|_zone_humidity(?:_raw)?)$/i.test(uid)) {
    return 'zone_humidity';
  }
  if (/(?:_zone_\d+_temp(?:erature)?|_zone_temp(?:erature)?)$/i.test(uid)) {
    return 'zone_temperature';
  }
  if (/(?:_zone_\d+_(?:remaining_drying_time|drying_time|dry_time)|_zone_(?:remaining_drying_time|drying_time|dry_time))$/i.test(uid)) {
    return 'zone_remaining_drying_time';
  }

  // Fallback: extract known key from unique_id suffix (old ha-bambulab without translation_key).
  // More specific suffixes precede shorter ones so e.g. `drying_temperature` is never matched as `temperature`.
  const knownKeys = [
    'print_status', 'print_weight', 'print_progress', 'print_length', 'subtask_name', 'gcode_file',
    'tray_1', 'tray_2', 'tray_3', 'tray_4', 'tray_5', 'tray_6', 'tray_7', 'tray_8', 'tray_9',
    'external_spool', 'humidity_index', 'ams_humidity', 'humidity',
    'drying_temperature', 'ams_temp', 'temperature',
    'remaining_drying_time', 'ams_drying_time', 'drying_time', 'dry_time',
    'active_tray', 'stage',
  ];
  for (const key of knownKeys) {
    if (uid.endsWith(`_${key}`)) return key;
  }
  return null;
}

export function amsRemainingWeightGrams(tray: HAState | undefined): number | undefined {
  if (!tray || tray.state === 'unavailable' || tray.state === 'unknown') return undefined;
  const { empty, unknown, remain_enabled, remaining_weight_g, tray_uuid } = tray.attributes;
  if (empty === true || unknown === true || remain_enabled === false) return undefined;
  if (typeof tray_uuid !== 'string' || !isValidTrayUuid(tray_uuid.trim().toLowerCase())) return undefined;
  return typeof remaining_weight_g === 'number' && Number.isFinite(remaining_weight_g) && remaining_weight_g >= 0
    ? Math.round(remaining_weight_g * 10) / 10
    : undefined;
}

/**
 * Pick the best entity from multiple candidates (e.g., versioned entities for same function).
 * Prefers: non-disabled > available state > original (no _N suffix) entity.
 */
function pickBestEntity(
  candidates: EntityRegistryEntry[],
  stateMap: Map<string, HAState>
): EntityRegistryEntry | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];

  return candidates.reduce((best, current) => {
    const bestState = stateMap.get(best.entity_id);
    const currentState = stateMap.get(current.entity_id);
    const isLiveState = (entry: EntityRegistryEntry, st: HAState | undefined) =>
      Boolean(
        st
        && st.state !== 'unavailable'
        && (st.state !== 'unknown' || (entry.platform === 'ha_creality_ws' && isCrealityEmptySlot(st)))
      );
    const bestAvailable = isLiveState(best, bestState);
    const currentAvailable = isLiveState(current, currentState);

    if (currentAvailable && !bestAvailable) return current;
    if (bestAvailable && !currentAvailable) return best;

    // Both same availability — prefer entity without _N suffix (original)
    const bestHasSuffix = /_\d+$/.test(best.entity_id);
    const currentHasSuffix = /_\d+$/.test(current.entity_id);
    if (!currentHasSuffix && bestHasSuffix) return current;
    if (!bestHasSuffix && currentHasSuffix) return best;

    return best;
  });
}

/**
 * The AMS 3H is ha-bambulab's nine-tray AMS variant (the H3C's unit). It is a
 * distinct device type with its own display name and a stable numeric id.
 *
 * The numeric id is deliberately high (33) so it sorts after the regular AMS
 * line (1-4) and never collides with AMS HT numbering: the upstream bus id is
 * 32, and like regular AMS (firmware 0-based, ha-bambulab adds 1) we add 1, so
 * 32 + 1 = 33.
 */
export const AMS_3H_NUMBER = 33;
export const AMS_3H_NAME = 'AMS 3H';
export const AMS_3P_NUMBER = 34;
export const AMS_3P_NAME = 'AMS 3P';
/**
 * On an A2L printer, the AMS Lite sits on firmware bus unit 16 (not 0), so
 * ha-bambulab names its HA device `{Model}_{Serial}_AMS_17` and reports its
 * slicer weights under `"AMS Lite Tray 1"` .. `"AMS Lite Tray 4"` (PR #2543).
 */
export const AMS_LITE_MIXED_NUMBER = 17;
export const AMS_LITE_NAME = 'AMS Lite';

/**
 * Detect the AMS 3H from the device registry. The upstream merged parser keys
 * off both the HA device model and the original device name suffix ha-bambulab
 * assigns. The `name` field is the integration-provided original name (stable,
 * unaffected by user renames, which go into `name_by_user` instead), so an
 * AMS 3H device is named "{Model}_{Serial}_AMS_3H".
 */
function isAms3hDevice(device: DeviceRegistryEntry): boolean {
  const model = device.model || '';
  const name = device.name || '';
  return model === AMS_3H_NAME || /_AMS_3H$/.test(name);
}

/**
 * Detect the AMS 3P (P3C seven-tray rack AMS) from the device registry.
 */
function isAms3pDevice(device: DeviceRegistryEntry): boolean {
  const model = device.model || '';
  const name = device.name || '';
  return model === AMS_3P_NAME || /_AMS_3P$/.test(name);
}

const NON_PRINTER_BAMBU_MODELS = new Set(['makerworld', 'filament inventory']);

// Standalone Bambu Lab laser engravers/cutters (ha-bambulab LASER_ENGRAVERS, #2552).
// They expose print_status/print_progress/subtask_name but have no FDM filament hardware.
const BAMBU_LASER_MODELS = new Set(['r1']);

// Entity keys registered exclusively on standalone laser engravers (_laser_only in
// ha-bambulab definitions.py). Hybrid FDM + laser printers (H2D/H2C/H2S) use
// tool_module / processing_material / check_in_remaining instead and never expose these.
const BAMBU_LASER_ONLY_KEYS = new Set([
  'laser_task_type',
  'laser_stage_progress',
  'laser_stage_remaining_time',
  'laser_exhaust_fan',
  'laser_power_rating',
]);

// Entity keys unique to FDM 3D printers (never present on standalone laser engravers).
const FDM_ONLY_BAMBU_KEYS = new Set([
  'stage',
  'current_stage',
  'print_weight',
  'tray',
  'external_spool',
]);

const PRINTER_LIKE_BAMBU_KEYS = new Set([
  'print_status',
  'stage',
  'current_stage',
  'print_progress',
  'print_weight',
  'tray',
  'external_spool',
]);

function isNonPrinterBambuModel(model: string | null | undefined): boolean {
  const normalized = (model || '').trim().toLowerCase();
  if (!normalized) return false;
  return (
    NON_PRINTER_BAMBU_MODELS.has(normalized) ||
    normalized.startsWith('makerworld') ||
    normalized.startsWith('filament inventory')
  );
}

function isNonPrinterBambuTitle(title: string | undefined): boolean {
  const normalized = (title || '').trim().toLowerCase();
  if (!normalized) return false;
  return (
    NON_PRINTER_BAMBU_MODELS.has(normalized) ||
    normalized.startsWith('makerworld') ||
    normalized.startsWith('filament inventory')
  );
}

function isBambuLaserModel(model: string | null | undefined): boolean {
  const normalized = (model || '').trim().toLowerCase();
  return normalized.length > 0 && BAMBU_LASER_MODELS.has(normalized);
}

function isBambuLaserOnlyEntity(
  ent: Pick<EntityRegistryEntry, 'platform' | 'device_id' | 'translation_key'> & { unique_id?: string | null }
): boolean {
  if (ent.platform !== 'bambu_lab' || !ent.device_id) return false;
  const key = (ent.translation_key || '').trim().toLowerCase();
  if (BAMBU_LASER_ONLY_KEYS.has(key)) return true;
  const uid = ent.unique_id?.trim().toLowerCase();
  if (!uid) return false;
  for (const laserKey of BAMBU_LASER_ONLY_KEYS) {
    if (uid.endsWith(`_${laserKey}`)) return true;
  }
  return false;
}

function isFdmOnlyBambuEntity(
  ent: Pick<EntityRegistryEntry, 'platform' | 'device_id' | 'translation_key'> & { unique_id?: string | null }
): boolean {
  if (ent.platform !== 'bambu_lab' || !ent.device_id) return false;
  const key = (ent.translation_key || '').trim().toLowerCase();
  if (
    FDM_ONLY_BAMBU_KEYS.has(key) ||
    /^tray_[1-9]$/.test(key) ||
    key.startsWith('ams_')
  ) {
    return true;
  }
  const uid = ent.unique_id?.trim().toLowerCase();
  if (!uid) return false;
  return (
    uid.endsWith('_stage') ||
    uid.endsWith('_current_stage') ||
    uid.endsWith('_print_weight') ||
    uid.endsWith('_external_spool') ||
    /_tray(?:_\d+)?$/.test(uid) ||
    /(?:^|_)ams_/.test(uid)
  );
}

/**
 * Identify standalone Bambu Lab laser engraver devices (and any child accessories
 * linked via `via_device_id`, such as an E1 Air Purifier) so discovery and
 * config-entry filtering never treat them as 3D printers.
 */
function collectBambuLaserDeviceIds(
  entities: Array<Pick<EntityRegistryEntry, 'platform' | 'device_id' | 'translation_key'> & { unique_id?: string | null }>,
  devices: Array<Pick<DeviceRegistryEntry, 'id' | 'model'> & { via_device_id?: string | null }>
): Set<string> {
  const deviceById = new Map(devices.map((d) => [d.id, d]));

  const rootDeviceIdOf = (deviceId: string): string => {
    let current = deviceId;
    const visited = new Set<string>();
    while (!visited.has(current)) {
      visited.add(current);
      const parent = deviceById.get(current)?.via_device_id;
      if (!parent || !deviceById.has(parent)) return current;
      current = parent;
    }
    return current;
  };

  const fdmRootIds = new Set<string>();
  const laserEntityRootIds = new Set<string>();
  for (const ent of entities) {
    if (!ent.device_id || ent.platform !== 'bambu_lab') continue;
    const rootId = rootDeviceIdOf(ent.device_id);
    if (isFdmOnlyBambuEntity(ent)) {
      fdmRootIds.add(rootId);
    } else if (isBambuLaserOnlyEntity(ent)) {
      laserEntityRootIds.add(rootId);
    }
  }

  const laserRootIds = new Set<string>();
  for (const dev of devices) {
    if (isBambuLaserModel(dev.model)) {
      laserRootIds.add(rootDeviceIdOf(dev.id));
    }
  }
  for (const rootId of laserEntityRootIds) {
    if (!fdmRootIds.has(rootId)) {
      laserRootIds.add(rootId);
    }
  }

  if (laserRootIds.size === 0) return laserRootIds;

  const laserDeviceIds = new Set<string>(laserRootIds);
  for (const dev of devices) {
    if (laserRootIds.has(rootDeviceIdOf(dev.id))) {
      laserDeviceIds.add(dev.id);
    }
  }
  return laserDeviceIds;
}

function isPrinterLikeBambuEntity(
  ent: Pick<EntityRegistryEntry, 'platform' | 'device_id' | 'translation_key'> & { unique_id?: string | null }
): boolean {
  if (ent.platform !== 'bambu_lab' || !ent.device_id) return false;
  const key = (ent.translation_key || '').trim().toLowerCase();
  if (
    PRINTER_LIKE_BAMBU_KEYS.has(key) ||
    /^tray_[1-9]$/.test(key) ||
    key.startsWith('ams_')
  ) {
    return true;
  }
  const uid = ent.unique_id?.trim().toLowerCase();
  if (!uid) return false;
  return (
    uid.endsWith('_print_status') ||
    uid.endsWith('_stage') ||
    uid.endsWith('_current_stage') ||
    uid.endsWith('_print_progress') ||
    uid.endsWith('_print_weight') ||
    uid.endsWith('_external_spool') ||
    /_tray(?:_\d+)?$/.test(uid) ||
    /(?:^|_)ams_/.test(uid)
  );
}

/**
 * Filter out non-printer `bambu_lab` config entries introduced in ha-bambulab
 * v2.4.1 (standalone MakerWorld profile), v3.0.0 (Filament Inventory), and
 * v3.0.3 (R1 laser engraver).
 *
 * Keeps any entry that owns a non-laser printer-like entity, has any non-helper
 * 3D printer device (so a real printer missing `print_status` is never hidden),
 * has no devices yet with a non-helper title, or belongs to another integration domain.
 */
export function filterNonPrinterBambuEntries<T extends { entry_id: string; domain: string; title?: string }>(
  entries: T[],
  entities: Array<Pick<EntityRegistryEntry, 'platform' | 'device_id' | 'translation_key'> & { unique_id?: string | null }>,
  devices: Array<
    Pick<DeviceRegistryEntry, 'id' | 'model' | 'config_entry_id' | 'primary_config_entry' | 'config_entries'> & {
      via_device_id?: string | null;
    }
  >
): T[] {
  // Build map: config_entry_id -> devices belonging to that entry
  const devicesByEntry = new Map<string, Array<Pick<DeviceRegistryEntry, 'id' | 'model'>>>();
  for (const dev of devices) {
    const ids = new Set<string>();
    const primary = deviceConfigEntryId(dev as DeviceRegistryEntry);
    if (primary) ids.add(primary);
    for (const cid of dev.config_entries ?? []) {
      if (cid) ids.add(cid);
    }
    for (const cid of ids) {
      const list = devicesByEntry.get(cid) ?? [];
      list.push(dev);
      devicesByEntry.set(cid, list);
    }
  }

  const laserDeviceIds = collectBambuLaserDeviceIds(entities, devices);

  // Devices that own a printer-like Bambu entity (excluding laser engravers, which
  // also expose print_status and print_progress)
  const printerDeviceIds = new Set<string>();
  for (const ent of entities) {
    if (isPrinterLikeBambuEntity(ent) && ent.device_id && !laserDeviceIds.has(ent.device_id)) {
      printerDeviceIds.add(ent.device_id);
    }
  }

  return entries.filter((entry) => {
    if (entry.domain !== 'bambu_lab') return true;
    const entryDevices = devicesByEntry.get(entry.entry_id) ?? [];
    if (entryDevices.some((d) => printerDeviceIds.has(d.id))) return true;
    if (
      entryDevices.length > 0 &&
      entryDevices.every((d) => isNonPrinterBambuModel(d.model) || laserDeviceIds.has(d.id))
    ) {
      return false;
    }
    if (isNonPrinterBambuTitle(entry.title)) {
      return false;
    }
    return true;
  });
}

/**
 * Determine AMS number from the device's original name.
 *
 * ha-bambulab constructs device names in the format "{Model}_{Serial}_AMS_{N}"
 * e.g., "H2C_31B8CP620601523_AMS_1", "H2C_31B8CP620601523_AMS_128".
 * This comes from the `name` field in the WS device registry, which is the
 * integration-provided original name (stable, not affected by user renames —
 * user renames go into `name_by_user` instead).
 *
 * The device `identifiers` field contains the AMS hardware serial number,
 * NOT the constructed name, so we can't use that for AMS numbering.
 *
 * Regular AMS: indices 1-4 (firmware 0-based, ha-bambulab adds 1)
 * AMS 3H: handled separately (isAms3hDevice), does not reach this function
 * AMS HT: indices 128-135 (firmware 0x80-0x87, used as-is)
 * AMS Lite: index 1 (single unit)
 */
function parseAmsNumber(device: DeviceRegistryEntry): number {
  const name = device.name || '';
  const match = name.match(/_AMS_(\d+)$/);
  if (match) return parseInt(match[1], 10);
  return 1;
}

/**
 * Extract external spool index from entity unique_id.
 * e.g., "..._ExternalSpool_external_spool" → 1
 *       "..._ExternalSpool2_external_spool" → 2
 */
function getExternalSpoolIndex(uniqueId: string): number {
  const match = uniqueId.match(/_ExternalSpool(\d*)/i);
  if (!match) return 1;
  return match[1] ? parseInt(match[1], 10) : 1;
}

const ENV_SENSOR_TEMPLATE =
  "{{ states.sensor | selectattr('attributes.device_class', 'defined') | selectattr('attributes.device_class', 'in', ['humidity', 'temperature']) | map(attribute='entity_id') | list | tojson }}";

export function isHAAuthError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    /^HA API error: (?:401|403)\b/.test(err.message) ||
    /^Failed to refresh HA access token: (?:400|401|403)\b/.test(err.message) ||
    /^Access token expired\b/.test(err.message) ||
    /^WebSocket authentication failed:/.test(err.message) ||
    /^WebSocket error:.*Unexpected server response: (?:401|403)\b/i.test(err.message)
  );
}

export function isHAOutageError(err: unknown): boolean {
  if (!err || isHAAuthError(err)) return false;
  if (isNetworkError(err) || err instanceof TypeError) return true;
  if (typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (name === 'TimeoutError' || name === 'AbortError') return true;
  }
  if (err instanceof Error) {
    if (/^HA API error: (?:502|503|504)\b/.test(err.message)) return true;
    if (/^Failed to refresh HA access token: (?:502|503|504)\b/.test(err.message)) return true;
    if (/^WebSocket (?:error:|closed before response\b)/.test(err.message)) return true;
  }
  return false;
}

/**
 * Returns true when a global `GET /api/states` failure is likely isolated to
 * Home Assistant serializing all entities (e.g., an unrelated integration
 * crashing `/api/states` with HTTP 500, returning malformed JSON, or timing out
 * on a very large state table), making per-entity `/api/states/<id>` fallback
 * worthwhile. Auth errors (401/403) and network failures (ECONNREFUSED, DNS)
 * return false so real HA outages fail fast.
 */
export function isGlobalStatesFallbackError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof SyntaxError) return true;
  if (typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (name === 'TimeoutError' || name === 'AbortError') return true;
  }
  if (err instanceof Error && /^HA API error: 5\d\d\b/.test(err.message)) {
    return true;
  }
  return false;
}
