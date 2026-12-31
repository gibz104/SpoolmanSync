/**
 * The usage tracker: watches every printer's Home Assistant entities and keeps
 * Spoolman's spool weights in step with what each print uses.
 *
 * It is the only thing that deducts usage. Each pass for a printer folds the
 * latest entity states into its print (session.ts), saves that, and writes the
 * difference to Spoolman (ledger.ts). Passes run one at a time, on every change
 * to a watched entity and on a one-minute heartbeat that also retries
 * deductions Spoolman could not take.
 */
import prisma from '@/lib/db';
import { HomeAssistantClient, type HAPrinter } from '@/lib/api/homeassistant';
import { SpoolmanClient, normalizeTag, type Spool } from '@/lib/api/spoolman';
import { createActivityLog } from '@/lib/activity-log';
import { checkAndUpdateAlerts } from '@/lib/alerts';
import {
  clearRunoutWarnings,
  evaluateRunoutRiskWithScope,
  getRunoutConfig,
  reportRunoutWarnings,
} from '@/lib/runout-guard';
import { checkBackgroundHumidityAlerts } from '@/lib/moisture';
import { triggerHATraySensorSync } from '@/lib/ha-tray-sensors';
import { spoolEvents, SPOOL_UPDATED, type SpoolUpdateEvent } from '@/lib/events';
import { filterHiddenPrinters } from '@/lib/hidden-printers';
import { processGlobal } from '@/lib/process-global';
import { isValidTrayUuid } from '@/lib/webhook-helpers';
import { EntitySubscription, type EntityMap } from './entities';
import { watchFor, watchedEntities, type PrinterWatch } from './printers';
import { ABANDON_AFTER_MS, advance, matchesJob, missedPrint, plateMark, type ConfirmedPlate, type Ended, type Job, type Outcome, type PreviousPrint, type SessionState } from './session';
import { assignedSpools, markInterruptedWrites, settle, type SettleResult } from './ledger';
import { removeLegacyEntities } from './legacy-cleanup';

/** Settings key to stop automatic Bambu RFID serial learning during prints (#111). */
export const NEVER_AUTO_LEARN_SERIAL_KEY = 'never_auto_learn_serial';

const HEARTBEAT_MS = 60_000;
const REDISCOVER_MS = 10 * 60_000;
const MOISTURE_CHECK_MS = 5 * 60_000;
const SAVE_EVERY_MS = 30_000;
const SPOOL_CACHE_MS = 5_000;
/**
 * Maximum prior remaining drying time (minutes) that qualifies as a normal cycle finish
 * when transitioning to 0. Higher values (e.g. stopping an 8h cycle at 478m -> 0) indicate
 * a cancelled cycle and must not stamp `last_dried`.
 */
const DRYING_FINISH_MAX_PREV_MINUTES = 15;
/**
 * ha_creality_ws re-reads which CFS slot is feeding only every five minutes
 * unless asked, so a multi-colour print would be charged to whichever slot fed
 * at the last read. Asked this often while a print runs.
 */
const CFS_REFRESH_MS = 15_000;
/** How long an ended print keeps trying to reach Spoolman before it is given up on. */
const GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000;
/** Minimum progress (%) at which session.ts decides whether a Bambu print resumed after power loss. */
const RESUME_MIN_PCT = 5;

/** What the tracker needs from the outside world; replaced in tests. */
export interface TrackerDeps {
  discover: () => Promise<HAPrinter[] | null>;
  spoolman: () => Promise<SpoolmanClient | null>;
  /** Remove what earlier versions' YAML usage tracking left in Home Assistant; returns what was removed. */
  cleanup?: () => Promise<string[]>;
  /** Ask ha_creality_ws to re-read which CFS slot is feeding on these printers' devices (all, if none are known). */
  refreshCfs?: (deviceIds: string[]) => Promise<void>;
  /** Evaluate pre-print filament runout risk once a print's plate/feeding tray is known. */
  runoutCheck?: (watch: PrinterWatch, session: SessionState, spools: Spool[], isCurrent?: () => boolean) => Promise<void>;
  /** Clear any active pre-print runout warning once the print ends. */
  runoutClear?: (prefix: string) => Promise<void>;
  /** Called when an AMS 2 Pro / AMS HT drying cycle finishes (remaining time counts down to 0). */
  onDryingFinished?: (printerName: string, amsName: string, trayKeys: string[], trayEntityIds?: Array<string | null>, zoneLabel?: string) => Promise<void>;
  /** Periodic background humidity evaluation for AMS/CFS/dry-box alerts when no dashboard is open. */
  checkMoisture?: () => Promise<void>;
  /** Called each time the Home Assistant WebSocket connects or reconnects (e.g. after an HA restart). */
  onConnected?: () => void;
  /** Called after printer discovery completes so dependent features (e.g. HA tray sensors) stay in sync. */
  onRediscover?: () => void;
  source: (onChange: (touched: string[]) => void, onStatus: (connected: boolean, detail?: string) => void) => {
    states: EntityMap;
    readonly connected: boolean;
    watch(entityIds: string[]): void;
    start(): void;
    stop(): void;
  };
  now: () => number;
}

interface Open {
  id: string;
  state: SessionState;
  saved: string;
  savedAt: number;
  /** `milestones` of the saved state. */
  savedMilestones: string;
  /** Fingerprints of runout checks already performed for this session. */
  runoutCheckedKeys: Set<string>;
  /** `(spoolId:normalizedSerial)` keys already attempted/checked during this print session. */
  serialCheckedKeys: Set<string>;
}

/**
 * What a restart must not lose, saved as soon as it changes. Usage and progress
 * are re-read from Home Assistant after a restart, but not that the print
 * reached RUNNING before an outage it ended during, or where it began printing.
 */
const milestones = (s: SessionState) =>
  JSON.stringify([
    s.runningSince, s.plate, s.job, s.jobNames, s.resumedFrom, s.printingFrom,
    s.restarted, s.lastJob, s.outage, s.dip, s.jump, s.skipped,
    s.lastTray, Object.keys(s.used).sort(),
  ]);

