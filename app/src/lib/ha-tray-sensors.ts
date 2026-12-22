/**
 * Opt-in publishing of per-tray Spoolman spool sensors to Home Assistant (#117).
 *
 * Pushes one runtime sensor entity per real printer tray/external spool using
 * Home Assistant's REST API (`POST /api/states/sensor.spoolmansync_*`):
 *   - State: remaining filament weight in grams (e.g. `"842.3"`), or `"unknown"`
 *     when no spool is assigned to the tray.
 *   - Attributes: `unit_of_measurement: "g"`, `device_class: "weight"`,
 *     `state_class: "measurement"`, plus filament/spool metadata (material,
 *     vendor, filament name, color hex, remaining %, initial/used weight,
 *     location, last dried timestamp, tray entity/unique ID).
 *
 * Designed to work out of the box with Home Assistant dashboards and with
 * `ha-bambulab`'s AMS Card (`Custom Remaining Sensor (Tray 1..9)`), which reads
 * numeric grams from `state` + `unit_of_measurement: "g"` and falls back cleanly
 * when `state` is `"unknown"`.
 *
 * Runtime REST entities do not survive a Home Assistant restart on their own, so
 * the usage tracker triggers a forced sync whenever Home Assistant reconnects.
 * Turning the setting off (or hiding/removing a printer) removes the entities
 * via `DELETE /api/states/<entity_id>`.
 */
import prisma from '@/lib/db';
import {
  AMS_3H_NUMBER,
  AMS_3P_NUMBER,
  AMS_LITE_MIXED_NUMBER,
  HomeAssistantClient,
  isHAAuthError,
  isHAOutageError,
  type HAAMS,
  type HAPrinter,
  type HATray,
} from '@/lib/api/homeassistant';
import { SpoolmanClient, type Spool } from '@/lib/api/spoolman';
import { spoolEvents, SPOOL_UPDATED } from '@/lib/events';
import { filterHiddenPrinters } from '@/lib/hidden-printers';
import { parseLastDried } from '@/lib/moisture-format';
import { isNetworkError } from '@/lib/network-error';
import { processGlobal } from '@/lib/process-global';
import { assignedSpools } from '@/lib/usage/ledger';
import { isPathSegment } from '@/lib/url-safety';

/** Settings key for the opt-in toggle. Defaults off (`false`). */
export const PUBLISH_HA_TRAY_SENSORS_KEY = 'publish_ha_tray_sensors';

/** Settings key storing the JSON array of currently published HA entity IDs. */
export const PUBLISHED_HA_TRAY_SENSORS_KEY = 'ha_published_tray_sensors';

const SENSOR_DOMAIN_PREFIX = 'sensor.spoolmansync_';
const MAX_ENTITY_ID_LENGTH = 255;
const MAX_CONCURRENCY = 5;
const EVENT_DEBOUNCE_MS = 300;

export interface HATraySensorPayload {
  state: string;
  attributes: {
    unit_of_measurement: 'g';
    device_class: 'weight';
    state_class: 'measurement';
    friendly_name: string;
    icon: string;
    assigned: boolean;
    spool_id: number | null;
    filament_id: number | null;
    filament_name: string | null;
    material: string | null;
    vendor: string | null;
    color_hex: string | null;
    remaining_weight: number | null;
    used_weight: number | null;
    initial_weight: number | null;
    remaining_percent: number | null;
    location: string | null;
    last_dried: string | null;
    printer_name: string;
    tray_label: string;
    tray_entity_id: string;
    tray_unique_id: string | null;
    source: 'spoolmansync';
  };
}

export type HATraySensorSyncErrorCode = 'unconfigured' | 'auth' | 'unreachable' | 'sync_failed';

export interface HATraySensorSyncResult {
  enabled: boolean;
  published: string[];
  updated: number;
  skipped: number;
  removed: number;
  failed: number;
  error?: string;
  errorCode?: HATraySensorSyncErrorCode;
}

export interface HATraySensorSyncDeps {
  getHA: () => Promise<HomeAssistantClient | null>;
  getSpoolman: () => Promise<SpoolmanClient | null>;
  getHiddenPrinters: () => Promise<{ entryId: string; title: string }[]>;
}

