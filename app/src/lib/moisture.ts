/**
 * AMS / CFS / Virtual Dry-Box moisture intelligence, high-humidity alerts, and
 * `last_dried` date helpers.
 *
 * Evaluates live humidity (exact % from AMS 2 Pro/HT, Creality CFS, or linked
 * HA dry-box sensors, or Bambu classic 1-5 `humidity_index`) against the
 * moisture sensitivity of the spools currently loaded in that unit.
 */
import prisma from '@/lib/db';
import { HomeAssistantClient, type HAAMS, type HAAMSEnvironment, type HAPrinter, type HAState } from '@/lib/api/homeassistant';
import { SpoolmanClient, type Spool } from '@/lib/api/spoolman';
import { baseMaterialToken } from '@/lib/tray-mismatch';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, HUMIDITY_ALERT_UPDATED } from '@/lib/events';
import { dispatchNotification, dismissPersistentNotification } from '@/lib/notifications';
import { processGlobal } from '@/lib/process-global';
import { filterHiddenPrinters } from '@/lib/hidden-printers';
import { getVirtualPrinters, virtualPrintersToHAPrinters } from '@/lib/virtual-printers';
import {
  formatDriedAgo,
  parseLastDried,
  type ActiveHumidityAlert,
  type MoistureAlertConfig,
  type MoistureLevel,
  type SpoolMoistureWarning,
  type UnitMoistureSummary,
} from '@/lib/moisture-format';

export { formatDriedAgo, parseLastDried };
export type {
  ActiveHumidityAlert,
  MoistureAlertConfig,
  MoistureLevel,
  SpoolMoistureWarning,
  UnitMoistureSummary,
};

export const MOISTURE_CONFIG_KEY = 'moisture_alert_config';
export const ACTIVE_HUMIDITY_ALERTS_KEY = 'active_humidity_alerts';
const HA_HUMIDITY_NOTIFICATION_PREFIX = 'spoolmansync_humidity_';
/** Clear hysteresis band (% RH): an active alert stays active until humidity drops to <= limit - 3%. */
export const HUMIDITY_HYSTERESIS_PERCENT = 3;
/** Minimum interval between notifications for the same unitKey (6 hours). */
export const HUMIDITY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export const DEFAULT_MOISTURE_CONFIG: MoistureAlertConfig = {
  enabled: false,
  overrideMaxHumidity: null,
};

/**
 * Default maximum safe relative humidity (%) by normalized base material token.
 * Hygroscopic engineering filaments warn much earlier than PLA.
 */
const MATERIAL_MAX_HUMIDITY: Record<string, number> = {
  PA: 20,
  NYLON: 20,
  'PA-CF': 20,
  'PA6-CF': 20,
  'PAHT-CF': 20,
  PVA: 20,
  BVOH: 20,
  'PPS-CF': 20,
  TPU: 25,
  'TPU-AMS': 25,
  TPE: 25,
  PC: 25,
  'PET-CF': 25,
  PETG: 35,
  'PETG-CF': 35,
  'PETG-HF': 35,
  ABS: 35,
  'ABS-GF': 35,
  ASA: 35,
  'ASA-CF': 35,
  HIPS: 35,
  PLA: 50,
  'PLA-CF': 45,
  'PLA-AERO': 45,
};

const DEFAULT_MAX_HUMIDITY = 40;

/**
 * Bambu classic AMS `humidity_index` as exposed by ha-bambulab (1 = driest .. 5 = wettest;
 * ha-bambulab inverts the printer's raw value via `6 - raw` to match Bambu Studio/Handy).
 */
const BAMBU_INDEX_MAP: Record<number, { approxPercent: number; label: string; level: MoistureLevel }> = {
  1: { approxPercent: 15, label: 'Dry (1/5)', level: 'dry' },
  2: { approxPercent: 25, label: 'Dry (2/5)', level: 'dry' },
  3: { approxPercent: 35, label: 'Moderate (3/5)', level: 'moderate' },
  4: { approxPercent: 45, label: 'Humid (4/5)', level: 'wet' },
  5: { approxPercent: 60, label: 'Wet (5/5)', level: 'wet' },
};