export interface TrackerStatus {
  connected: boolean;
  detail: string | null;
  printers: { prefix: string; name: string; printing: boolean }[];
}

interface DryingTrackerState {
  minutes: number;
  isHourUnit: boolean;
  /** True if any non-integer hour value has been observed in the current cycle. */
  sawFractionalHour: boolean;
  /**
   * True when an `h`-unit sensor was observed stepping down through whole integer
   * hours (e.g. >1h -> 1h) without fractional readings in the current cycle, so a
   * final 1h (60m) -> 0 transition is recognized as a normal completion rather than
   * a cancelled cycle.
   */
  integerHourCountdown: boolean;
}

export class UsageTracker {
  private watches = new Map<string, PrinterWatch>();
  private byEntity = new Map<string, string[]>();
  private open = new Map<string, Open>();
  private previous = new Map<string, PreviousPrint | null>();
  private source: ReturnType<TrackerDeps['source']>;
  private dirty = new Set<string>();
  private scheduled: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  private runoutChains = new Map<string, Promise<void>>();
  private timers: NodeJS.Timeout[] = [];
  private spoolCache: { at: number; spools: Spool[] } | null = null;
  /** Last observed drying remaining state per AMS drying entity_id (for detecting finish near 0). */
  private dryingRemaining = new Map<string, DryingTrackerState>();
  private moistureChecking = false;
  private alertsAt = 0;
  private spoolmanDownUntil = 0;
  private stopped = false;
  private detail: string | null = 'starting';
  /** Printers to check, once their state is known, for a print that ran while the tracker was not connected. */
  private unchecked = new Set<string>();

  constructor(private readonly deps: TrackerDeps) {
    this.source = deps.source(
      touched => this.changed(touched),
      (connected, detail) => {
        this.detail = connected ? null : detail ?? 'disconnected';
        if (!connected) {
          this.dryingRemaining.clear();
          return;
        }
        this.unchecked = new Set(this.watches.keys());
        void this.rediscover();
        void this.removeLeftovers();
        this.deps.onConnected?.();
      },
    );
  }

  async start(): Promise<void> {
    for (const sessionId of await markInterruptedWrites()) {
      await this.addAttention(sessionId, ['SpoolmanSync stopped while writing a deduction for this print; check the spool\'s weight in Spoolman.']);
    }
    for (const row of await prisma.printSession.findMany({ where: { endedAt: null } })) {
      const state: SessionState = JSON.parse(row.state);
      this.open.set(row.printer, {
        id: row.id,
        state,
        saved: row.state,
        savedAt: this.deps.now(),
        savedMilestones: milestones(state),
        runoutCheckedKeys: new Set(),
        serialCheckedKeys: new Set(),
      });
    }
    await this.rediscover();
    this.source.start();
    this.timers.push(setInterval(() => this.heartbeat(), HEARTBEAT_MS));
    this.timers.push(setInterval(() => this.pollCfs(), CFS_REFRESH_MS));
    this.timers.push(setInterval(() => void this.rediscover(), REDISCOVER_MS));
    this.timers.push(setInterval(() => this.pollMoisture(), MOISTURE_CHECK_MS));
    for (const t of this.timers) t.unref?.();
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    if (this.scheduled) clearTimeout(this.scheduled);
    this.source.stop();
  }

  /**
   * Stop for good, as the process is about to exit: fold in what Home
   * Assistant has already reported (a change still waiting out the debounce,
   * passes queued or running, and the Spoolman writes in them) while still
   * connected, since a pass does nothing once the connection is closed. Then
   * save every open print where it is, not where the last throttled save
   * left it.
   */
  async shutdown(): Promise<void> {
    if (this.scheduled) clearTimeout(this.scheduled);
    this.scheduled = null;
    await this.flush();
    this.stop();
    await this.chain;
    for (const open of this.open.values()) {
      await this.save(open, true).catch(err => console.error('[usage] Could not save a print on shutdown:', err));
    }
  }

  /** Connect to Home Assistant again, as the stored connection now says. */
  reconnect(): void {
    if (this.stopped) return;
    this.source.stop();
    this.source.start();
  }

  status(): TrackerStatus {
    return {
      connected: this.source.connected,
      detail: this.detail,
      printers: [...this.watches.values()].map(w => ({ prefix: w.prefix, name: w.name, printing: this.open.has(w.prefix) })),
    };
  }

  /** Each connect follows a Home Assistant start, which is when old YAML entities become orphans. */
  private async removeLeftovers(): Promise<void> {
    try {
      const removed = await this.deps.cleanup?.() ?? [];
      if (removed.length === 0) return;
      await createActivityLog({
        type: 'ha_cleanup',
        message: `Removed ${removed.length} entities left in Home Assistant by SpoolmanSync's old usage tracking: ${removed.join(', ')}`,
        details: { removed },
      });
    } catch (err) {
      console.warn('[usage] Could not remove leftover Home Assistant entities:', err);
    }
  }

  /** Re-read which printers exist and which entities to watch. */
  async rediscover(): Promise<void> {
    try {
      const printers = await this.deps.discover();
      if (!printers) return;
      this.watches = new Map(printers.map(watchFor).filter((w): w is PrinterWatch => w !== null).map(w => [w.prefix, w]));
      this.byEntity = new Map();
      const watchedDrying = new Set<string>();
      for (const w of this.watches.values()) {
        for (const id of watchedEntities([w])) this.byEntity.set(id, [...(this.byEntity.get(id) ?? []), w.prefix]);
        for (const dry of w.amsDrying ?? []) watchedDrying.add(dry.entityId);
      }
      for (const entityId of this.dryingRemaining.keys()) {
        if (!watchedDrying.has(entityId)) this.dryingRemaining.delete(entityId);
      }
      this.source.watch(watchedEntities([...this.watches.values()]));
      this.deps.onRediscover?.();
    } catch (err) {
      console.warn('[usage] Could not discover printers:', err instanceof Error ? err.message : err);
    }
  }