interface QueuedSync {
  promise: Promise<HATraySensorSyncResult>;
  resolve: (result: HATraySensorSyncResult) => void;
  reject: (err: unknown) => void;
  force: boolean;
  deps: HATraySensorSyncDeps;
}

interface SyncRuntimeState {
  inFlight: Promise<HATraySensorSyncResult> | null;
  queued: QueuedSync | null;
  debounceTimer: NodeJS.Timeout | null;
  debounceForce: boolean;
  lastPayloads: Map<string, string>;
  unsubscribe: (() => void) | null;
}

function getRuntimeState(): SyncRuntimeState {
  return processGlobal('ha-tray-sensors:runtime', (): SyncRuntimeState => ({
    inFlight: null,
    queued: null,
    debounceTimer: null,
    debounceForce: false,
    lastPayloads: new Map(),
    unsubscribe: null,
  }));
}

/** Parse the persisted JSON array of published `sensor.spoolmansync_*` entity IDs. */
export function parsePublishedHATraySensors(raw: string | undefined | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (
        typeof item === 'string' &&
        item.startsWith(SENSOR_DOMAIN_PREFIX) &&
        isPathSegment(item) &&
        !out.includes(item)
      ) {
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function isPublishHATraySensorsEnabled(): Promise<boolean> {
  const setting = await prisma.settings.findUnique({ where: { key: PUBLISH_HA_TRAY_SENSORS_KEY } });
  return setting?.value === 'true';
}

export async function getPublishedHATraySensors(): Promise<string[]> {
  const setting = await prisma.settings.findUnique({ where: { key: PUBLISHED_HA_TRAY_SENSORS_KEY } });
  return parsePublishedHATraySensors(setting?.value);
}

async function savePublishedHATraySensors(entityIds: string[]): Promise<void> {
  const sorted = [...new Set(entityIds)].sort();
  if (sorted.length === 0) {
    await prisma.settings.deleteMany({ where: { key: PUBLISHED_HA_TRAY_SENSORS_KEY } });
    return;
  }
  await prisma.settings.upsert({
    where: { key: PUBLISHED_HA_TRAY_SENSORS_KEY },
    create: { key: PUBLISHED_HA_TRAY_SENSORS_KEY, value: JSON.stringify(sorted) },
    update: { value: JSON.stringify(sorted) },
  });
}

function slugifySegment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Build a stable, Home Assistant-valid entity ID for a printer tray or external spool.
 *
 * Uses `printer.prefix` (derived from stable HA unique_id / Creality entity prefix)
 * rather than `printer.name`, so renaming a printer in HA never breaks Lovelace
 * cards or automations referencing these entities.
 */
export function buildTraySensorEntityId(
  printer: Pick<HAPrinter, 'brand' | 'prefix' | 'name' | 'external_spools'>,
  unit: Pick<HAAMS, 'ams_number'> | null,
  tray: Pick<HATray, 'tray_number'>,
  externalIndex?: number,
): string {
  let slotSlug: string;
  if (unit) {
    if (printer.brand === 'creality') {
      slotSlug = `cfs_${unit.ams_number}_slot_${tray.tray_number}_spool`;
    } else if (unit.ams_number === AMS_3H_NUMBER) {
      slotSlug = `ams_3h_tray_${tray.tray_number}_spool`;
    } else if (unit.ams_number === AMS_3P_NUMBER) {
      slotSlug = `ams_3p_tray_${tray.tray_number}_spool`;
    } else if (unit.ams_number === AMS_LITE_MIXED_NUMBER) {
      slotSlug = `ams_lite_tray_${tray.tray_number}_spool`;
    } else if (unit.ams_number >= 128) {
      slotSlug = `ams_ht_${unit.ams_number - 127}_tray_${tray.tray_number}_spool`;
    } else {
      slotSlug = `ams_${unit.ams_number}_tray_${tray.tray_number}_spool`;
    }
  } else {
    const multiExternal = (printer.external_spools?.length ?? 0) > 1;
    slotSlug = multiExternal && externalIndex && externalIndex > 0
      ? `external_spool_${externalIndex}`
      : 'external_spool';
  }

  const rawPrefix = slugifySegment(printer.prefix) || slugifySegment(printer.name) || 'printer';
  const maxPrefixLen = Math.max(1, MAX_ENTITY_ID_LENGTH - SENSOR_DOMAIN_PREFIX.length - 1 - slotSlug.length);
  const safePrefix = rawPrefix.slice(0, maxPrefixLen).replace(/_+$/g, '') || 'printer';
  return `${SENSOR_DOMAIN_PREFIX}${safePrefix}_${slotSlug}`;
}

/** Human-readable slot label for sensor attributes and `friendly_name`. */
export function buildTraySlotLabel(
  printer: Pick<HAPrinter, 'brand'>,
  unit: Pick<HAAMS, 'name'> | null,
  tray: Pick<HATray, 'tray_number' | 'slot_name'>,
): string {
  if (unit) {
    return `${unit.name} ${printer.brand === 'creality' ? 'Slot' : 'Tray'} ${tray.tray_number}`;
  }
  return tray.slot_name?.trim() || 'External';
}

function roundWeight(value: number | undefined | null): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value * 10) / 10);
}