export function normalizeMoistureConfig(raw: unknown): MoistureAlertConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_MOISTURE_CONFIG };
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_MOISTURE_CONFIG.enabled;
  let overrideMaxHumidity: number | null = null;
  if (typeof obj.overrideMaxHumidity === 'number' && Number.isFinite(obj.overrideMaxHumidity)) {
    if (obj.overrideMaxHumidity >= 5 && obj.overrideMaxHumidity <= 95) {
      overrideMaxHumidity = Math.round(obj.overrideMaxHumidity);
    }
  }
  return { enabled, overrideMaxHumidity };
}

export async function getMoistureConfig(): Promise<MoistureAlertConfig> {
  const setting = await prisma.settings.findUnique({ where: { key: MOISTURE_CONFIG_KEY } });
  if (!setting?.value) return { ...DEFAULT_MOISTURE_CONFIG };
  try {
    return normalizeMoistureConfig(JSON.parse(setting.value));
  } catch {
    return { ...DEFAULT_MOISTURE_CONFIG };
  }
}

export async function saveMoistureConfig(config: MoistureAlertConfig): Promise<void> {
  await prisma.settings.upsert({
    where: { key: MOISTURE_CONFIG_KEY },
    create: { key: MOISTURE_CONFIG_KEY, value: JSON.stringify(config) },
    update: { value: JSON.stringify(config) },
  });
}

export async function getActiveHumidityAlerts(): Promise<ActiveHumidityAlert[]> {
  const setting = await prisma.settings.findUnique({ where: { key: ACTIVE_HUMIDITY_ALERTS_KEY } });
  if (!setting?.value) return [];
  try {
    const parsed = JSON.parse(setting.value);
    return Array.isArray(parsed) ? (parsed as ActiveHumidityAlert[]) : [];
  } catch {
    return [];
  }
}

async function saveActiveHumidityAlerts(alerts: ActiveHumidityAlert[]): Promise<void> {
  await prisma.settings.upsert({
    where: { key: ACTIVE_HUMIDITY_ALERTS_KEY },
    create: { key: ACTIVE_HUMIDITY_ALERTS_KEY, value: JSON.stringify(alerts) },
    update: { value: JSON.stringify(alerts) },
  });
}

/** Max safe RH% for a spool's material (or global override if configured). */
export function maxSafeHumidityForMaterial(material: string | undefined | null, overrideMax?: number | null): number {
  if (typeof overrideMax === 'number' && Number.isFinite(overrideMax)) return overrideMax;
  const token = baseMaterialToken(material);
  if (!token) return DEFAULT_MAX_HUMIDITY;
  if (MATERIAL_MAX_HUMIDITY[token] !== undefined) return MATERIAL_MAX_HUMIDITY[token];
  if (/^PA\d*(?:HT)?-(?:CF|GF)$/.test(token)) return MATERIAL_MAX_HUMIDITY['PA-CF'];
  if (/^PA\d+$/.test(token)) return MATERIAL_MAX_HUMIDITY.PA;
  if (/^TPU\d+[A-Z]?$/.test(token)) return MATERIAL_MAX_HUMIDITY.TPU;
  if (token.includes('-')) {
    const prefix = token.split('-')[0];
    if (MATERIAL_MAX_HUMIDITY[prefix] !== undefined) return MATERIAL_MAX_HUMIDITY[prefix];
  }
  return DEFAULT_MAX_HUMIDITY;
}

