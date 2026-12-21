/**
 * Spoolman API client
 */
import { normalizeTagUid } from '@/lib/scan-codes';
import { pathSegment, positiveId } from '@/lib/url-safety';

export interface Vendor {
  id: number;
  name: string;
  registered: string;
}

export interface Filament {
  id: number;
  name: string;
  vendor: Vendor | null;
  material: string;
  color_hex: string | null;
  multi_color_hexes: string | null;
  multi_color_direction: 'coaxial' | 'longitudinal' | null;
  density: number;
  diameter: number;
  weight?: number;
  spool_weight?: number | null;
  settings_extruder_temp?: number | null;
  settings_bed_temp?: number | null;
  extra?: Record<string, string>;
  /** Spoolman 0.27+: the NFC/RFID tags linked directly to this filament. */
  tags?: SpoolTag[];
}

export interface Spool {
  id: number;
  filament: Filament;
  remaining_weight: number;
  used_weight: number;
  initial_weight: number;
  spool_weight?: number;
  registered: string;
  first_used?: string;
  last_used?: string;
  extra: Record<string, string>;
  comment?: string;
  archived: boolean;
  location?: string;
  lot_nr?: string;
  /** Spoolman 0.27+: the NFC/RFID tags that identify this spool, by hardware UID. */
  tags?: SpoolTag[];
}

export interface SpoolTag {
  /** Upper-case hex, no separators. */
  uid: string;
  format?: string | null;
}

export interface SpoolmanTagReader {
  reader_id: string;
  name?: string | null;
  last_seen: string;
  last_uid?: string | null;
}

export interface SpoolmanDecodedTag {
  material_class?: string | null;
  material?: string | null;
  name?: string | null;
  vendor_name?: string | null;
  article_number?: string | null;
  color_hex?: string | null;
  diameter?: number | null;
  density?: number | null;
  weight?: number | null;
  initial_weight?: number | null;
  spool_weight?: number | null;
  used_weight?: number | null;
  extruder_temp?: number | null;
  bed_temp?: number | null;
  instance_uuid?: string | null;
}

export interface SpoolmanTagScan {
  uid: string;
  reader_id: string;
  name?: string | null;
  format?: string | null;
  payload_b64?: string | null;
  matched_spool_id: number | null;
  spool?: Spool | null;
  matched_filament_id: number | null;
  filament?: Filament | null;
  decoded?: SpoolmanDecodedTag | null;
  created?: boolean;
}

/** The error for a response Spoolman refused, carrying its HTTP status. */
async function apiError(response: Response): Promise<Error & { status: number }> {
  return Object.assign(new Error(`Spoolman API error: ${response.status} - ${await response.text()}`), { status: response.status });
}

/** A tag Spoolman has linked to something this cannot move it from: a filament, say. */
export class TagHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TagHeldError';
  }
}

export interface UpdateTrayPayload {
  spool_id: number;
  active_tray_id: string;
}

export interface ExtraField {
  key: string;
  name: string;
  field_type: string;
  unit?: string;
  default_value?: string;
  choices?: string[];
  multi_choice?: boolean;
  order?: number;
}

/**
 * Parse extra field value from JSON string
 * Spoolman stores extra values as JSON-encoded strings
 */
export function parseExtraValue(value: string | undefined): string {
  if (!value) return '';
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === 'string' ? parsed : String(parsed);
  } catch {
    return value;
  }
}

/**
 * Normalize a spool serial / RFID tag for comparison.
 *
 * Values reach us from three places that don't agree on formatting:
 *  - SpoolmanSync's own writes (`setSpoolTag`) — JSON-encoded, e.g. `"\"AB12\""`
 *  - hand-edits in Spoolman's UI or via its API — may be stored bare, e.g. `AB12`
 *  - ha-bambulab's `tray_uuid` attribute — casing is not guaranteed stable
 *
 * We unwrap the JSON encoding, then trim and case-fold, so a tag only fails to
 * match when it genuinely differs. Comparing raw strings here silently broke
 * auto-matching for anyone whose tag was entered by hand.
 *
 * Deliberately NOT parseExtraValue: that coerces any JSON value to a string, so
 * an all-numeric serial stored bare would be read as a number and come back
 * mangled ("1234...012" → "1.234...e+31", "1e5" → "100000"). A serial is always
 * an opaque identifier, so we only unwrap when the JSON value is a string and
 * otherwise keep the raw text exactly as written.
 */
export function normalizeTag(value: string | undefined | null): string {
  if (!value) return '';
  let unwrapped = value;
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed === 'string') unwrapped = parsed;
  } catch {
    // Not JSON — a bare, hand-entered value. Use it as-is.
  }
  return unwrapped.trim().toLowerCase();
}