function normalizeHexColor(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(cleaned)) return null;
  return `#${cleaned.slice(0, 6).toUpperCase()}`;
}

/**
 * Build the HA REST state + attributes payload for a single tray sensor.
 * Unassigned trays publish `state: "unknown"` with `assigned: false` and `null`
 * metadata fields so templates and `ha-bambulab-cards` handle them cleanly.
 */
export function buildTraySensorPayload(
  printer: Pick<HAPrinter, 'name'>,
  slotLabel: string,
  tray: Pick<HATray, 'entity_id' | 'unique_id'>,
  spool: Spool | null,
): HATraySensorPayload {
  const friendlyName = `${printer.name} ${slotLabel} Spool`;

  if (!spool) {
    return {
      state: 'unknown',
      attributes: {
        unit_of_measurement: 'g',
        device_class: 'weight',
        state_class: 'measurement',
        friendly_name: friendlyName,
        icon: 'mdi:printer-3d-nozzle-outline',
        assigned: false,
        spool_id: null,
        filament_id: null,
        filament_name: null,
        material: null,
        vendor: null,
        color_hex: null,
        remaining_weight: null,
        used_weight: null,
        initial_weight: null,
        remaining_percent: null,
        location: null,
        last_dried: null,
        printer_name: printer.name,
        tray_label: slotLabel,
        tray_entity_id: tray.entity_id,
        tray_unique_id: tray.unique_id ?? null,
        source: 'spoolmansync',
      },
    };
  }

  const remainingWeight = roundWeight(spool.remaining_weight);
  const usedWeight = roundWeight(spool.used_weight);
  const rawInitial = typeof spool.initial_weight === 'number' && spool.initial_weight > 0
    ? spool.initial_weight
    : (typeof spool.filament.weight === 'number' && spool.filament.weight > 0 ? spool.filament.weight : null);
  const initialWeight = roundWeight(rawInitial);
  const remainingPercent = remainingWeight !== null && initialWeight !== null && initialWeight > 0
    ? Math.round(Math.max(0, Math.min(100, (remainingWeight / initialWeight) * 100)))
    : null;

  const firstMultiColor = !spool.filament.color_hex && spool.filament.multi_color_hexes
    ? spool.filament.multi_color_hexes.split(',')[0]
    : null;
  const colorHex = normalizeHexColor(spool.filament.color_hex) ?? normalizeHexColor(firstMultiColor);

  return {
    state: remainingWeight !== null ? String(remainingWeight) : 'unknown',
    attributes: {
      unit_of_measurement: 'g',
      device_class: 'weight',
      state_class: 'measurement',
      friendly_name: friendlyName,
      icon: 'mdi:printer-3d-nozzle',
      assigned: true,
      spool_id: spool.id,
      filament_id: spool.filament.id,
      filament_name: spool.filament.name || null,
      material: spool.filament.material || null,
      vendor: spool.filament.vendor?.name || null,
      color_hex: colorHex,
      remaining_weight: remainingWeight,
      used_weight: usedWeight,
      initial_weight: initialWeight,
      remaining_percent: remainingPercent,
      location: spool.location?.trim() || null,
      last_dried: parseLastDried(spool),
      printer_name: printer.name,
      tray_label: slotLabel,
      tray_entity_id: tray.entity_id,
      tray_unique_id: tray.unique_id ?? null,
      source: 'spoolmansync',
    },
  };
}