/** Evaluate an AMS / CFS / Virtual Dry-Box unit's moisture status against its assigned spools. */
export function evaluateUnitMoisture(
  env: HAAMSEnvironment | undefined,
  assignedTrays: Array<{ trayKey: string; spool: Spool }>,
  overrideMaxHumidity?: number | null
): UnitMoistureSummary | null {
  if (!env) return null;

  let effectiveHumidityPercent: number | undefined;
  let humidityLabel: string | undefined;
  let baseLevel: MoistureLevel = 'dry';

  if (typeof env.humidity_percent === 'number' && Number.isFinite(env.humidity_percent)) {
    effectiveHumidityPercent = env.humidity_percent;
    humidityLabel = `${env.humidity_percent}%`;
    if (env.humidity_percent >= 45) baseLevel = 'wet';
    else if (env.humidity_percent >= 30) baseLevel = 'moderate';
    else baseLevel = 'dry';
  } else if (typeof env.humidity_index === 'number' && BAMBU_INDEX_MAP[env.humidity_index]) {
    const mapped = BAMBU_INDEX_MAP[env.humidity_index];
    effectiveHumidityPercent = mapped.approxPercent;
    humidityLabel = mapped.label;
    baseLevel = mapped.level;
  }

  const temperatureLabel = typeof env.temperature === 'number' && Number.isFinite(env.temperature)
    ? `${env.temperature}${env.temperature_unit || '°C'}`
    : undefined;

  const dryingBlockedInProgress = Boolean(
    env.drying_blocked_reasons?.some((r) => r.trim().toLowerCase() === 'drying_in_progress')
  );
  let dryingLabel: string | undefined;
  if (env.drying_active || dryingBlockedInProgress) {
    if (typeof env.drying_remaining_minutes === 'number' && env.drying_remaining_minutes > 0) {
      const hours = Math.floor(env.drying_remaining_minutes / 60);
      const mins = env.drying_remaining_minutes % 60;
      dryingLabel = hours > 0 ? `Drying (${hours}h ${mins}m left)` : `Drying (${mins}m left)`;
    } else {
      dryingLabel = 'Drying';
    }
  }

  if (!humidityLabel && !temperatureLabel && !dryingLabel) return null;

  const warnings: SpoolMoistureWarning[] = [];
  if (typeof effectiveHumidityPercent === 'number') {
    for (const { trayKey, spool } of assignedTrays) {
      const limit = maxSafeHumidityForMaterial(spool.filament.material, overrideMaxHumidity);
      if (effectiveHumidityPercent > limit) {
        warnings.push({
          trayKey,
          spoolId: spool.id,
          spoolName: spool.filament.name || spool.filament.material || `Spool #${spool.id}`,
          material: spool.filament.material || 'Unknown',
          maxHumidityPercent: limit,
        });
      }
    }
  }

  const level: MoistureLevel = warnings.length > 0 ? 'wet' : baseLevel;
  const warningSummary = warnings.length > 0
    ? `High humidity (${humidityLabel}) for ${warnings.map((w) => `${w.material} (max ${w.maxHumidityPercent}%)`).join(', ')}`
    : undefined;

  return {
    level,
    humidityLabel,
    effectiveHumidityPercent,
    temperatureLabel,
    dryingLabel,
    warnings,
    warningSummary,
  };
}

function sanitizeUnitId(unitKey: string): string {
  return unitKey.replace(/[^a-z0-9_]/gi, '_').toLowerCase();
}

export type EnrichedUnitForMoisture = HAAMS & {
  moisture?: UnitMoistureSummary | null;
  /** Optional currently assigned trays in this unit, used for hysteresis spool-removal checks. */
  assignedTrays?: Array<{ trayKey: string; spool: Spool }>;
  /**
   * True when this unit has a humidity sensor whose reading is temporarily unavailable/missing.
   * False when the unit has no configured humidity sensor.
   */
  sensorMissing?: boolean;
};

/** Type-narrowing helper for hydrating real and virtual printer units with moisture evaluation. */
export type EnrichedPrinterForMoisture = Pick<HAPrinter, 'name' | 'prefix'> & {
  ams_units: EnrichedUnitForMoisture[];
};

export interface SyncHumidityOptions {
  now?: number;
  dispatch?: typeof dispatchNotification;
  dismiss?: typeof dismissPersistentNotification;
}

// Serialize all humidity alert syncs across GET /api/printers, background timer,
// and Settings disable calls so concurrent polls never clobber or duplicate alerts.
const moistureChain = processGlobal('moisture', () => ({ tail: Promise.resolve() as Promise<unknown> }));
const humidityCooldown = () => processGlobal('humidity_cooldown', () => new Map<string, number>());

/** Clear per-unit notification cooldown timestamps (primarily for tests). */
export function resetHumidityCooldown(): void {
  humidityCooldown().clear();
}

