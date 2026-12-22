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
  type HAAMS,
  type HAPrinter,
  type HATray,
} from '@/lib/api/homeassistant';
import { SpoolmanClient, type Spool } from '@/lib/api/spoolman';
import { spoolEvents, SPOOL_UPDATED } from '@/lib/events';
import { filterHiddenPrinters } from '@/lib/hidden-printers';
import { parseLastDried } from '@/lib/moisture-format';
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

export interface HATraySensorSyncResult {
  enabled: boolean;
  published: string[];
  updated: number;
  skipped: number;
  removed: number;
  failed: number;
  error?: string;
}

export interface HATraySensorSyncDeps {
  getHA: () => Promise<HomeAssistantClient | null>;
  getSpoolman: () => Promise<SpoolmanClient | null>;
  getHiddenPrinters: () => Promise<{ entryId: string; title: string }[]>;
}

interface SyncRuntimeState {
  inFlight: Promise<HATraySensorSyncResult> | null;
  nextRun: Promise<HATraySensorSyncResult> | null;
  pendingForce: boolean;
  pendingDeps: HATraySensorSyncDeps | null;
  debounceTimer: NodeJS.Timeout | null;
  debounceForce: boolean;
  lastPayloads: Map<string, string>;
  unsubscribe: (() => void) | null;
}

function getRuntimeState(): SyncRuntimeState {
  return processGlobal('ha-tray-sensors:runtime', (): SyncRuntimeState => ({
    inFlight: null,
    nextRun: null,
    pendingForce: false,
    pendingDeps: null,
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
      const candidate = `${baseId.slice(0, MAX_ENTITY_ID_LENGTH - tag.length)}${tag}`;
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
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (index < items.length) {
        const current = items[index++];
        await worker(current);
      }
    })
  );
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
      };
    }

    let removed = 0;
    let failed = 0;
    const stillPresent: string[] = [];

    await runWithConcurrency(previouslyPublished, MAX_CONCURRENCY, async (entityId) => {
      try {
        await ha.deleteState(entityId);
        removed++;
      } catch (err) {
        failed++;
        stillPresent.push(entityId);
        console.warn(`[ha-tray-sensors] Failed to delete ${entityId}:`, err instanceof Error ? err.message : err);
      }
    });

    await savePublishedHATraySensors(stillPresent);
    return {
      enabled: false,
      published: [...stillPresent].sort(),
      updated: 0,
      skipped: 0,
      removed,
      failed,
    };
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
    };
  }

  let printers: HAPrinter[];
  let spools: Spool[];
  try {
    const [rawPrinters, hidden, fetchedSpools] = await Promise.all([
      ha.discoverPrinters(),
      deps.getHiddenPrinters(),
      spoolman.getSpools(),
    ]);
    printers = filterHiddenPrinters(rawPrinters, hidden).filter((p) => !p.is_virtual);
    spools = fetchedSpools;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[ha-tray-sensors] Sync skipped because discovery/Spoolman fetch failed: ${msg}`);
    return {
      enabled: true,
      published: previouslyPublished,
      updated: 0,
      skipped: 0,
      removed: 0,
      failed: 0,
      error: msg,
    };
  }

  const desired = buildDesiredTraySensors(printers, spools);
  const desiredEntries = [...desired.entries()];
  const prevSet = new Set(previouslyPublished);
  const staleIds = previouslyPublished.filter((id) => !desired.has(id));

  let updated = 0;
  let skipped = 0;
  let removed = 0;
  let failed = 0;

  const activePublished = new Set<string>();

  await runWithConcurrency(desiredEntries, MAX_CONCURRENCY, async ([entityId, payload]) => {
    const digest = JSON.stringify(payload);
    if (!force && runtime.lastPayloads.get(entityId) === digest && prevSet.has(entityId)) {
      skipped++;
      activePublished.add(entityId);
      return;
    }

    try {
      await ha.setState(entityId, payload.state, payload.attributes);
      runtime.lastPayloads.set(entityId, digest);
      activePublished.add(entityId);
      updated++;
    } catch (err) {
      failed++;
      runtime.lastPayloads.delete(entityId);
      // Keep tracking an entity that was already published previously so disable/cleanup still removes it.
      if (prevSet.has(entityId)) activePublished.add(entityId);
      console.warn(`[ha-tray-sensors] Failed to publish ${entityId}:`, err instanceof Error ? err.message : err);
    }
  });

  await runWithConcurrency(staleIds, MAX_CONCURRENCY, async (entityId) => {
    try {
      await ha.deleteState(entityId);
      runtime.lastPayloads.delete(entityId);
      removed++;
    } catch (err) {
      failed++;
      activePublished.add(entityId);
      console.warn(`[ha-tray-sensors] Failed to remove stale sensor ${entityId}:`, err instanceof Error ? err.message : err);
    }
  });

  const persisted = [...activePublished].sort();
  await savePublishedHATraySensors(persisted);

  return {
    enabled: true,
    published: persisted,
    updated,
    skipped,
    removed,
    failed,
  };
}

/**
 * Synchronize all tray spool sensors with Home Assistant.
 *
 * Calls are serialized and coalesced: if a sync is already running, callers wait
 * for a single follow-up pass that starts strictly after the in-flight pass
 * completes, guaranteeing toggles and rapid edits never race or lose updates.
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

  const startRun = (runForce: boolean, runDeps: HATraySensorSyncDeps): Promise<HATraySensorSyncResult> => {
    const runPromise: Promise<HATraySensorSyncResult> = performSyncPass(runForce, runDeps).finally(() => {
      if (runtime.inFlight === runPromise) {
        runtime.inFlight = null;
      }
    });
    runtime.inFlight = runPromise;
    return runPromise;
  };

  if (runtime.inFlight) {
    if (force) runtime.pendingForce = true;
    runtime.pendingDeps = deps;
    if (!runtime.nextRun) {
      runtime.nextRun = runtime.inFlight
        .then(() => undefined, () => undefined)
        .then(() => {
          runtime.nextRun = null;
          const nextForce = runtime.pendingForce;
          const nextDeps = runtime.pendingDeps ?? defaultDeps;
          runtime.pendingForce = false;
          runtime.pendingDeps = null;
          return startRun(nextForce, nextDeps);
        });
    }
    return runtime.nextRun;
  }

  const runForce = force || runtime.pendingForce;
  runtime.pendingForce = false;
  runtime.pendingDeps = null;
  return startRun(runForce, deps);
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
  runtime.nextRun = null;
  runtime.pendingForce = false;
  runtime.pendingDeps = null;
  runtime.lastPayloads.clear();
}