/** Build the desired map of `entity_id -> payload` for all visible real printers. */
export function buildDesiredTraySensors(
  printers: HAPrinter[],
  spools: Spool[],
): Map<string, HATraySensorPayload> {
  const activeSpools = spools.filter((s) => !s.archived);
  const desired = new Map<string, HATraySensorPayload>();

  const reserveEntityId = (baseId: string): string => {
    if (!desired.has(baseId)) return baseId;
    for (let suffix = 2; suffix < 100; suffix++) {
      const tag = `_${suffix}`;
      const stem = baseId.slice(0, MAX_ENTITY_ID_LENGTH - tag.length).replace(/_+$/g, '');
      const candidate = `${stem}${tag}`;
      if (!desired.has(candidate)) return candidate;
    }
    return baseId;
  };

  const matchSpool = (tray: HATray): Spool | null => {
    const key = tray.unique_id || tray.entity_id;
    const entityFallback = tray.entity_id.includes('.') ? tray.entity_id : null;
    const matches = assignedSpools(activeSpools, key, entityFallback);
    return matches[0] ?? null;
  };

  for (const printer of printers) {
    if (printer.is_virtual) continue;

    for (const unit of printer.ams_units) {
      for (const tray of unit.trays) {
        const entityId = reserveEntityId(buildTraySensorEntityId(printer, unit, tray));
        const slotLabel = buildTraySlotLabel(printer, unit, tray);
        desired.set(entityId, buildTraySensorPayload(printer, slotLabel, tray, matchSpool(tray)));
      }
    }

    for (let i = 0; i < printer.external_spools.length; i++) {
      const ext = printer.external_spools[i];
      const entityId = reserveEntityId(buildTraySensorEntityId(printer, null, ext, i + 1));
      const slotLabel = buildTraySlotLabel(printer, null, ext);
      desired.set(entityId, buildTraySensorPayload(printer, slotLabel, ext, matchSpool(ext)));
    }
  }

  return desired;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
  shouldStop?: () => boolean,
): Promise<T[]> {
  if (items.length === 0) return [];
  let index = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (index < items.length) {
        if (shouldStop?.()) return;
        const current = items[index++];
        await worker(current);
      }
    })
  );
  return items.slice(index);
}

function classifySyncError(err: unknown): { code: HATraySensorSyncErrorCode; message: string } {
  if (isHAAuthError(err)) {
    return {
      code: 'auth',
      message: 'Home Assistant authentication failed. Reconnect Home Assistant in Settings.',
    };
  }
  if (isHAOutageError(err)) {
    return {
      code: 'unreachable',
      message: 'Could not reach Home Assistant.',
    };
  }
  return {
    code: 'sync_failed',
    message: 'Could not sync tray sensors with Home Assistant and Spoolman.',
  };
}

function classifySpoolmanSyncError(err: unknown): { code: HATraySensorSyncErrorCode; message: string } {
  const isOutage =
    isNetworkError(err) ||
    err instanceof TypeError ||
    (typeof err === 'object' && err !== null && ['TimeoutError', 'AbortError'].includes(String((err as { name?: unknown }).name))) ||
    (err instanceof Error && /\b(?:502|503|504)\b/.test(err.message));
  if (isOutage) {
    return {
      code: 'unreachable',
      message: 'Could not reach Spoolman.',
    };
  }
  return {
    code: 'sync_failed',
    message: 'Could not load spools from Spoolman.',
  };
}

const defaultDeps: HATraySensorSyncDeps = {
  getHA: () => HomeAssistantClient.fromConnection(),
  getSpoolman: async () => {
    const conn = await prisma.spoolmanConnection.findFirst();
    return conn ? new SpoolmanClient(conn.url) : null;
  },
  getHiddenPrinters: async () => {
    const { getHiddenPrinters } = await import('@/app/api/printers/setup/route');
    return getHiddenPrinters();
  },
};