function alertContentSignature(alerts: ActiveHumidityAlert[]): string {
  return JSON.stringify(
    alerts.map((a) => ({
      unitKey: a.unitKey,
      printerName: a.printerName,
      unitName: a.unitName,
      humidityLabel: a.humidityLabel,
      effectiveHumidityPercent: a.effectiveHumidityPercent,
      affectedSpools: a.affectedSpools.map((s) => ({
        trayKey: s.trayKey,
        spoolId: s.spoolId,
        spoolName: s.spoolName,
        material: s.material,
        maxHumidityPercent: s.maxHumidityPercent,
      })),
    }))
  );
}

function extractLoadedSpools(unit: EnrichedUnitForMoisture): Map<number, { trayKey: string; spool: Spool }> | null {
  if (unit.assignedTrays !== undefined) {
    const map = new Map<number, { trayKey: string; spool: Spool }>();
    for (const item of unit.assignedTrays) {
      if (!item.spool.archived) map.set(item.spool.id, item);
    }
    return map;
  }
  const hasTrayAssignmentMeta = unit.trays.some(
    (t) => 'assigned_spool' in (t as unknown as Record<string, unknown>)
  );
  if (hasTrayAssignmentMeta) {
    const map = new Map<number, { trayKey: string; spool: Spool }>();
    for (const tray of unit.trays) {
      const assigned = (tray as unknown as { assigned_spool?: Spool }).assigned_spool;
      if (assigned && !assigned.archived) {
        map.set(assigned.id, { trayKey: tray.unique_id || tray.entity_id, spool: assigned });
      }
    }
    return map;
  }
  return null;
}

/**
 * Diff evaluated unit moisture summaries against stored high-humidity alerts,
 * sending notifications on newly wet units (with hysteresis & cooldown) and
 * dismissing resolved ones. Serialized process-wide to prevent concurrent poll races.
 */
export function syncHumidityAlerts(
  printers: EnrichedPrinterForMoisture[],
  options: SyncHumidityOptions = {}
): Promise<ActiveHumidityAlert[]> {
  const run = () => runSyncHumidityAlerts(printers, options);
  const next = moistureChain.tail.then(run, run);
  moistureChain.tail = next.catch(() => {});
  return next;
}