  /** Run the passes for these entities' printers (soon, coalescing bursts). */
  changed(touched: string[]): void {
    if (this.stopped) return;
    for (const id of touched) for (const prefix of this.byEntity.get(id) ?? []) this.dirty.add(prefix);
    if (this.dirty.size === 0 || this.scheduled) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = null;
      void this.flush();
    }, 250);
  }

  heartbeat(): Promise<void> {
    for (const prefix of this.watches.keys()) this.dirty.add(prefix);
    return this.flush(true);
  }

  /** Re-read the feeding CFS slot of every Creality printer printing now. */
  pollCfs(): void {
    if (!this.source.connected) return;
    const printing = [...this.open.keys()].map(prefix => this.watches.get(prefix)).filter(w => w?.brand === 'creality');
    if (printing.length > 0) this.refreshCfs(printing as PrinterWatch[]);
  }

  /** Run background humidity evaluation when connected (fire-and-forget, non-overlapping). */
  pollMoisture(): void {
    if (this.stopped || !this.source.connected || !this.deps.checkMoisture || this.moistureChecking) return;
    this.moistureChecking = true;
    void this.deps.checkMoisture()
      .catch(err => console.warn('[usage] Background humidity check failed:', err instanceof Error ? err.message : err))
      .finally(() => { this.moistureChecking = false; });
  }

  /** Wait for all queued background runout checks/clears to settle (for tests). */
  async drainRunout(): Promise<void> {
    await Promise.all([...this.runoutChains.values()]);
  }

  private refreshCfs(watches: PrinterWatch[]): void {
    if (this.stopped) return;
    const ids = watches.map(w => w.deviceId).filter((id): id is string => !!id);
    this.deps.refreshCfs?.(ids.length === watches.length ? ids : [])
      .catch(err => console.warn('[usage] Could not refresh the CFS slots:', err instanceof Error ? err.message : err));
  }

  /** Every pass queued so far, one at a time. */
  flush(retryEnded = false): Promise<void> {
    if (this.stopped) return this.chain;
    this.chain = this.chain.then(async () => {
      const prefixes = [...this.dirty];
      this.dirty.clear();
      for (const prefix of prefixes) {
        try {
          await this.pass(prefix);
        } catch (err) {
          console.error(`[usage] Pass for ${prefix} failed:`, err);
        }
      }
      if (retryEnded) await this.settleEnded().catch(err => console.error('[usage] Retrying deductions failed:', err));
    });
    return this.chain;
  }

  private async pass(prefix: string): Promise<void> {
    const watch = this.watches.get(prefix);
    if (!watch || !this.source.connected) return;
    this.checkAmsDrying(watch);
    const cur = this.open.get(prefix) ?? null;
    const step = advance(watch, this.source.states, cur?.state ?? null, await this.previousFor(prefix), this.deps.now());

    if (step.ended && cur) {
      this.open.delete(prefix);
      await this.end(watch, cur.id, step.ended, cur.serialCheckedKeys);
    }
    if (!step.session && !cur && this.unchecked.has(prefix)) {
      const missed = missedPrint(watch, this.source.states, await this.previousFor(prefix));
      if (missed !== undefined) this.unchecked.delete(prefix);
      if (missed) await this.recordMissed(watch, missed);
    }
    if (!step.session) return;
    if (step.started && watch.brand === 'creality') this.refreshCfs([watch]);

    let open = step.started ? null : this.open.get(prefix);
    if (!open) {
      const state = JSON.stringify(step.session);
      const row = await prisma.printSession.create({
        data: {
          printer: prefix,
          name: step.session.job.name ?? step.session.job.file,
          startedAt: new Date(step.session.startedAt),
          state,
        },
      });
      open = {
        id: row.id,
        state: step.session,
        saved: state,
        savedAt: this.deps.now(),
        savedMilestones: milestones(step.session),
        runoutCheckedKeys: new Set(),
        serialCheckedKeys: new Set(),
      };
      this.open.set(prefix, open);
      await createActivityLog({
        type: 'print_started',
        message: `${step.session.sawStart ? 'Print started' : 'Print found already under way'}${row.name ? `: "${row.name}"` : ''} on ${watch.name}`,
        details: { printer: prefix, sessionId: row.id },
      });
    } else {
      open.state = step.session;
      await this.save(open);
    }
    const outcome = await this.settle(watch, open.id, step.session.used, false, open.serialCheckedKeys);
    if (outcome?.notes.length) await this.addAttention(open.id, outcome.notes);
    this.maybeCheckRunout(watch, open, await this.previousFor(prefix));
  }

  /** Watch AMS 2 Pro / AMS HT / AMS 3H drying-time sensors and stamp `last_dried` when a cycle finishes near 0. */
  private checkAmsDrying(watch: PrinterWatch): void {
    if (!watch.amsDrying || watch.amsDrying.length === 0) return;

    const unitCounts = new Map<string, number>();
    for (const dry of watch.amsDrying) {
      const unitKey = `${dry.amsName}:${dry.trayKeys.join(',')}`;
      unitCounts.set(unitKey, (unitCounts.get(unitKey) ?? 0) + 1);
    }

    const finishedByUnit = new Map<string, {
      amsName: string;
      trayKeys: string[];
      zones: string[];
      multiZone: boolean;
    }>();
    const seenIndexByUnit = new Map<string, number>();

    for (const dry of watch.amsDrying) {
      const unitKey = `${dry.amsName}:${dry.trayKeys.join(',')}`;
      const indexInUnit = seenIndexByUnit.get(unitKey) ?? 0;
      seenIndexByUnit.set(unitKey, indexInUnit + 1);

      const st = this.source.states.get(dry.entityId);
      const reading = parseDryingReading(st);
      if (reading === null) {
        this.dryingRemaining.delete(dry.entityId);
        continue;
      }

      const { minutes: val, raw, isHourUnit } = reading;
      const prev = this.dryingRemaining.get(dry.entityId);
      const finishedNormally =
        prev !== undefined &&
        val === 0 &&
        (
          (prev.minutes > 0 && prev.minutes <= DRYING_FINISH_MAX_PREV_MINUTES) ||
          (isHourUnit && prev.isHourUnit && prev.minutes === 60 && prev.integerHourCountdown)
        );

      let sawFractionalHour = false;
      let integerHourCountdown = false;
      if (val > 0 && isHourUnit) {
        const isWholeHour = Number.isInteger(raw);
        if (!prev || !prev.isHourUnit || prev.minutes === 0 || val > prev.minutes) {
          sawFractionalHour = !isWholeHour;
          integerHourCountdown = false;
        } else if (val === prev.minutes) {
          sawFractionalHour = prev.sawFractionalHour || !isWholeHour;
          integerHourCountdown = sawFractionalHour ? false : prev.integerHourCountdown;
        } else {
          sawFractionalHour = prev.sawFractionalHour || !isWholeHour;
          integerHourCountdown = !sawFractionalHour;
        }
      }
      this.dryingRemaining.set(dry.entityId, {
        minutes: val,
        isHourUnit,
        sawFractionalHour,
        integerHourCountdown,
      });

      if (finishedNormally && this.deps.onDryingFinished) {
        const multiZone = (unitCounts.get(unitKey) ?? 1) > 1;
        const unit = finishedByUnit.get(unitKey) ?? {
          amsName: dry.amsName,
          trayKeys: dry.trayKeys,
          zones: [],
          multiZone,
        };
        if (multiZone) {
          const label = extractDryingZoneLabel(dry.entityId, st, indexInUnit);
          if (!unit.zones.includes(label)) unit.zones.push(label);
        }
        finishedByUnit.set(unitKey, unit);
      }
    }

    if (!this.deps.onDryingFinished) return;
    for (const unit of finishedByUnit.values()) {
      const trayEntityIds = unit.trayKeys.map((k) => watch.trays.find((t) => t.key === k)?.entityId ?? null);
      const zoneLabel = unit.multiZone && unit.zones.length > 0 ? unit.zones.join(', ') : undefined;
      const call = zoneLabel
        ? this.deps.onDryingFinished(watch.name, unit.amsName, unit.trayKeys, trayEntityIds, zoneLabel)
        : this.deps.onDryingFinished(watch.name, unit.amsName, unit.trayKeys, trayEntityIds);
      const logUnit = zoneLabel ? `${unit.amsName} (${zoneLabel})` : unit.amsName;
      void call.catch((err) => console.warn(`[usage] Failed to record drying finish for ${watch.name} ${logUnit}:`, err));
    }
  }

  /** Serialize runout checks and clears per printer without blocking the usage pass chain. */
  private enqueueRunout(prefix: string, label: string, task: () => Promise<void>): void {
    const prev = this.runoutChains.get(prefix) ?? Promise.resolve();
    const next = prev
      .then(task, task)
      .catch((err) => console.warn(`[usage] ${label} for ${prefix} failed:`, err));
    this.runoutChains.set(prefix, next);
  }

  /** Fetch spools directly for background runout checks so `this.spoolCache` stays isolated to `this.chain`. */
  private async fetchSpoolsForRunout(): Promise<Spool[]> {
    const spoolman = await this.deps.spoolman();
    if (!spoolman) return [];
    return spoolman.getSpools();
  }

  /** Run the pre-print runout guard when a print's plate or active tray becomes known. */
  private maybeCheckRunout(watch: PrinterWatch, open: Open, previous: PreviousPrint | null): void {
    if (!this.deps.runoutCheck) return;
    let key: string | null = null;
    if (watch.brand === 'bambu_lab') {
      const plate = open.state.plate;
      // Gate on fresh plate or running print so stale previous-print weights during
      // `prepare` never trigger false urgent alerts.
      if (plate && plate.grams > 0 && (plate.fresh || open.state.runningSince !== null)) {
        // Defer while an unfinished same-job print could still resolve as a power-loss
        // resume (resumedFrom stays undefined until progress settles >= 5% after running),
        // so no false urgent push notification fires before remaining share is known.
        const mayBeResume = Boolean(
          watch.progress
          && open.state.resumedFrom === undefined
          && previous
          && previous.outcome !== 'finished'
          && previous.outcome !== 'missed'
          && previous.progress >= RESUME_MIN_PCT
          && matchesJob(open.state.job, previous.job, previous.jobNames)
        );
        if (mayBeResume) return;

        const mark = plateMark(plate.grams, plate.trays);
        const resumed = open.state.resumedFrom ?? 0;
        // When the slicer gave a per-tray split, the check depends on the plate and
        // resumedFrom (so tray switches mid-print never fire duplicate alerts, while
        // resolving resumedFrom re-evaluates and clears any stale warning). Include
        // lastTray only when there is no per-tray split (e.g. AMS 3H / AMS 3P).
        key = plate.trays && Object.keys(plate.trays).length > 0
          ? `bambu:${mark}:${resumed}`
          : `bambu:${mark}:${resumed}:${open.state.lastTray ?? ''}`;
      }
    } else if (watch.brand === 'creality') {
      if (open.state.lastTray) key = `creality:${open.state.lastTray}`;
      else if (watch.trays.length === 1) key = `creality:${watch.trays[0].key}`;
      else if (watch.trays.length > 1) key = 'creality:unknown';
    }
    if (!key || open.runoutCheckedKeys.has(key)) return;
    open.runoutCheckedKeys.add(key);

    const sessionId = open.id;
    const snapshot = structuredClone(open.state);
    const isCurrent = () => !this.stopped && this.open.get(watch.prefix)?.id === sessionId;

    this.enqueueRunout(watch.prefix, 'Runout check', async () => {
      if (!isCurrent()) return;
      const spools = await this.fetchSpoolsForRunout();
      if (!isCurrent()) return;
      await this.deps.runoutCheck?.(watch, snapshot, spools, isCurrent);
    });
  }

  /** Save a print's state; progress alone at most every SAVE_EVERY_MS, unless `force`d. */
  private async save(open: Open, force = false): Promise<void> {
    const state = JSON.stringify(open.state);
    const marks = milestones(open.state);
    if (state === open.saved || (!force && marks === open.savedMilestones && this.deps.now() - open.savedAt < SAVE_EVERY_MS)) return;
    await prisma.printSession.update({
      where: { id: open.id },
      data: { state, name: open.state.job.name ?? open.state.job.file },
    });
    open.saved = state;
    open.savedAt = this.deps.now();
    open.savedMilestones = marks;
  }

  private async end(watch: PrinterWatch, id: string, ended: Ended, serialCheckedKeys?: Set<string>): Promise<void> {
    const prior = await this.previousFor(watch.prefix);
    const endedAt = this.deps.now();
    const baseState: SessionState = { ...ended.state, used: ended.used };
    const nextPrev = previousPrint(baseState, ended.outcome, endedAt, prior?.confirmedPlate ?? null);
    const state: SessionState = { ...baseState, confirmedPlate: nextPrev.confirmedPlate };
    await prisma.printSession.update({
      where: { id },
      data: {
        endedAt: new Date(endedAt),
        outcome: ended.outcome,
        name: state.job.name ?? state.job.file,
        state: JSON.stringify(state),
      },
    });
    if (ended.attention) await this.addAttention(id, [ended.attention]);
    this.previous.set(watch.prefix, nextPrev);
    if (this.deps.runoutClear) {
      const clear = this.deps.runoutClear;
      this.enqueueRunout(watch.prefix, 'Runout clear', () => clear(watch.prefix));
    }
    await this.finish(watch, id, ended.used, endedAt, serialCheckedKeys);
  }

  /** A print that ran while SpoolmanSync was not watching: what it used is unknown, so it is only recorded. */
  private async recordMissed(watch: PrinterWatch, job: Job): Promise<void> {
    const now = new Date(this.deps.now());
    const state: SessionState = {
      startedAt: now.getTime(), job, statusAt: now.getTime(), runningSince: null, progress: 100, plate: null,
      confirmedPlate: null, counter: null, counterAt: null, restarted: false, used: {}, lastTray: null,
      idleSince: null, seenAt: now.getTime(),
    };
    const row = await prisma.printSession.create({
      data: { printer: watch.prefix, name: job.name ?? job.file, startedAt: now, endedAt: now, outcome: 'missed', settled: true, state: JSON.stringify(state) },
    });
    this.previous.set(watch.prefix, previousPrint(state, 'missed', now.getTime(), null));
    await this.addAttention(row.id, ['This print finished while SpoolmanSync was not following the printer, so nothing was deducted for it; deduct it in Spoolman.']);
  }

  /** Write an ended print's final amounts; once complete, record it and stop retrying. */
  private async finish(
    watch: PrinterWatch | undefined,
    id: string,
    used: Record<string, number>,
    endedAt: number,
    serialCheckedKeys?: Set<string>,
  ): Promise<void> {
    const outcome = watch ? await this.settle(watch, id, used, true, serialCheckedKeys) : null;
    if (outcome?.notes.length) await this.addAttention(id, outcome.notes);
    const gaveUp = this.deps.now() - endedAt > GIVE_UP_AFTER_MS;
    if (!outcome?.complete && !gaveUp) return;
    if (!outcome?.complete) await this.addAttention(id, ['Spoolman could not be reached for a day, so this print\'s remaining usage was not deducted.']);

    const session = await prisma.printSession.update({ where: { id }, data: { settled: true }, include: { deductions: true } });
    if (session.deductions.length === 0 && !session.attention) {
      // The log said it started, so it says why nothing was deducted.
      const stoppedPreparing = (JSON.parse(session.state) as SessionState).printingFrom === null;
      await createActivityLog({
        type: 'print_ended',
        message: `Nothing deducted for ${session.name ? `"${session.name}"` : 'a print'} on ${watch?.name ?? session.printer}: `
          + (stoppedPreparing ? 'it stopped before the printer began printing.' : 'it ended without using any filament.'),
        details: { printer: session.printer, outcome: session.outcome },
      });
      // One stopped while the printer prepared stays in Recent Prints, showing the
      // stop was seen; a reprint of the job that writes no plate weight needs it too.
      if (!stoppedPreparing) await prisma.printSession.delete({ where: { id } });
      return;
    }
    const bySpool = new Map<number, { grams: number; trayKey: string }>();
    for (const d of session.deductions) {
      bySpool.set(d.spoolId, { grams: (bySpool.get(d.spoolId)?.grams ?? 0) + d.grams, trayKey: d.trayKey });
    }
    const spools = await this.spools().catch(() => [] as Spool[]);
    for (const [spoolId, { grams, trayKey }] of bySpool) {
      if (grams < 0.005) continue;
      const spool = spools.find(s => s.id === spoolId);
      const tray = watch?.trays.find(t => t.key === trayKey);
      const label = tray?.label ?? trayKey;
      // Once per spool per print, as the dashboard's toast expects.
      const event: SpoolUpdateEvent = {
        type: 'usage', spoolId, spoolName: spool?.filament.name, deducted: Math.round(grams * 100) / 100,
        newWeight: spool?.remaining_weight, trayId: tray?.entityId ?? trayKey, timestamp: this.deps.now(),
      };
      spoolEvents.emit(SPOOL_UPDATED, event);
      await createActivityLog({
        type: 'spool_usage',
        message: `Deducted ${grams.toFixed(2)}g from spool #${spoolId}${spool ? ` (${spool.filament.name})` : ''}`
          + ` for ${session.name ? `"${session.name}"` : 'a print'} on ${watch?.name ?? session.printer} (${label})`,
        details: { spoolId, usedWeight: Math.round(grams * 100) / 100, trayId: trayKey, printer: session.printer, sessionId: id, outcome: session.outcome },
      });
    }
    this.checkAlerts(true);
  }

  /** Retry ended prints whose deductions are not all written yet. */
  private async settleEnded(): Promise<void> {
    // A print on a printer no longer watched (removed from SpoolmanSync) can never end.
    for (const [prefix, open] of this.open) {
      if (this.watches.has(prefix) || this.deps.now() - open.savedAt < ABANDON_AFTER_MS) continue;
      this.open.delete(prefix);
      await prisma.printSession.update({
        where: { id: open.id },
        data: { endedAt: new Date(this.deps.now()), outcome: 'abandoned', settled: true },
      });
      if (this.deps.runoutClear) {
        const clear = this.deps.runoutClear;
        this.enqueueRunout(prefix, 'Runout clear', () => clear(prefix));
      }
    }
    for (const row of await prisma.printSession.findMany({ where: { settled: false, endedAt: { not: null } } })) {
      const state: SessionState = JSON.parse(row.state);
      await this.finish(this.watches.get(row.printer), row.id, state.used, row.endedAt!.getTime());
    }
  }

  private async settle(
    watch: PrinterWatch,
    sessionId: string,
    used: Record<string, number>,
    final: boolean,
    serialCheckedKeys?: Set<string>,
  ): Promise<SettleResult | null> {
    if (this.deps.now() < this.spoolmanDownUntil) return null;
    const spoolman = await this.deps.spoolman();
    if (!spoolman) return null;
    const result = await settle({
      sessionId,
      unit: watch.brand === 'creality' ? 'cm' : 'g',
      used,
      final,
      label: key => watch.trays.find(t => t.key === key)?.label ?? key,
      entityId: key => watch.trays.find(t => t.key === key)?.entityId ?? null,
    }, { spoolman, spools: () => this.spools(spoolman, final) });
    // Spoolman is down: what is owed stays owed, and is written once it is back.
    if (result.retry) this.spoolmanDownUntil = this.deps.now() + 30_000;

    if (result.written.length > 0) {
      this.spoolCache = null;
      for (const w of result.written) {
        const tray = watch.trays.find(t => t.key === w.trayKey);
        if (watch.brand === 'bambu_lab' && w.grams > 0) {
          await this.learnSerial(spoolman, sessionId, w.spool, tray?.entityId ?? null, serialCheckedKeys);
        }
      }
      this.checkAlerts(false);
    }
    return result;
  }

  /**
   * Store the Bambu spool serial (tray_uuid) on a spool that was just billed from
   * that tray, so it is auto-assigned when reinserted. Bambu only: Creality has
   * no per-spool serial (see src/lib/creality.ts).
   *
   * Never steals a serial another spool already holds, and never overwrites a
   * different serial already on this spool (#111).
   */
  private async learnSerial(
    spoolman: SpoolmanClient,
    sessionId: string,
    spool: Spool,
    entityId: string | null,
    serialCheckedKeys?: Set<string>,
  ): Promise<void> {
    const serial = entityId ? this.source.states.get(entityId)?.attributes.tray_uuid : undefined;
    if (typeof serial !== 'string' || !isValidTrayUuid(serial)) return;
    const target = normalizeTag(serial);
    const existingTag = normalizeTag(spool.extra?.tag);
    if (existingTag === target) return;

    const disabled = await prisma.settings.findUnique({ where: { key: NEVER_AUTO_LEARN_SERIAL_KEY } });
    if (disabled?.value === 'true') return;

    const key = `${spool.id}:${target}`;
    if (serialCheckedKeys?.has(key)) return;
    serialCheckedKeys?.add(key);

    const labelFor = (s: Spool) => s.filament.name || s.filament.material || 'unnamed';
    const spoolLabel = labelFor(spool);

    try {
      if (existingTag !== '') {
        await this.addAttention(
          sessionId,
          [`Skipped storing Bambu serial on spool #${spool.id} (${spoolLabel}) because it already has a different serial. Check that the right spool is assigned to this tray.`],
          { spoolId: spool.id, trayUuid: serial, reason: 'spool_already_has_serial' },
        );
        return;
      }

      const saved = await spoolman.addSpoolTag(spool.id, serial);
      if (!saved) {
        const spools = await this.spools(spoolman, true).catch(() => [] as Spool[]);
        const holder = spools.find(s => s.id !== spool.id && normalizeTag(s.extra?.tag) === target);
        const note = holder
          ? `Skipped storing Bambu serial on spool #${spool.id} (${spoolLabel}) because spool #${holder.id} (${labelFor(holder)}) already has this serial. Check that the right spool is assigned to this tray.`
          : `Skipped storing Bambu serial on spool #${spool.id} (${spoolLabel}) because this serial or spool already has a tag stored. Check that the right spool is assigned to this tray.`;
        await this.addAttention(sessionId, [note], {
          spoolId: spool.id,
          ...(holder ? { holderSpoolId: holder.id } : {}),
          trayUuid: serial,
          reason: holder ? 'serial_already_assigned' : 'tag_conflict',
        });
        return;
      }

      this.spoolCache = null;
      await createActivityLog({
        type: 'tag_stored',
        message: `Stored spool serial on spool #${spool.id} (${spoolLabel})`,
        details: { spoolId: spool.id, trayUuid: serial },
      });
    } catch (err) {
      serialCheckedKeys?.delete(key);
      console.warn(`[usage] Could not store the serial on spool #${spool.id}:`, err);
    }
  }

  /** Spoolman's spools, cached briefly; `fresh` for a print's final amounts, which must see the latest assignments. Only called inside `this.chain`. */
  private async spools(client?: SpoolmanClient, fresh = false): Promise<Spool[]> {
    if (!fresh && this.spoolCache && this.deps.now() - this.spoolCache.at < SPOOL_CACHE_MS) return this.spoolCache.spools;
    const spoolman = client ?? await this.deps.spoolman();
    if (!spoolman) return [];
    const spools = await spoolman.getSpools();
    this.spoolCache = { at: this.deps.now(), spools };
    return spools;
  }

  private checkAlerts(now: boolean): void {
    if (!now && this.deps.now() - this.alertsAt < 60_000) return;
    this.alertsAt = this.deps.now();
    checkAndUpdateAlerts().catch(err => console.error('Alert check failed:', err));
  }

  private async previousFor(prefix: string): Promise<PreviousPrint | null> {
    if (!this.previous.has(prefix)) {
      const rows = await prisma.printSession.findMany({
        where: { printer: prefix, endedAt: { not: null } },
        orderBy: { endedAt: 'desc' },
        take: 20,
      });
      if (rows.length === 0) {
        this.previous.set(prefix, null);
      } else {
        // Replay oldest -> newest from the newest row that carries a persisted
        // confirmedPlate snapshot or missed outcome (falling back to replaying
        // the fetched window for legacy pre-v2.4.3 rows) so cold-start recovery
        // matches live in-memory state across any number of reprints.
        const parsedStates = rows.map(r => JSON.parse(r.state) as SessionState);
        let start = rows.length - 1;
        for (let i = 0; i < rows.length; i++) {
          if (rows[i].outcome === 'missed' || parsedStates[i].confirmedPlate !== undefined) {
            start = i;
            break;
          }
        }
        let prev: PreviousPrint | null = null;
        for (let i = start; i >= 0; i--) {
          const r = rows[i];
          const st = parsedStates[i];
          const seed = i === start && st.confirmedPlate !== undefined ? st.confirmedPlate : (prev?.confirmedPlate ?? null);
          prev = previousPrint(
            st,
            r.outcome as Outcome | null,
            r.endedAt!.getTime(),
            seed,
          );
        }
        this.previous.set(prefix, prev);
      }
    }
    return this.previous.get(prefix) ?? null;
  }

  /** Record things the user should check about a print, and put them in the activity log once. */
  private async addAttention(sessionId: string, notes: string[], extraDetails?: Record<string, unknown>): Promise<void> {
    const row = await prisma.printSession.findUnique({ where: { id: sessionId } });
    if (!row) return;
    const fresh = notes.filter(n => !(row.attention ?? '').includes(n));
    if (fresh.length === 0) return;
    await prisma.printSession.update({ where: { id: sessionId }, data: { attention: [row.attention, ...fresh].filter(Boolean).join(' ') } });
    const printer = this.watches.get(row.printer)?.name ?? row.printer;
    for (const note of fresh) {
      await createActivityLog({
        type: 'usage_attention',
        message: `${printer}${row.name ? ` ("${row.name}")` : ''}: ${note}`,
        details: { printer: row.printer, sessionId, ...extraDetails },
      });
    }
  }
}