async function performSyncPass(
  force: boolean,
  deps: HATraySensorSyncDeps,
): Promise<HATraySensorSyncResult> {
  const runtime = getRuntimeState();
  const enabled = await isPublishHATraySensorsEnabled();
  const previouslyPublished = await getPublishedHATraySensors();

  if (!enabled) {
    runtime.lastPayloads.clear();
    if (previouslyPublished.length === 0) {
      return { enabled: false, published: [], updated: 0, skipped: 0, removed: 0, failed: 0 };
    }

    const ha = await deps.getHA();
    if (!ha) {
      return {
        enabled: false,
        published: previouslyPublished,
        updated: 0,
        skipped: 0,
        removed: 0,
        failed: previouslyPublished.length,
        error: 'Home Assistant not connected',
        errorCode: 'unconfigured',
      };
    }

    let removed = 0;
    let failed = 0;
    let fatal: { code: HATraySensorSyncErrorCode; message: string } | null = null;
    const stillPresent: string[] = [];
    const batchController = new AbortController();

    const unattempted = await runWithConcurrency(
      previouslyPublished,
      MAX_CONCURRENCY,
      async (entityId) => {
        if (batchController.signal.aborted) {
          stillPresent.push(entityId);
          failed++;
          return;
        }
        try {
          const signal = AbortSignal.any([batchController.signal, AbortSignal.timeout(15_000)]);
          await ha.deleteState(entityId, signal);
          removed++;
        } catch (err) {
          failed++;
          stillPresent.push(entityId);
          if (!fatal && (isHAAuthError(err) || isHAOutageError(err))) {
            fatal = classifySyncError(err);
            batchController.abort(err);
          }
          console.warn(`[ha-tray-sensors] Failed to delete ${entityId}:`, err instanceof Error ? err.message : err);
        }
      },
      () => batchController.signal.aborted,
    );

    if (unattempted.length > 0) {
      stillPresent.push(...unattempted);
      failed += unattempted.length;
    }

    const persisted = [...new Set(stillPresent)].sort();
    await savePublishedHATraySensors(persisted);
    const fatalInfo = fatal as { code: HATraySensorSyncErrorCode; message: string } | null;
    return {
      enabled: false,
      published: persisted,
      updated: 0,
      skipped: 0,
      removed,
      failed,
      ...(fatalInfo ? { error: fatalInfo.message, errorCode: fatalInfo.code } : {}),
    };
  }

  // Clear cached payloads immediately on a forced sync (for example, after an HA
  // restart wipes runtime states) so if this pass fails early, the next non-forced
  // pass still repopulates every unchanged tray sensor.
  if (force) {
    runtime.lastPayloads.clear();
  }

  const [ha, spoolman] = await Promise.all([deps.getHA(), deps.getSpoolman()]);
  if (!ha || !spoolman) {
    return {
      enabled: true,
      published: previouslyPublished,
      updated: 0,
      skipped: 0,
      removed: 0,
      failed: 0,
      error: !ha ? 'Home Assistant not connected' : 'Spoolman not connected',
      errorCode: 'unconfigured',
    };
  }

  const [haResult, hiddenResult, spoolmanResult] = await Promise.allSettled([
    ha.discoverPrinters(),
    deps.getHiddenPrinters(),
    spoolman.getSpools(),
  ]);
  if (haResult.status === 'rejected') {
    const classified = classifySyncError(haResult.reason);
    console.warn(
      '[ha-tray-sensors] Sync skipped because Home Assistant discovery failed:',
      haResult.reason instanceof Error ? haResult.reason.message : haResult.reason,
    );
    return {
      enabled: true,
      published: previouslyPublished,
      updated: 0,
      skipped: 0,
      removed: 0,
      failed: 0,
      error: classified.message,
      errorCode: classified.code,
    };
  }
  if (spoolmanResult.status === 'rejected') {
    const classified = classifySpoolmanSyncError(spoolmanResult.reason);
    console.warn(
      '[ha-tray-sensors] Sync skipped because Spoolman spool fetch failed:',
      spoolmanResult.reason instanceof Error ? spoolmanResult.reason.message : spoolmanResult.reason,
    );
    return {
      enabled: true,
      published: previouslyPublished,
      updated: 0,
      skipped: 0,
      removed: 0,
      failed: 0,
      error: classified.message,
      errorCode: classified.code,
    };
  }
  if (hiddenResult.status === 'rejected') {
    console.warn(
      '[ha-tray-sensors] Sync skipped because hidden printer settings failed to load:',
      hiddenResult.reason instanceof Error ? hiddenResult.reason.message : hiddenResult.reason,
    );
    return {
      enabled: true,
      published: previouslyPublished,
      updated: 0,
      skipped: 0,
      removed: 0,
      failed: 0,
      error: 'Could not load printer settings.',
      errorCode: 'sync_failed',
    };
  }
  const printers = filterHiddenPrinters(haResult.value, hiddenResult.value).filter((p) => !p.is_virtual);
  const spools = spoolmanResult.value;

  const desired = buildDesiredTraySensors(printers, spools);
  const desiredEntries = [...desired.entries()];
  const prevSet = new Set(previouslyPublished);
  const staleIds = previouslyPublished.filter((id) => !desired.has(id));

  let updated = 0;
  let skipped = 0;
  let removed = 0;
  let failed = 0;
  let fatal: { code: HATraySensorSyncErrorCode; message: string } | null = null;
  const batchController = new AbortController();

  const activePublished = new Set<string>();

  const unattemptedUpserts = await runWithConcurrency(
    desiredEntries,
    MAX_CONCURRENCY,
    async ([entityId, payload]) => {
      if (batchController.signal.aborted) {
        runtime.lastPayloads.delete(entityId);
        if (prevSet.has(entityId)) activePublished.add(entityId);
        failed++;
        return;
      }
      const digest = JSON.stringify(payload);
      if (!force && runtime.lastPayloads.get(entityId) === digest && prevSet.has(entityId)) {
        skipped++;
        activePublished.add(entityId);
        return;
      }

      try {
        const signal = AbortSignal.any([batchController.signal, AbortSignal.timeout(15_000)]);
        await ha.setState(entityId, payload.state, payload.attributes, signal);
        runtime.lastPayloads.set(entityId, digest);
        activePublished.add(entityId);
        updated++;
      } catch (err) {
        failed++;
        runtime.lastPayloads.delete(entityId);
        // Keep tracking an entity that was already published previously so disable/cleanup still removes it.
        if (prevSet.has(entityId)) activePublished.add(entityId);
        if (!fatal && (isHAAuthError(err) || isHAOutageError(err))) {
          fatal = classifySyncError(err);
          batchController.abort(err);
        }
        console.warn(`[ha-tray-sensors] Failed to publish ${entityId}:`, err instanceof Error ? err.message : err);
      }
    },
    () => batchController.signal.aborted,
  );

  for (const [entityId] of unattemptedUpserts) {
    runtime.lastPayloads.delete(entityId);
    if (prevSet.has(entityId)) activePublished.add(entityId);
    failed++;
  }

  const unattemptedDeletes = await runWithConcurrency(
    staleIds,
    MAX_CONCURRENCY,
    async (entityId) => {
      if (batchController.signal.aborted) {
        activePublished.add(entityId);
        failed++;
        return;
      }
      try {
        const signal = AbortSignal.any([batchController.signal, AbortSignal.timeout(15_000)]);
        await ha.deleteState(entityId, signal);
        runtime.lastPayloads.delete(entityId);
        removed++;
      } catch (err) {
        failed++;
        // Clear cached digest so if HA actually deleted the entity before timing out
        // and the printer is later unhidden, the next non-forced sync re-publishes it.
        runtime.lastPayloads.delete(entityId);
        activePublished.add(entityId);
        if (!fatal && (isHAAuthError(err) || isHAOutageError(err))) {
          fatal = classifySyncError(err);
          batchController.abort(err);
        }
        console.warn(`[ha-tray-sensors] Failed to remove stale sensor ${entityId}:`, err instanceof Error ? err.message : err);
      }
    },
    () => batchController.signal.aborted,
  );

  for (const entityId of unattemptedDeletes) {
    activePublished.add(entityId);
    failed++;
  }

  const persisted = [...activePublished].sort();
  await savePublishedHATraySensors(persisted);

  const fatalInfo = fatal as { code: HATraySensorSyncErrorCode; message: string } | null;
  return {
    enabled: true,
    published: persisted,
    updated,
    skipped,
    removed,
    failed,
    ...(fatalInfo ? { error: fatalInfo.message, errorCode: fatalInfo.code } : {}),
  };
}

