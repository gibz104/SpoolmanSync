/**
 * Client-safe moisture & `last_dried` display helpers and shared types.
 * Kept separate from `moisture.ts` so browser components never import Prisma.
 */
import { parseExtraValue, type Spool } from '@/lib/api/spoolman';

export type MoistureLevel = 'dry' | 'moderate' | 'wet';

export interface MoistureAlertConfig {
  /** Send alerts when an AMS/CFS/dry-box exceeds a loaded spool's safe humidity limit. */
  enabled: boolean;
  /** Optional global ceiling (%) overriding per-material defaults (null = use material defaults). */
  overrideMaxHumidity: number | null;
}

export interface SpoolMoistureWarning {
  trayKey: string;
  spoolId: number;
  spoolName: string;
  material: string;
  maxHumidityPercent: number;
}

export interface UnitMoistureSummary {
  level: MoistureLevel;
  /** Human-readable humidity display (e.g. "22%" or "Dry (1/5)"). */
  humidityLabel?: string;
  /** Effective humidity % used for comparisons (exact % or mapped from Bambu 1-5 index). */
  effectiveHumidityPercent?: number;
  /** Temperature display (e.g. "26.4°C" or "78.1°F"). */
  temperatureLabel?: string;
  /** Active drying indicator (AMS 2 Pro / AMS HT). */
  dryingLabel?: string;
  /** Loaded spools whose material humidity threshold is currently exceeded. */
  warnings: SpoolMoistureWarning[];
  /** Concise tooltip/alert reason when `warnings.length > 0`. */
  warningSummary?: string;
}

export interface ActiveHumidityAlert {
  unitKey: string;
  printerName: string;
  unitName: string;
  humidityLabel: string;
  effectiveHumidityPercent: number;
  affectedSpools: SpoolMoistureWarning[];
  timestamp: number;
}

/** Extract ISO timestamp string from Spoolman's `extra.last_dried`, or null if unset/invalid. */
export function parseLastDried(spool: Pick<Spool, 'extra'>): string | null {
  const raw = parseExtraValue(spool.extra?.['last_dried']).trim();
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/** Short human-readable relative label for a `last_dried` ISO timestamp ("Dried today", "Dried 4d ago"). */
export function formatDriedAgo(iso: string | null | undefined, nowMs = Date.now()): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const diffMs = Math.max(0, nowMs - ts);
  const hours = Math.floor(diffMs / (60 * 60 * 1000));
  if (hours < 24) return 'Dried today';
  const days = Math.floor(hours / 24);
  if (days < 30) return `Dried ${days}d ago`;
  const months = Math.floor(days / 30);
  return `Dried ${months}mo ago`;
}