function extractDryingZoneLabel(
  entityId: string,
  st: { attributes?: Record<string, unknown> } | undefined,
  fallbackIndex: number
): string {
  const fromId = entityId.match(/(?:^|[._])zone_?(\d+)(?:_|$)/i);
  if (fromId) return `Zone ${fromId[1]}`;
  const friendly = typeof st?.attributes?.friendly_name === 'string' ? st.attributes.friendly_name : '';
  const fromFriendly = friendly.match(/\bzone\s*(\d+)\b/i);
  if (fromFriendly) return `Zone ${fromFriendly[1]}`;
  return `Zone ${fallbackIndex + 1}`;
}

function parseDryingReading(
  st: { state: string; attributes?: Record<string, unknown> } | undefined
): { minutes: number; raw: number; isHourUnit: boolean } | null {
  if (!st) return null;
  const rawState = st.state.trim().toLowerCase();
  if (!rawState || rawState === 'unavailable' || rawState === 'unknown') return null;
  const raw = Number(rawState);
  if (!Number.isFinite(raw) || raw < 0) return null;
  const unit = typeof st.attributes?.unit_of_measurement === 'string'
    ? st.attributes.unit_of_measurement.trim().toLowerCase()
    : '';
  if (unit === 'h' || unit === 'hr' || unit === 'hrs' || unit === 'hour' || unit === 'hours') {
    return { minutes: raw * 60, raw, isHourUnit: true };
  }
  if (unit === 's' || unit === 'sec' || unit === 'secs' || unit === 'second' || unit === 'seconds') {
    return { minutes: raw / 60, raw, isHourUnit: false };
  }
  return { minutes: raw, raw, isHourUnit: false };
}