/**
 * Build a searchable string from a spool object
 * Includes all fields for full-text search
 */
export function buildSpoolSearchValue(spool: Spool): string {
  const parts = [
    spool.id.toString(),
    spool.filament.vendor?.name,
    spool.filament.material,
    spool.filament.name,
    spool.filament.color_hex,
    spool.comment,
    spool.location,
    spool.lot_nr,
    spool.registered,
    spool.first_used,
    spool.last_used,
  ];

  // Add all extra field values
  if (spool.extra) {
    for (const value of Object.values(spool.extra)) {
      parts.push(parseExtraValue(value));
    }
  }

  return parts.filter(Boolean).join(' ');
}

/**
 * Built-in spool fields that can be used as filters
 */
export const BUILT_IN_FILTER_FIELDS = [
  { key: 'material', name: 'Material', builtIn: true },
  { key: 'vendor', name: 'Vendor', builtIn: true },
  { key: 'location', name: 'Location', builtIn: true },
  { key: 'lot_nr', name: 'Lot Number', builtIn: true },
] as const;

/**
 * Default filters enabled for new users
 */
export const DEFAULT_ENABLED_FILTERS = ['material', 'vendor'];

/**
 * Resolver function that converts entity_ids to stable unique_ids.
 * Provided by callers that have access to the HA entity registry.
 */
export type EntityIdResolver = (entityId: string) => Promise<string>;

/**
 * Resolver that maps a tray key (unique_id, entity_id, or virtual slot key) to a
 * human-readable Spoolman `location` label. Returns '' when the tray can't be
 * resolved (in which case the location field is left untouched). Provided by
 * callers only when location sync is enabled — see makeLocationSync().
 */
export type LocationResolver = (trayKey: string) => Promise<string>;

/**
 * Tells whether a `location` currently on a spool is one SpoolmanSync wrote for
 * that tray — the label it would write now, or one it wrote under an older
 * scheme (an external slot that has since been numbered). Used only to decide
 * whether an unassign may clear the field, so a hand-set location still survives.
 * Without one, the clear falls back to matching today's label exactly.
 */
export type LocationMatcher = (trayKey: string, location: string) => Promise<boolean>;

/**
 * Spoolman's `location` field is `str | None` with max_length 64. Lives here
 * (with the API client) rather than in spool-location.ts so this module can
 * enforce it without importing the DB-backed settings layer, which would create
 * a circular import.
 */
export const SPOOLMAN_LOCATION_MAX = 64;

export type VersionCheckResult = 'supported' | 'unsupported' | 'unreachable';

type ParsedVersion = { major: number; minor: number; patch: number };
type VersionProbe = { reachable: true; version: ParsedVersion | null } | { reachable: false };

export class SpoolmanClient {
  private baseUrl: string;
  private entityIdResolver: EntityIdResolver | null = null;
  private locationResolver: LocationResolver | null = null;
  private locationMatcher: LocationMatcher | null = null;
  private unassignedLocation = '';
  private versionPromise: Promise<VersionProbe> | null = null;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  /**
   * Set a resolver that converts entity_ids to unique_ids.
   * When set, all read-modify-write operations on the extra field will
   * defensively convert any entity_id in active_tray to a stable unique_id.
   * This prevents race conditions where concurrent Spoolman API calls
   * (e.g., PUT /spool/{id}/use) revert the extra field to stale data
   * containing entity_ids instead of unique_ids.
   */
  setEntityIdResolver(resolver: EntityIdResolver): void {
    this.entityIdResolver = resolver;
  }

  /**
   * Set a resolver that maps a tray key to a Spoolman `location` label. When set,
   * assignSpoolToTray writes the resolved label into the native `location` field,
   * and unassignSpoolFromTray clears it — but only if it still matches the label
   * we set (so a manually-set location is never destroyed). When not set (sync
   * disabled), the `location` field is left completely untouched.
   */
  setLocationResolver(resolver: LocationResolver): void {
    this.locationResolver = resolver;
  }

  /**
   * Set the matcher used by the guarded clear on unassign. Optional: without it
   * the clear only recognizes today's label, which leaves a location written
   * under an older scheme behind on the spool forever.
   */
  setLocationMatcher(matcher: LocationMatcher): void {
    this.locationMatcher = matcher;
  }

  /**
   * Optional "holding pen": where a spool's `location` goes when it is
   * unassigned, instead of being unset.
   *
   * Applies only inside the same guard as the clear — the location is replaced
   * only when it still equals the label SpoolmanSync wrote for the tray being
   * left, so a location set by hand is never overwritten. Has no effect unless
   * a location resolver is also set (i.e. location sync is enabled), and an
   * empty value keeps the original clear-on-unassign behavior.
   */
  setUnassignedLocation(location: string): void {
    this.unassignedLocation = (location || '').trim();
  }