/**
 * Synchronize all tray spool sensors with Home Assistant.
 *
 * Calls are strictly serialized and coalesced: while a pass is in flight, any
 * new callers share one queued follow-up pass that starts synchronously on the
 * active pass's completion handoff before `inFlight` can ever become null, so
 * overlapping passes can never run concurrently or steal `force`/deps flags.
 */
export function syncHATraySensors(
  options: { force?: boolean; deps?: HATraySensorSyncDeps } = {},
): Promise<HATraySensorSyncResult> {
  const runtime = getRuntimeState();
  let force = options.force === true;
  const deps = options.deps ?? defaultDeps;

  // Cancel any pending debounced trigger so it cannot fire a redundant pass after this one.
  if (runtime.debounceTimer) {
    clearTimeout(runtime.debounceTimer);
    runtime.debounceTimer = null;
    if (runtime.debounceForce) force = true;
    runtime.debounceForce = false;
  }

  const startRun = (
    runForce: boolean,
    runDeps: HATraySensorSyncDeps,
    deferred?: Pick<QueuedSync, 'resolve' | 'reject'>,
  ): Promise<HATraySensorSyncResult> => {
    const runSlot: { promise?: Promise<HATraySensorSyncResult> } = {};
    const runPromise = (async (): Promise<HATraySensorSyncResult> => {
      let result!: HATraySensorSyncResult;
      let caught: unknown;
      let hasError = false;
      try {
        result = await performSyncPass(runForce, runDeps);
      } catch (err) {
        caught = err;
        hasError = true;
      }

      // Synchronously hand off to any queued follow-up pass BEFORE resolving
      // runPromise so callers resuming after `await p1` immediately see the
      // follow-up pass in `runtime.inFlight` and cannot race with it.
      if (runtime.queued) {
        const next = runtime.queued;
        runtime.queued = null;
        void startRun(next.force, next.deps, next).catch(() => {});
      } else if (runtime.inFlight === runSlot.promise) {
        runtime.inFlight = null;
      }

      if (hasError) {
        deferred?.reject(caught);
        throw caught;
      }
      deferred?.resolve(result);
      return result;
    })();
    runSlot.promise = runPromise;
    runtime.inFlight = runPromise;
    return runPromise;
  };

  if (runtime.inFlight) {
    if (runtime.queued) {
      if (force) runtime.queued.force = true;
      runtime.queued.deps = deps;
      return runtime.queued.promise;
    }
    let resolve!: (result: HATraySensorSyncResult) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<HATraySensorSyncResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    runtime.queued = { promise, resolve, reject, force, deps };
    return promise;
  }

  return startRun(force, deps);
}