async function runSyncHumidityAlerts(
  printers: EnrichedPrinterForMoisture[],
  options: SyncHumidityOptions
): Promise<ActiveHumidityAlert[]> {
  const config = await getMoistureConfig();
  const previous = await getActiveHumidityAlerts();
  const now = options.now ?? Date.now();
  const dispatch = options.dispatch ?? dispatchNotification;
  const dismiss = options.dismiss ?? dismissPersistentNotification;

  if (!config.enabled) {
    humidityCooldown().clear();
    if (previous.length > 0) {
      await saveActiveHumidityAlerts([]);
      spoolEvents.emit(HUMIDITY_ALERT_UPDATED, []);
      for (const old of previous) {
        await dismiss(`${HA_HUMIDITY_NOTIFICATION_PREFIX}${sanitizeUnitId(old.unitKey)}`);
      }
    }
    return [];
  }

  const prevByKey = new Map(previous.map((a) => [a.unitKey, a]));
  const next: ActiveHumidityAlert[] = [];

  for (const printer of printers) {
    for (const unit of printer.ams_units) {
      const unitKey = `${printer.prefix}:${unit.entity_id}`;
      const prevAlert = prevByKey.get(unitKey);
      const m = unit.moisture;
      const hasReading = Boolean(
        m && typeof m.effectiveHumidityPercent === 'number' && Number.isFinite(m.effectiveHumidityPercent)
      );
      const loadedSpools = extractLoadedSpools(unit);

      if (!hasReading) {
        // Sensor temporarily unavailable/missing during this poll: preserve previous alert
        // state instead of flapping resolved -> re-added, unless the unit has no configured sensor
        // or all affected spools were explicitly removed.
        if (prevAlert && unit.sensorMissing !== false) {
          if (loadedSpools !== null) {
            const stillLoaded = prevAlert.affectedSpools.filter((s) => loadedSpools.has(s.spoolId));
            if (stillLoaded.length > 0) {
              next.push({
                ...prevAlert,
                printerName: printer.name,
                unitName: unit.name,
                affectedSpools: stillLoaded,
              });
            }
          } else {
            next.push(prevAlert);
          }
        }
        continue;
      }

      const rh = m!.effectiveHumidityPercent!;
      const humidityLabel = m!.humidityLabel || `${rh}%`;
      const affected: SpoolMoistureWarning[] = [...m!.warnings];
      const seenSpoolIds = new Set(affected.map((w) => w.spoolId));

      // Clear hysteresis band (3%): if this unit was already alerting, keep affected
      // spools active until effective humidity drops to <= limit - 3% (or spools are removed).
      if (prevAlert) {
        for (const oldSpool of prevAlert.affectedSpools) {
          if (seenSpoolIds.has(oldSpool.spoolId)) continue;
          if (loadedSpools !== null) {
            const loaded = loadedSpools.get(oldSpool.spoolId);
            if (!loaded) continue; // Spool removed from this unit
            const limit = maxSafeHumidityForMaterial(loaded.spool.filament.material, config.overrideMaxHumidity);
            if (rh > limit - HUMIDITY_HYSTERESIS_PERCENT) {
              affected.push({
                trayKey: loaded.trayKey,
                spoolId: loaded.spool.id,
                spoolName: loaded.spool.filament.name || loaded.spool.filament.material || `Spool #${loaded.spool.id}`,
                material: loaded.spool.filament.material || 'Unknown',
                maxHumidityPercent: limit,
              });
              seenSpoolIds.add(loaded.spool.id);
            }
          } else {
            const limit = typeof config.overrideMaxHumidity === 'number' && Number.isFinite(config.overrideMaxHumidity)
              ? config.overrideMaxHumidity
              : oldSpool.maxHumidityPercent;
            if (rh > limit - HUMIDITY_HYSTERESIS_PERCENT) {
              affected.push({ ...oldSpool, maxHumidityPercent: limit });
              seenSpoolIds.add(oldSpool.spoolId);
            }
          }
        }
      }

      if (affected.length > 0) {
        next.push({
          unitKey,
          printerName: printer.name,
          unitName: unit.name,
          humidityLabel,
          effectiveHumidityPercent: rh,
          affectedSpools: affected,
          timestamp: prevAlert ? prevAlert.timestamp : now,
        });
      }
    }
  }

  const prevKeys = new Set(previous.map((a) => a.unitKey));
  const nextKeys = new Set(next.map((a) => a.unitKey));
  const added = next.filter((a) => !prevKeys.has(a.unitKey));
  const resolved = previous.filter((a) => !nextKeys.has(a.unitKey));
  const contentChanged = alertContentSignature(next) !== alertContentSignature(previous);

  // Persist and broadcast live banner state BEFORE awaiting external notification I/O
  // so concurrent polls and SSE subscribers always see the latest state immediately.
  if (contentChanged) {
    await saveActiveHumidityAlerts(next);
    spoolEvents.emit(HUMIDITY_ALERT_UPDATED, next);
  }

  for (const old of resolved) {
    await dismiss(`${HA_HUMIDITY_NOTIFICATION_PREFIX}${sanitizeUnitId(old.unitKey)}`);
  }

  const cooldownMap = humidityCooldown();
  for (const alert of added) {
    const lastNotifiedAt = cooldownMap.get(alert.unitKey);
    if (lastNotifiedAt !== undefined && now - lastNotifiedAt < HUMIDITY_COOLDOWN_MS) {
      continue;
    }
    cooldownMap.set(alert.unitKey, now);

    const label = alert.printerName === alert.unitName
      ? alert.unitName
      : `${alert.printerName}, ${alert.unitName}`;
    const spoolList = alert.affectedSpools
      .map((s) => `${s.spoolName} (max ${s.maxHumidityPercent}%)`)
      .join(', ');
    await dispatch({
      id: `${HA_HUMIDITY_NOTIFICATION_PREFIX}${sanitizeUnitId(alert.unitKey)}`,
      title: `High Humidity: ${label}`,
      message: `${label} is at ${alert.humidityLabel}. Check desiccant or dry spools: ${spoolList}.`,
      severity: 'warning',
      category: 'high_humidity',
      details: { unitKey: alert.unitKey, humidityLabel: alert.humidityLabel, affectedSpools: alert.affectedSpools },
    });
    await createActivityLog({
      type: 'high_humidity_alert',
      message: `High humidity in ${label} (${alert.humidityLabel}): ${spoolList}`,
      details: { unitKey: alert.unitKey, humidityLabel: alert.humidityLabel },
    });
  }

  return next;
}