/** Convert an HA drying remaining-time entity state into minutes, returning null when unavailable or invalid. */
export function parseDryingRemainingMinutes(
  st: { state: string; attributes?: Record<string, unknown> } | undefined
): number | null {
  return parseDryingReading(st)?.minutes ?? null;
}

/** Runout evaluation & reconciliation handler wired into the production UsageTracker. */
export async function runRunoutCheck(
  watch: PrinterWatch,
  session: SessionState,
  spools: Spool[],
  isCurrent?: () => boolean
): Promise<void> {
  const config = await getRunoutConfig();
  if (isCurrent && !isCurrent()) return;
  const { scope, warnings } = evaluateRunoutRiskWithScope(watch, session, spools, config);
  if (scope.kind === 'none') return;
  if (isCurrent && !isCurrent()) return;
  if (scope.kind === 'tray') {
    await reportRunoutWarnings(watch.prefix, warnings, { trayKey: scope.trayKey });
    return;
  }
  await reportRunoutWarnings(watch.prefix, warnings);
}

/** Stamp `extra.last_dried` on all active spools loaded in an AMS that finished drying. */
export async function recordAmsDryingFinished(
  spoolman: SpoolmanClient,
  printerName: string,
  amsName: string,
  trayKeys: string[],
  trayEntityIds: Array<string | null> = [],
  zoneLabel?: string
): Promise<number[]> {
  const spools = (await spoolman.getSpools()).filter((s) => !s.archived);
  const matched = new Map<number, Spool>();
  for (let i = 0; i < trayKeys.length; i++) {
    const key = trayKeys[i];
    const entityId = trayEntityIds[i] ?? null;
    for (const spool of assignedSpools(spools, key, entityId)) {
      matched.set(spool.id, spool);
    }
  }
  if (matched.size === 0) return [];

  await spoolman.ensureLastDriedFieldExist();
  const driedAt = new Date().toISOString();
  const stamped: number[] = [];
  const unitLabel = zoneLabel ? `${amsName} (${zoneLabel})` : amsName;
  for (const spool of matched.values()) {
    try {
      await spoolman.markSpoolDried(spool.id, driedAt);
      stamped.push(spool.id);
    } catch (err) {
      console.warn(
        `[usage] Failed to stamp last_dried on spool #${spool.id} after ${printerName} ${unitLabel} drying:`,
        err
      );
    }
  }
  if (stamped.length > 0) {
    await createActivityLog({
      type: 'spool_dried',
      message: `${printerName} ${unitLabel} finished drying. Updated Last Dried date on spool(s) ${stamped.map((id) => `#${id}`).join(', ')}.`,
      details: {
        printerName,
        amsName,
        ...(zoneLabel ? { zoneLabel } : {}),
        spoolIds: stamped,
        driedAt,
        source: 'ams_drying',
      },
    });
  }
  return stamped;
}