/**
 * Fire-and-forget debounced trigger used by spool mutations, printer setup
 * changes, and HA WebSocket reconnects. Coalesces bursts (such as multi-tray
 * print settlement) into a single sync pass.
 */
export function triggerHATraySensorSync(options: { force?: boolean } = {}): void {
  const runtime = getRuntimeState();
  if (options.force) runtime.debounceForce = true;
  if (runtime.debounceTimer) return;

  runtime.debounceTimer = setTimeout(() => {
    runtime.debounceTimer = null;
    const force = runtime.debounceForce;
    runtime.debounceForce = false;
    void syncHATraySensors({ force }).catch((err) => {
      console.warn('[ha-tray-sensors] Background sync failed:', err instanceof Error ? err.message : err);
    });
  }, EVENT_DEBOUNCE_MS);
  runtime.debounceTimer.unref?.();
}

/** Subscribe once per process to `SPOOL_UPDATED` so all spool changes update HA sensors. */
export function startHATraySensorListener(): void {
  const runtime = getRuntimeState();
  if (runtime.unsubscribe) return;
  runtime.unsubscribe = spoolEvents.on(SPOOL_UPDATED, () => {
    triggerHATraySensorSync();
  });
}

export function isHATraySensorListenerRunning(): boolean {
  return getRuntimeState().unsubscribe !== null;
}

/** Unsubscribe and cancel any pending debounce timer (used on shutdown). */
export function stopHATraySensorListener(): void {
  const runtime = getRuntimeState();
  if (runtime.debounceTimer) {
    clearTimeout(runtime.debounceTimer);
    runtime.debounceTimer = null;
  }
  runtime.debounceForce = false;
  if (runtime.unsubscribe) {
    runtime.unsubscribe();
    runtime.unsubscribe = null;
  }
}

/** Test helper to clear in-memory caches and timers between test cases. */
export function resetHATraySensorStateForTests(): void {
  const runtime = getRuntimeState();
  stopHATraySensorListener();
  runtime.inFlight = null;
  runtime.queued = null;
  runtime.lastPayloads.clear();
}