  /**
   * Sanitize an extra object before writing to Spoolman.
   * Converts any entity_id in active_tray to a unique_id.
   */
  private async sanitizeExtra(extra: Record<string, string | null>): Promise<Record<string, string | null>> {
    if (!this.entityIdResolver) return extra;

    const activeTrayRaw = extra['active_tray'];
    if (!activeTrayRaw) return extra;

    try {
      const parsed = JSON.parse(activeTrayRaw);
      if (typeof parsed === 'string' && parsed.startsWith('sensor.')) {
        const uniqueId = await this.entityIdResolver(parsed);
        if (uniqueId !== parsed) {
          extra['active_tray'] = JSON.stringify(uniqueId);
        }
      }
    } catch {
      // Not valid JSON, leave as-is
    }

    return extra;
  }

  /**
   * The `extra` to PATCH so that only the keys in `changes` change.
   *
   * Spoolman merges a PATCH's extra fields by key from 0.22.0, so only the
   * changes are sent and a field another client changed meanwhile is left
   * alone. From 0.26.0, null removes a key cleanly instead of storing "".
   * Before 0.22.0 a PATCH replaced the whole object, so the spool's other
   * fields (its serial, the user's own fields) have to go back with it.
   * They also go back when the version can't be read, which is safe on any
   * version.
   */
  private async extraPatch(spool: Spool | number, changes: Record<string, string | null>): Promise<Record<string, string | null>> {
    const version = await this.getParsedVersion();
    const merges = SpoolmanClient.versionAtLeast(version, 22);
    const supportsNullClear = SpoolmanClient.versionAtLeast(version, 26);
    const normalized: Record<string, string | null> = {};
    for (const [key, value] of Object.entries(changes)) {
      normalized[key] = value === null && !supportsNullClear ? JSON.stringify('') : value;
    }
    if (merges) return this.sanitizeExtra(normalized);
    const current = typeof spool === 'number' ? await this.getSpool(spool) : spool;
    return this.sanitizeExtra({ ...current.extra, ...normalized });
  }