function mergeJobNames(
  existing: string[] | undefined,
  job: Job,
  added: string[] | undefined,
): string[] | undefined {
  const out: string[] = [];
  for (const n of [...(existing ?? []), ...(added ?? []), ...(job.name ? [job.name] : [])]) {
    if (!out.includes(n) && out.length < 4) out.push(n);
  }
  return out.length > 0 ? out : undefined;
}

function previousPrint(
  state: SessionState,
  outcome: Outcome | null,
  endedAt: number,
  priorConfirmedPlate: ConfirmedPlate | null = null,
): PreviousPrint {
  let confirmedPlate: ConfirmedPlate | null = null;
  if (outcome === 'missed') {
    confirmedPlate = null;
  } else if (state.plate) {
    const sameAsPrior = Boolean(
      priorConfirmedPlate
      && priorConfirmedPlate.grams === state.plate.grams
      && matchesJob(state.job, priorConfirmedPlate.job, priorConfirmedPlate.jobNames)
    );
    confirmedPlate = {
      job: state.job,
      jobNames: mergeJobNames(sameAsPrior ? priorConfirmedPlate?.jobNames : undefined, state.job, state.jobNames),
      grams: state.plate.grams,
      plate: plateMark(state.plate.grams, state.plate.trays),
    };
  } else {
    confirmedPlate = priorConfirmedPlate;
  }
  return {
    // One that ended while still preparing printed nothing to resume.
    job: state.job,
    jobNames: state.plate && confirmedPlate ? confirmedPlate.jobNames : state.jobNames,
    outcome,
    endedAt,
    progress: state.printingFrom === null ? 0 : state.progress,
    counter: state.counter,
    printingFrom: state.printingFrom ?? 0,
    plateGrams: state.plate?.grams ?? null,
    plate: state.plate ? plateMark(state.plate.grams, state.plate.trays) : null,
    confirmedPlate,
  };
}