function buildActiveTraySpoolMap(spools: Spool[]): Map<string, Spool> {
  const map = new Map<string, Spool>();
  for (const spool of spools) {
    if (spool.archived) continue;
    const raw = spool.extra?.['active_tray'];
    if (!raw || raw === '""' || raw === 'null') continue;
    let cleanId = '';
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'string') cleanId = parsed.trim();
    } catch {
      cleanId = raw.replace(/^"|"$/g, '').trim();
    }
    if (cleanId && !map.has(cleanId)) map.set(cleanId, spool);
  }
  return map;
}

/**
 * Evaluate humidity across all visible real printers and virtual dry boxes in the background.
 * Runs periodically inside UsageTracker so alerts fire even when no browser has the Dashboard open.
 */
export async function checkBackgroundHumidityAlerts(): Promise<ActiveHumidityAlert[]> {
  const config = await getMoistureConfig();
  if (!config.enabled) return [];

  const ha = await HomeAssistantClient.fromConnection();
  if (!ha) return [];
  const spoolmanConnection = await prisma.spoolmanConnection.findFirst();
  if (!spoolmanConnection) return [];

  const [allPrinters, storedVirtualPrinters] = await Promise.all([
    ha.discoverPrinters(),
    getVirtualPrinters(),
  ]);
  const { getHiddenPrinters } = await import('@/app/api/printers/setup/route');
  const printers = filterHiddenPrinters(allPrinters, await getHiddenPrinters());

  let virtualSensorStates: Map<string, HAState> | undefined;
  const linkedSensorIds = [...new Set(
    storedVirtualPrinters.flatMap((vp) => [vp.humidityEntityId, vp.temperatureEntityId].filter((id): id is string => Boolean(id)))
  )];
  if (linkedSensorIds.length > 0) {
    try {
      const states = await ha.getStatesForEntities(linkedSensorIds);
      virtualSensorStates = new Map(states.map((s) => [s.entity_id, s]));
    } catch (err) {
      console.warn('[moisture] Could not read HA sensor states for virtual printers:', err);
    }
  }
  const virtualPrinters = virtualPrintersToHAPrinters(storedVirtualPrinters, virtualSensorStates);
  printers.push(...virtualPrinters);

  const spoolman = new SpoolmanClient(spoolmanConnection.url);
  const spools = await spoolman.getSpools();
  const traySpoolMap = buildActiveTraySpoolMap(spools);
  const virtualWithHumidity = new Set(
    storedVirtualPrinters.filter((vp) => Boolean(vp.humidityEntityId)).map((vp) => `virtual_${vp.id}`)
  );

  const enriched: EnrichedPrinterForMoisture[] = printers.map((printer) => ({
    name: printer.name,
    prefix: printer.prefix,
    ams_units: printer.ams_units.map((ams) => {
      const assignedTrays: Array<{ trayKey: string; spool: Spool }> = [];
      for (const tray of ams.trays) {
        const trayKey = tray.unique_id || tray.entity_id;
        const assigned = (tray.unique_id ? traySpoolMap.get(tray.unique_id) : undefined)
          ?? traySpoolMap.get(tray.entity_id);
        if (assigned) assignedTrays.push({ trayKey, spool: assigned });
      }
      const moisture = evaluateUnitMoisture(ams.environment, assignedTrays, config.overrideMaxHumidity);
      const sensorMissing = printer.is_virtual
        ? virtualWithHumidity.has(printer.prefix) && typeof moisture?.effectiveHumidityPercent !== 'number'
        : typeof moisture?.effectiveHumidityPercent !== 'number';
      return {
        ...ams,
        moisture,
        assignedTrays,
        sensorMissing,
      };
    }),
  }));

  return syncHumidityAlerts(enriched);
}