  private request(endpoint: string, options: RequestInit = {}): Promise<Response> {
    return fetch(`${this.baseUrl}/api/v1${endpoint}`, {
      // No request may hang for ever: the usage tracker waits on these.
      signal: AbortSignal.timeout(30_000),
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...options.headers,
      },
    });
  }

  private async fetch<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const response = await this.request(endpoint, options);
    if (!response.ok) throw await apiError(response);
    return response.json();
  }

  /**
   * Check if connection is valid, surfacing Spoolman 0.26+ host-guard refusals clearly.
   */
  async checkConnectionDetailed(): Promise<{ ok: boolean; error?: string }> {
    try {
      const response = await fetch(`${this.baseUrl}/api/v1/health`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) return { ok: true };
      const body = await response.text().catch(() => '');
      if (response.status === 400 && /SPOOLMAN_ALLOWED_HOSTS|unknown host|does not answer to/i.test(body)) {
        return {
          ok: false,
          error: 'Spoolman refused this hostname. Add it to SPOOLMAN_ALLOWED_HOSTS in Spoolman and try again.',
        };
      }
      return { ok: false, error: `Cannot connect to Spoolman (HTTP ${response.status})` };
    } catch {
      return { ok: false, error: 'Cannot connect to Spoolman' };
    }
  }

  /**
   * Check if connection is valid
   */
  async checkConnection(): Promise<boolean> {
    const result = await this.checkConnectionDetailed();
    return result.ok;
  }

  /**
   * Get all spools
   */
  async getSpools(includeArchived = false): Promise<Spool[]> {
    const params = includeArchived ? '?allow_archived=true' : '';
    return this.fetch(`/spool${params}`);
  }

  async createSpool(data: { filament_id: number; initial_weight: number; remaining_weight?: number; extra: Record<string, string> }): Promise<Spool> {
    return this.fetch('/spool', { method: 'POST', body: JSON.stringify(data) });
  }

  /**
   * Get a spool by ID
   */
  async getSpool(id: number): Promise<Spool> {
    return this.fetch(`/spool/${positiveId(id, 'spool ID')}`);
  }

  /**
   * Read Spoolman's user-managed location list.
   *
   * Spoolman keeps this in the `locations` *setting* (a JSON-encoded array of
   * strings), NOT on the spools — see its Locations page, which reads the same
   * setting. A location created there exists before any spool is moved into it,
   * and deleting one removes it from the setting while leaving the string on
   * whatever spools still sit in it.
   *
   * Returns [] on any failure. Older Spoolman versions have no such setting,
   * and the caller falls back to locations derived from spools.
   */
  async getConfiguredLocations(): Promise<string[]> {
    try {
      const setting = await this.fetch<{ value?: unknown }>('/setting/locations');
      if (typeof setting?.value !== 'string') return [];
      const parsed = JSON.parse(setting.value);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((v): v is string => typeof v === 'string')
        .map(v => v.trim())
        .filter(v => v.length > 0);
    } catch {
      // Not fatal: pre-locations Spoolman (404) or a transient failure.
      return [];
    }
  }

  /**
   * Update a spool (generic PATCH)
   */
  async updateSpool(id: number, data: Record<string, unknown>): Promise<Spool> {
    return this.fetch(`/spool/${positiveId(id, 'spool ID')}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  /**
   * Get spools currently assigned to a tray
   */
  async getSpoolsByTray(trayId: string): Promise<Spool[]> {
    const spools = await this.getSpools();
    const jsonTrayId = JSON.stringify(trayId);
    return spools.filter(s => s.extra?.['active_tray'] === jsonTrayId);
  }

  /**
   * Assign a spool to a tray
   */
  async assignSpoolToTray(spoolId: number, trayId: string): Promise<Spool> {
    // Resolve entity_id -> stable unique_id upfront so existing-spool cleanup,
    // extraPatch, and locationResolver all agree on the canonical tray key.
    let resolvedTrayId = trayId;
    if (this.entityIdResolver && trayId.startsWith('sensor.')) {
      const resolved = await this.entityIdResolver(trayId);
      if (resolved) resolvedTrayId = resolved;
    }

    // First, unassign any spool currently in this tray (matching either the
    // canonical unique_id or the original pre-migration entity_id when different).
    const matchValues = new Set([JSON.stringify(resolvedTrayId)]);
    if (resolvedTrayId !== trayId) {
      matchValues.add(JSON.stringify(trayId));
    }
    const spools = await this.getSpools();
    const currentSpools = spools.filter(
      (s) => s.extra?.['active_tray'] !== undefined && matchValues.has(s.extra['active_tray']),
    );
    for (const spool of currentSpools) {
      if (spool.id !== spoolId) {
        await this.unassignSpoolFromTray(spool.id);
      }
    }

    // Build the PATCH body. `location` is a native top-level field (NOT in extra).
    const body: Record<string, unknown> = {
      extra: await this.extraPatch(spoolId, { active_tray: JSON.stringify(resolvedTrayId) }),
    };

    // If location sync is enabled, set the native location to reflect this tray.
    // An unresolved tray ('') leaves location untouched.
    if (this.locationResolver) {
      const label = await this.locationResolver(resolvedTrayId);
      if (label) body.location = label;
    }

    // Assign the new spool
    return this.fetch(`/spool/${positiveId(spoolId, 'spool ID')}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  /**
   * Unassign a spool from its current tray
   */
  async unassignSpoolFromTray(spoolId: number): Promise<Spool> {
    const { spool } = await this.performUnassignSpoolFromTray(spoolId);
    return spool;
  }

  /**
   * Conditionally unassign a spool only if it is still assigned to one of
   * `expectedTrays` and `shouldContinue()` remains true (including after any
   * lazy location-sync discovery work). Prevents a debounced empty-tray clear
   * from wiping a concurrent move to another tray or a manual re-assignment.
   */
  async unassignSpoolFromTrayIfOnTray(
    spoolId: number,
    expectedTrays: string[],
    shouldContinue?: () => boolean,
  ): Promise<{ unassigned: boolean; spool: Spool }> {
    return this.performUnassignSpoolFromTray(spoolId, expectedTrays, shouldContinue);
  }

  private async performUnassignSpoolFromTray(
    spoolId: number,
    expectedTrays?: string[],
    shouldContinue?: () => boolean,
  ): Promise<{ unassigned: boolean; spool: Spool }> {
    const parseTray = (raw: string | undefined): string => {
      if (!raw) return '';
      try {
        const parsed = JSON.parse(raw);
        return typeof parsed === 'string' ? parsed : '';
      } catch {
        return '';
      }
    };

    // Read the current tray and location for the guarded location clear.
    const spool = await this.getSpool(spoolId);
    if (shouldContinue && !shouldContinue()) {
      return { unassigned: false, spool };
    }

    // Capture the tray we're leaving (before clearing it) so we can decide
    // whether to also clear the native location field.
    const oldTray = parseTray(spool.extra?.['active_tray']);
    if (expectedTrays && (!oldTray || !expectedTrays.includes(oldTray))) {
      return { unassigned: false, spool };
    }

    // Clear the assignment: null deletes the extra field row on Spoolman 0.26+,
    // while extraPatch falls back to JSON-encoded "" on older versions.
    const body: Record<string, unknown> = {
      extra: await this.extraPatch(spool, { active_tray: null }),
    };

    // GUARDED location clear: only touch `location` if it still equals the label
    // we would have set for the tray being left. This means a location the user
    // set (or changed) by hand is never destroyed by an unassign.
    let didLocationLookup = false;
    if (this.locationResolver && spool.location && oldTray) {
      didLocationLookup = true;
      const wasOurs = this.locationMatcher
        ? await this.locationMatcher(oldTray, spool.location)
        : (await this.locationResolver(oldTray)) === spool.location;
      if (wasOurs) {
        // With a holding pen configured, park the spool there so it stays
        // visible in Spoolman's location views instead of vanishing from them.
        // Otherwise null, which truly unsets Spoolman's `str | None` field.
        body.location = this.unassignedLocation
          ? this.unassignedLocation.slice(0, SPOOLMAN_LOCATION_MAX)
          : null;
      }
    }

    if (shouldContinue && !shouldContinue()) {
      return { unassigned: false, spool };
    }

    // Location matching can lazily trigger HA printer discovery (0.5-2s). When
    // guarded by expectedTrays, re-verify the spool hasn't moved before PATCHing.
    if (expectedTrays && didLocationLookup) {
      const latest = await this.getSpool(spoolId);
      if (shouldContinue && !shouldContinue()) {
        return { unassigned: false, spool: latest };
      }
      const latestTray = parseTray(latest.extra?.['active_tray']);
      if (!latestTray || !expectedTrays.includes(latestTray)) {
        return { unassigned: false, spool: latest };
      }
    }

    // Send the updated extra object with empty active_tray
    const updated = await this.fetch<Spool>(`/spool/${positiveId(spoolId, 'spool ID')}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    return { unassigned: true, spool: updated };
  }

  /**
   * Store a Bambu spool serial number (tray_uuid) on a spool
   * The tray_uuid is the unique identifier for the physical spool, stored on both RFID tags.
   * Also clears this serial number from any other spools (since each spool has a unique SN)
   */
  async setSpoolTag(spoolId: number, trayUuid: string): Promise<Spool> {
    // First, clear this serial number from any other spools that have it
    await this.clearDuplicateTags(trayUuid, spoolId);

    return this.fetch<Spool>(`/spool/${positiveId(spoolId, 'spool ID')}`, {
      method: 'PATCH',
      body: JSON.stringify({
        extra: await this.extraPatch(spoolId, { tag: JSON.stringify(trayUuid) }),
      }),
    });
  }

  /**
   * Store a Bambu spool serial on a spool unless another spool already holds
   * it, this spool already holds a different serial, or the spool is archived
   * or missing. In any conflict case nothing is written and false is returned (#104, #111).
   */
  async addSpoolTag(spoolId: number, trayUuid: string): Promise<boolean> {
    const target = normalizeTag(trayUuid);
    if (!target) return false;
    const id = positiveId(spoolId, 'spool ID');
    const spools = await this.getSpools();
    const holder = spools.find(s => normalizeTag(s.extra?.['tag']) === target);
    if (holder) return holder.id === id;
    const current = spools.find(s => s.id === id);
    if (!current || normalizeTag(current.extra?.['tag']) !== '') return false;

    await this.fetch<Spool>(`/spool/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        extra: await this.extraPatch(current, { tag: JSON.stringify(trayUuid) }),
      }),
    });
    return true;
  }

  /**
   * Clear a spool serial number from all spools except the specified one
   * Used to ensure spool SNs are unique across spools
   */
  async clearDuplicateTags(trayUuid: string, exceptSpoolId: number): Promise<void> {
    const spools = await this.getSpools();
    const target = normalizeTag(trayUuid);
    if (!target) return;

    for (const spool of spools) {
      if (spool.id === exceptSpoolId) continue;
      if (normalizeTag(spool.extra?.['tag']) !== target) continue;

      // Clear the tag from this spool
      await this.fetch<Spool>(`/spool/${spool.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          extra: await this.extraPatch(spool, { tag: null }),
        }),
      });
    }
  }

  /**
   * Find a spool by its serial number (tray_uuid).
   * Comparison is normalized — see normalizeTag().
   */
  async findSpoolByTag(trayUuid: string): Promise<Spool | null> {
    const spools = await this.getSpools();
    const target = normalizeTag(trayUuid);
    if (!target) return null;

    return spools.find(s => normalizeTag(s.extra?.['tag']) === target) ?? null;
  }

  /**
   * Whether Spoolman links NFC/RFID tags to spools by their hardware UID,
   * which it does from 0.27 (#89).
   */
  async supportsTagUids(): Promise<boolean> {
    return this.isAtLeast(27);
  }

  /**
   * Whether Spoolman supports OpenPrintTag decoding and automatic spool
   * creation via POST /api/v1/tag/scan, added in 0.27.1.
   */
  async supportsOpenPrintTag(): Promise<boolean> {
    return this.isAtLeast(27, 1);
  }

  /**
   * Check whether Spoolman is at least version 0.<minor>.<patch> (1.0+ counts),
   * distinguishing an unreachable `/info` request from an older Spoolman version.
   */
  async checkVersionAtLeast(minor: number, patch = 0): Promise<VersionCheckResult> {
    const probe = await this.probeVersion();
    if (!probe.reachable) return 'unreachable';
    return SpoolmanClient.versionAtLeast(probe.version, minor, patch) ? 'supported' : 'unsupported';
  }

  private static versionAtLeast(
    parsed: ParsedVersion | null,
    minor: number,
    patch = 0
  ): boolean {
    if (!parsed) return false;
    if (parsed.major > 0) return true;
    if (parsed.major < 0) return false;
    if (parsed.minor !== minor) return parsed.minor > minor;
    return parsed.patch >= patch;
  }

  /**
   * Fetch and parse Spoolman's `/info` version (`major.minor.patch`, stripping
   * any leading `v`). Transient `/info` failures are not cached permanently so
   * later calls on the same client instance can retry.
   */
  private probeVersion(): Promise<VersionProbe> {
    if (!this.versionPromise) {
      const pending: Promise<VersionProbe> = this.fetch<{ version?: string }>('/info')
        .then(({ version }): VersionProbe => {
          const cleaned = (version ?? '').trim().replace(/^v/i, '');
          const match = cleaned.match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
          if (!match) return { reachable: true, version: null };
          return {
            reachable: true,
            version: {
              major: Number(match[1]),
              minor: Number(match[2]),
              patch: match[3] !== undefined ? Number(match[3]) : 0,
            },
          };
        })
        .catch((): VersionProbe => {
          if (this.versionPromise === pending) {
            this.versionPromise = null;
          }
          return { reachable: false };
        });
      this.versionPromise = pending;
    }
    return this.versionPromise;
  }

  private async getParsedVersion(): Promise<ParsedVersion | null> {
    const probe = await this.probeVersion();
    return probe.reachable ? probe.version : null;
  }

  /** Whether Spoolman is at least version 0.<minor>.<patch>; 1.0 and later count too. */
  private async isAtLeast(minor: number, patch = 0): Promise<boolean> {
    return SpoolmanClient.versionAtLeast(await this.getParsedVersion(), minor, patch);
  }

  /**
   * The spool a tag (by its hardware UID) is linked to in Spoolman, unless it
   * is archived. Spoolman before 0.27 ignores the `tag` filter and lists every
   * spool, so only a spool that carries the tag counts.
   */
  async findSpoolByTagUid(uid: string): Promise<Spool | null> {
    const target = normalizeTagUid(uid);
    if (!target) return null;
    const spools: Spool[] = await this.fetch(`/spool?tag=${target}`);
    return spools.find(s => s.tags?.some(t => normalizeTagUid(t.uid) === target)) ?? null;
  }

  /**
   * The filament a tag (by its hardware UID) is linked to in Spoolman (0.27+).
   * Spoolman before 0.27 ignores the `tag` filter and lists every filament, so
   * only a filament that actually carries the tag counts.
   */
  async findFilamentByTagUid(uid: string): Promise<Filament | null> {
    const target = normalizeTagUid(uid);
    if (!target) return null;
    const filaments: Filament[] = await this.fetch(`/filament?tag=${target}`);
    return filaments.find(f => f.tags?.some(t => normalizeTagUid(t.uid) === target)) ?? null;
  }

  /**
   * List hardware tag readers that recently posted to Spoolman's scan relay (0.27+).
   * Returns [] on older Spoolman versions or if no readers have scanned since restart.
   */
  async listTagReaders(): Promise<SpoolmanTagReader[]> {
    const response = await this.request('/tag/reader');
    if (response.status === 404) return [];
    if (!response.ok) throw await apiError(response);
    const data = await response.json();
    return Array.isArray(data) ? data : [];
  }

  /**
   * Report or decode a tag scan via Spoolman's /api/v1/tag/scan endpoint (0.27+,
   * OpenPrintTag decoding and optional spool creation from 0.27.1).
   */
  async scanTag(params: {
    uid: string;
    reader_id?: string;
    name?: string;
    format?: string;
    payload_b64?: string;
    create?: boolean;
  }): Promise<SpoolmanTagScan> {
    const target = normalizeTagUid(params.uid);
    if (!target) throw new Error(`"${params.uid}" is not a tag UID`);
    return this.fetch<SpoolmanTagScan>('/tag/scan', {
      method: 'POST',
      body: JSON.stringify({
        uid: target,
        ...(params.reader_id ? { reader_id: params.reader_id } : {}),
        ...(params.name ? { name: params.name } : {}),
        ...(params.format ? { format: params.format } : {}),
        ...(params.payload_b64 ? { payload_b64: params.payload_b64 } : {}),
        ...(params.create !== undefined ? { create: params.create } : {}),
      }),
    });
  }

  /**
   * Link a tag to a spool in Spoolman (0.27+), so its UID identifies the
   * spool there too. A tag another spool holds is moved, unless `move` is
   * false: it now carries this spool's link, or the user picked this spool for
   * it. Throws TagHeldError for a tag it leaves where it is, and for one that
   * identifies something else, such as a filament.
   */
  async linkTagUid(spoolId: number, uid: string, { move = true } = {}): Promise<{ movedFrom: number | null }> {
    const target = normalizeTagUid(uid);
    if (!target) throw new Error(`"${uid}" is not a tag UID`);
    const link = () => this.request(`/spool/${positiveId(spoolId, 'spool ID')}/tag`, { method: 'POST', body: JSON.stringify({ uid: target }) });
    let movedFrom: number | null = null;
    let response = await link();
    if (response.status === 409) {
      const holder = await response.json().catch(() => ({})) as { message?: string; spool_id?: number | null };
      if (!move || typeof holder.spool_id !== 'number' || holder.spool_id === spoolId) {
        throw new TagHeldError(holder.message || 'Spoolman has this tag linked to something else.');
      }
      await this.unlinkTagUid(holder.spool_id, target);
      movedFrom = holder.spool_id;
      response = await link();
    }
    if (!response.ok) throw await apiError(response);
    return { movedFrom };
  }

  /** Unlink a tag from a spool in Spoolman (0.27+). */
  async unlinkTagUid(spoolId: number, uid: string): Promise<void> {
    const id = positiveId(spoolId, 'spool ID');
    const target = normalizeTagUid(uid);
    if (!target) throw new Error(`"${uid}" is not a tag UID`);
    const response = await this.request(`/spool/${id}/tag/${target}`, { method: 'DELETE' });
    if (!response.ok) throw await apiError(response);
  }

  /**
   * Count spools that carry a non-empty serial/RFID tag. Used purely for
   * diagnostics: it distinguishes "nothing is tagged yet" (expected before a
   * spool's first tracked print) from "tags exist but none matched" (a real
   * mismatch worth investigating).
   */
  countTaggedSpools(spools: Spool[]): number {
    return spools.filter(s => normalizeTag(s.extra?.['tag']) !== '').length;
  }

  /**
   * Update spool weight (use filament). A negative weight gives filament back.
   */
  async useWeight(spoolId: number, weight: number): Promise<Spool> {
    return this.fetch(`/spool/${positiveId(spoolId, 'spool ID')}/use`, {
      method: 'PUT',
      body: JSON.stringify({ use_weight: weight }),
    });
  }

  /**
   * Update spool weight from a gross scale reading (filament + empty spool weight).
   * Spoolman subtracts the spool/filament/vendor tare weight automatically.
   */
  async measureSpool(spoolId: number, grossWeight: number): Promise<Spool> {
    return this.fetch(`/spool/${positiveId(spoolId, 'spool ID')}/measure`, {
      method: 'PUT',
      body: JSON.stringify({ weight: grossWeight }),
    });
  }

  /**
   * Get all vendors
   */
  async getVendors(): Promise<Vendor[]> {
    return this.fetch('/vendor');
  }

  /**
   * Get all filaments
   */
  async getFilaments(): Promise<Filament[]> {
    return this.fetch('/filament');
  }

  async createFilament(data: { name: string; material?: string; color_hex?: string; density: number; diameter: number; weight: number }): Promise<Filament> {
    return this.fetch('/filament', { method: 'POST', body: JSON.stringify(data) });
  }

  /**
   * Get a single filament by ID
   */
  async getFilament(id: number): Promise<Filament> {
    return this.fetch(`/filament/${positiveId(id, 'filament ID')}`);
  }

  /**
   * Get all extra fields for filaments
   */
  async getFilamentExtraFields(): Promise<ExtraField[]> {
    return this.fetch('/field/filament');
  }

  /**
   * Create or update an extra field for filaments
   */
  async createFilamentExtraField(key: string, name: string, fieldType: string = 'text'): Promise<ExtraField[]> {
    return this.fetch(`/field/filament/${pathSegment(key, 'extra field key')}`, {
      method: 'POST',
      body: JSON.stringify({
        name,
        field_type: fieldType,
      }),
    });
  }

  /**
   * Ensure the optional `bambu_profile_id` extra field exists on Spoolman filaments.
   * Called lazily only when a user saves a Bambu filament profile from the picker.
   */
  async ensureBambuProfileFieldExist(): Promise<void> {
    const existingFields = await this.getFilamentExtraFields();
    if (!existingFields.some((f) => f.key === 'bambu_profile_id')) {
      await this.createFilamentExtraField('bambu_profile_id', 'Bambu Profile ID', 'text');
    }
  }

  /**
   * Save (or clear when empty) `extra.bambu_profile_id` on a Spoolman filament.
   * Spoolman only began per-key merging on filament PATCH extra fields in 0.26.0
   * (spools merged from 0.22.0), so earlier versions must send the full extra map
   * to avoid wiping unrelated custom filament fields.
   */
  async setFilamentBambuProfile(filamentId: number, profileId: string): Promise<Filament> {
    const id = positiveId(filamentId, 'filament ID');
    const cleaned = profileId.trim();
    if (cleaned) {
      await this.ensureBambuProfileFieldExist();
    } else {
      const existingFields = await this.getFilamentExtraFields();
      if (!existingFields.some((f) => f.key === 'bambu_profile_id')) {
        return this.getFilament(id);
      }
    }
    const version = await this.getParsedVersion();
    const mergesFilamentExtra = SpoolmanClient.versionAtLeast(version, 26);
    let extra: Record<string, string | null>;
    if (mergesFilamentExtra) {
      extra = { bambu_profile_id: cleaned ? JSON.stringify(cleaned) : null };
    } else {
      const current = { ...(await this.getFilament(id)).extra };
      if (cleaned) {
        current.bambu_profile_id = JSON.stringify(cleaned);
      } else if (version !== null) {
        delete current.bambu_profile_id;
      } else {
        // Version is unknown: merge "" into the full map so clearing works safely
        // on both <0.26 (full-map replace) and >=0.26 (per-key merge).
        current.bambu_profile_id = JSON.stringify('');
      }
      extra = current;
    }
    return this.fetch<Filament>(`/filament/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ extra }),
    });
  }

  /**
   * Get all extra fields for spools
   */
  async getSpoolExtraFields(): Promise<ExtraField[]> {
    return this.fetch('/field/spool');
  }

  /**
   * Create or update an extra field for spools
   */
  async createSpoolExtraField(key: string, name: string, fieldType: string = 'text'): Promise<ExtraField[]> {
    return this.fetch(`/field/spool/${pathSegment(key, 'extra field key')}`, {
      method: 'POST',
      body: JSON.stringify({
        name,
        field_type: fieldType,
      }),
    });
  }

  /**
   * Ensure the optional `last_dried` extra field exists on Spoolman spools.
   * Called lazily only when a user or dryer actually stamps a drying date.
   */
  async ensureLastDriedFieldExist(): Promise<void> {
    const existingFields = await this.getSpoolExtraFields();
    if (!existingFields.some((f) => f.key === 'last_dried')) {
      await this.createSpoolExtraField('last_dried', 'Last Dried', 'datetime');
    }
  }

  /**
   * Record when a spool was last dried in Spoolman's `extra.last_dried` field.
   */
  async markSpoolDried(spoolId: number, driedAt: string = new Date().toISOString()): Promise<Spool> {
    const id = positiveId(spoolId, 'spool ID');
    await this.ensureLastDriedFieldExist();
    return this.fetch<Spool>(`/spool/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        extra: await this.extraPatch(id, { last_dried: JSON.stringify(driedAt) }),
      }),
    });
  }

  /**
   * Ensure all required extra fields exist in Spoolman
   * This is required for SpoolmanSync to track tray assignments and barcode scanning
   */
  async ensureRequiredFieldsExist(): Promise<void> {
    const requiredFields = [
      { key: 'active_tray', name: 'active_tray', description: 'tray assignments' },
      { key: 'barcode', name: 'barcode', description: 'barcode/QR code scanning' },
      { key: 'tag', name: 'tag', description: 'Bambu spool serial number (tray_uuid) for auto-matching' },
    ];

    try {
      const existingFields = await this.getSpoolExtraFields();
      const existingKeys = new Set(existingFields.map(f => f.key));

      for (const field of requiredFields) {
        if (!existingKeys.has(field.key)) {
          await this.createSpoolExtraField(field.key, field.name, 'text');
        }
      }
    } catch (error) {
      console.error('[SpoolmanSync] Failed to ensure required fields exist:', error);
      throw new Error('Failed to configure Spoolman extra fields. Please ensure Spoolman is accessible and try again.');
    }
  }
}