async function spoolmanClient(): Promise<SpoolmanClient | null> {
  const connection = await prisma.spoolmanConnection.findFirst();
  return connection ? new SpoolmanClient(connection.url) : null;
}

async function discoverPrinters(): Promise<HAPrinter[] | null> {
  const ha = await HomeAssistantClient.fromConnection();
  if (!ha) return null;
  const { getHiddenPrinters } = await import('@/app/api/printers/setup/route');
  return filterHiddenPrinters(await ha.discoverPrinters(), await getHiddenPrinters()).filter(p => !p.is_virtual);
}

const tracker = () => processGlobal('usage-tracker', () => ({ instance: null as UsageTracker | null }));

/** Start the tracker once per process. */
export async function startUsageTracker(): Promise<void> {
  const slot = tracker();
  if (slot.instance) return;
  // A refresh token Home Assistant refused is not presented again until it is
  // replaced (by reconnecting in Settings): HA counts each refusal towards its
  // IP ban, and the reconnect loop would otherwise retry it every minute.
  let refused: string | null = null;
  slot.instance = new UsageTracker({
    discover: discoverPrinters,
    spoolman: spoolmanClient,
    cleanup: async () => {
      const ha = await HomeAssistantClient.fromConnection();
      return ha ? removeLegacyEntities(ha) : [];
    },
    refreshCfs: async deviceIds => {
      await (await HomeAssistantClient.fromConnection())?.callService('ha_creality_ws', 'request_cfs_info', deviceIds.length > 0 ? { device_id: deviceIds } : {});
    },
    runoutCheck: runRunoutCheck,
    runoutClear: async prefix => {
      await clearRunoutWarnings(prefix);
    },
    onDryingFinished: async (printerName, amsName, trayKeys, trayEntityIds, zoneLabel) => {
      const spoolman = await spoolmanClient();
      if (!spoolman) return;
      const stamped = await recordAmsDryingFinished(spoolman, printerName, amsName, trayKeys, trayEntityIds, zoneLabel);
      if (stamped.length > 0) triggerHATraySensorSync();
    },
    checkMoisture: async () => {
      await checkBackgroundHumidityAlerts();
    },
    onConnected: () => {
      triggerHATraySensorSync({ force: true });
    },
    onRediscover: () => {
      triggerHATraySensorSync();
    },
    source: (onChange, onStatus) => new EntitySubscription({
      connect: async () => {
        const ha = await HomeAssistantClient.fromConnection();
        if (!ha) return null;
        const stored = (await prisma.hAConnection.findFirst())?.refreshToken ?? null;
        if (refused !== null && stored === refused) throw new Error('Home Assistant refused the stored login; reconnect Home Assistant in Settings');
        try {
          const token = await ha.currentAccessToken();
          return token ? { url: ha.url, token } : null;
        } catch (err) {
          if (/refresh HA access token: 40[013]/.test(String(err))) refused = stored;
          throw err;
        }
      },
      onChange,
      onStatus,
    }),
    now: () => Date.now(),
  });
  await slot.instance.start();
  console.log('[usage] Tracking filament usage in SpoolmanSync');
}

export function usageTracker(): UsageTracker | null {
  return tracker().instance;
}

/** The Home Assistant connection was replaced or removed: drop the old one. */
export function reconnectUsageTracker(): void {
  tracker().instance?.reconnect();
}

/**
 * Pick up printers that were just added, removed or shown again, now and once
 * more shortly after, for a new printer whose entities HA is still registering.
 */
export function refreshUsagePrinters(): void {
  const instance = tracker().instance;
  if (!instance) return;
  void instance.rediscover();
  setTimeout(() => void instance.rediscover(), 30_000).unref?.();
}
