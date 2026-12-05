/**
 * AMS / CFS / Virtual Dry-Box moisture intelligence, high-humidity alerts, and
 * `last_dried` date helpers.
 *
 * Evaluates live humidity (exact % from AMS 2 Pro/HT, Creality CFS, or linked
 * HA dry-box sensors, or Bambu classic 1-5 `humidity_index`) against the
 * moisture sensitivity of the spools currently loaded in that unit.
 */
import prisma from '@/lib/db';
import type { HAAMS, HAAMSEnvironment, HAPrinter } from '@/lib/api/homeassistant';
import type { Spool } from '@/lib/api/spoolman';
import { baseMaterialToken } from '@/lib/tray-mismatch';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, HUMIDITY_ALERT_UPDATED } from '@/lib/events';
import { dispatchNotification, dismissPersistentNotification } from '@/lib/notifications';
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
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_MOISTURE_CONFIG };
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_MOISTURE_CONFIG.enabled;
  let overrideMaxHumidity: number | null = null;
  if (obj.overrideMaxHumidity !== null && obj.overrideMaxHumidity !== undefined && obj.overrideMaxHumidity !== '') {
    const n = Number(obj.overrideMaxHumidity);
    if (Number.isFinite(n) && n >= 5 && n <= 95) {
      overrideMaxHumidity = Math.round(n);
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
  return MATERIAL_MAX_HUMIDITY[token] ?? DEFAULT_MAX_HUMIDITY;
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

  let dryingLabel: string | undefined;
  if (env.drying_active) {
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

/**
 * Diff evaluated unit moisture summaries against stored high-humidity alerts,
 * sending notifications on newly wet units and dismissing resolved ones.
 */
export async function syncHumidityAlerts(
  printers: Array<{
    name: string;
    prefix: string;
    ams_units: Array<HAAMS & { moisture?: UnitMoistureSummary | null }>;
  }>
): Promise<ActiveHumidityAlert[]> {
  const config = await getMoistureConfig();
  const previous = await getActiveHumidityAlerts();

  if (!config.enabled) {
    if (previous.length > 0) {
      for (const old of previous) {
        await dismissPersistentNotification(`${HA_HUMIDITY_NOTIFICATION_PREFIX}${sanitizeUnitId(old.unitKey)}`);
      }
      await saveActiveHumidityAlerts([]);
      spoolEvents.emit(HUMIDITY_ALERT_UPDATED, []);
    }
    return [];
  }

  const next: ActiveHumidityAlert[] = [];
  const now = Date.now();
  for (const printer of printers) {
    for (const unit of printer.ams_units) {
      const m = unit.moisture;
      if (!m || m.warnings.length === 0 || typeof m.effectiveHumidityPercent !== 'number') continue;
      next.push({
        unitKey: `${printer.prefix}:${unit.entity_id}`,
        printerName: printer.name,
        unitName: unit.name,
        humidityLabel: m.humidityLabel || `${m.effectiveHumidityPercent}%`,
        effectiveHumidityPercent: m.effectiveHumidityPercent,
        affectedSpools: m.warnings,
        timestamp: now,
      });
    }
  }

  const prevKeys = new Set(previous.map((a) => a.unitKey));
  const nextKeys = new Set(next.map((a) => a.unitKey));
  const added = next.filter((a) => !prevKeys.has(a.unitKey));
  const resolved = previous.filter((a) => !nextKeys.has(a.unitKey));

  for (const alert of added) {
    const label = alert.printerName === alert.unitName
      ? alert.unitName
      : `${alert.printerName}, ${alert.unitName}`;
    const spoolList = alert.affectedSpools
      .map((s) => `${s.spoolName} (max ${s.maxHumidityPercent}%)`)
      .join(', ');
    await dispatchNotification({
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

  for (const old of resolved) {
    await dismissPersistentNotification(`${HA_HUMIDITY_NOTIFICATION_PREFIX}${sanitizeUnitId(old.unitKey)}`);
  }

  if (added.length > 0 || resolved.length > 0 || next.length !== previous.length) {
    await saveActiveHumidityAlerts(next);
    spoolEvents.emit(HUMIDITY_ALERT_UPDATED, next);
  }

  return next;
}

/** Type-narrowing helper for hydrating virtual printer units with moisture evaluation. */
export type EnrichedPrinterForMoisture = Pick<HAPrinter, 'name' | 'prefix'> & {
  ams_units: Array<HAAMS & { moisture?: UnitMoistureSummary | null }>;
};
