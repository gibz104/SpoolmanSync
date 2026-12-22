import {
  FakeHA,
  FakeSpoolman,
  X1,
  K2,
  bambuPrinter,
  bambuIdle,
  bambuPrint,
  crealityPrinter,
  crealityIdle,
  crealityFrame,
} from './test-fixtures';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import prisma from '@/lib/db';
import type { SpoolmanClient } from '@/lib/api/spoolman';
import { clearRunoutWarnings, getActiveRunoutWarnings, reportRunoutWarnings, saveRunoutConfig } from '@/lib/runout-guard';
import { ABANDON_AFTER_MS } from './session';
import { UsageTracker, parseDryingRemainingMinutes, recordAmsDryingFinished, runRunoutCheck } from './tracker';

describe('UsageTracker hooks (runout guard, AMS drying finish, & background moisture)', () => {
  let ha: FakeHA;
  let spoolman: FakeSpoolman;
  let tracker: UsageTracker | undefined;

  beforeEach(async () => {
    await prisma.usageDeduction.deleteMany();
    await prisma.printSession.deleteMany();
    await prisma.activityLog.deleteMany();
    await prisma.settings.deleteMany();
    ha = new FakeHA();
    spoolman = new FakeSpoolman();
    for (const n of [1, 2, 3, 4]) spoolman.add(n, X1.key(n));
  });

  afterEach(() => {
    tracker?.stop();
    tracker = undefined;
  });

  it('invokes runoutCheck once when plate arrives and runoutClear when the print ends', async () => {
    const runoutCheck = vi.fn().mockResolvedValue(undefined);
    const runoutClear = vi.fn().mockResolvedValue(undefined);
    bambuIdle(ha);

    tracker = new UsageTracker({
      discover: async () => [bambuPrinter()],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      runoutCheck,
      runoutClear,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();

    await bambuPrint(ha, () => tracker!.flush(), { name: 'big-part', plate: 200, tray: 1 });
    await tracker.drainRunout();

    expect(runoutCheck).toHaveBeenCalledTimes(1);
    expect(runoutClear).toHaveBeenCalledWith('x1c_serial');
  });

  it('isolates spoolCache so a slow background runoutCheck fetch can never poison mid-print settle', async () => {
    let releaseRunoutFetch!: () => void;
    const runoutFetchGate = new Promise<void>((resolve) => { releaseRunoutFetch = resolve; });
    let fetchCount = 0;
    const origGetSpools = spoolman.getSpools.bind(spoolman);
    spoolman.getSpools = async (includeArchived = false) => {
      fetchCount++;
      const snap = await origGetSpools(includeArchived);
      // 1st call comes from maybeCheckRunout when plate arrives at 0% (before any deduction): hold it!
      if (fetchCount === 1) {
        await runoutFetchGate;
      }
      return snap;
    };

    const runoutCheck = vi.fn().mockResolvedValue(undefined);
    bambuIdle(ha);

    tracker = new UsageTracker({
      discover: async () => [bambuPrinter()],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      runoutCheck,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();

    // Start print with fresh 100g plate -> kicks off slow runout fetch #1 (sees spool #1 on Tray 1)
    ha.set(X1.status, 'prepare');
    ha.set(X1.name, 'cache-test');
    ha.set(X1.file, 'cache-test.gcode.3mf');
    ha.attr(X1.tray(1), { active: true });
    ha.tick(1_000);
    ha.set(X1.weight, 100, { 'AMS 1 Tray 1': 100 });
    await tracker.flush();
    expect(fetchCount).toBe(1);

    // Move to running and bill 10g (10%) to spool #1 (this invalidates spoolCache after writing!)
    ha.set(X1.progress, 0);
    ha.set(X1.status, 'running');
    ha.tick(1_000);
    ha.set(X1.progress, 10);
    await tracker.flush();
    expect(spoolman.used(1)).toBeCloseTo(10, 2);

    // User swaps Tray 1 to spool #99 while slow runout fetch #1 is still pending, then fetch #1 resolves!
    spoolman.assign(1, null);
    spoolman.add(99, X1.key(1));
    releaseRunoutFetch();
    await tracker.drainRunout();

    // Within SPOOL_CACHE_MS (5s), print advances to 20%: settle() MUST NOT see the stale
    // runout fetch #1 snapshot (spool #1) and MUST charge spool #99!
    ha.tick(1_000);
    ha.set(X1.progress, 20);
    await tracker.flush();
    expect(spoolman.used(1)).toBeCloseTo(10, 2);
    expect(spoolman.used(99)).toBeCloseTo(10, 2);
  });

  it('gates Bambu runout checks on fresh plate or runningSince and clears prior warnings when re-eval returns []', async () => {
    const runoutCheck = vi.fn().mockResolvedValue(undefined);
    bambuIdle(ha, { name: 'old-huge-print', plate: 500, trays: { 'AMS 1 Tray 1': 500 } });

    tracker = new UsageTracker({
      discover: async () => [bambuPrinter()],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      runoutCheck,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();

    // Seed previous print matching the idle 500g plate
    await bambuPrint(ha, () => tracker!.flush(), { name: 'old-huge-print', plate: 500, tray: 1 });
    await tracker.drainRunout();
    runoutCheck.mockClear();

    // New print enters `prepare` while HA still shows previous job name and 500g plate (`fresh: false`, `runningSince: null`)
    ha.tick(10_000);
    ha.set(X1.status, 'prepare');
    await tracker.flush();
    await tracker.drainRunout();
    expect(runoutCheck).not.toHaveBeenCalled();

    // Now the new small 15g plate arrives (`fresh: true`) -> triggers once with 15g
    ha.tick(2_000);
    ha.set(X1.name, 'tiny-clip');
    ha.set(X1.file, 'tiny-clip.gcode.3mf');
    ha.set(X1.weight, 15, { 'AMS 1 Tray 1': 15 });
    await tracker.flush();
    await tracker.drainRunout();
    expect(runoutCheck).toHaveBeenCalledTimes(1);
    expect(runoutCheck.mock.calls[0][1].plate?.grams).toBe(15);

    // Production runRunoutCheck clears active warnings for the printer when re-evaluation returns []
    await saveRunoutConfig({ enabled: true, safetyMarginPercent: 5, crealityMinGrams: 50 });
    await reportRunoutWarnings('x1c_serial', [{
      printerPrefix: 'x1c_serial',
      printerName: 'X1C',
      jobName: 'old-huge-print',
      trayKey: X1.key(1),
      trayLabel: 'AMS 1 Tray 1',
      spoolId: 1,
      spoolName: 'PLA',
      material: 'PLA',
      colorHex: '222222',
      neededGrams: 525,
      slicerGrams: 500,
      remainingGrams: 400,
      shortfallGrams: 125,
      backupGrams: 0,
      reason: 'insufficient_for_print',
      timestamp: ha.now,
    }]);
    expect(await getActiveRunoutWarnings()).toHaveLength(1);

    const [watch, session, spools] = runoutCheck.mock.calls[0];
    await runRunoutCheck(watch, session, spools);
    expect(await getActiveRunoutWarnings()).toEqual([]);
  });

  it('prevents multi-color swap notification storms on Bambu unsplit (AMS 3H/3P) prints', async () => {
    const runoutCheck = vi.fn().mockResolvedValue(undefined);
    bambuIdle(ha);

    tracker = new UsageTracker({
      discover: async () => [bambuPrinter()],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      runoutCheck,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();

    // Unsplit plate (empty attributes -> plate.trays === null, as on AMS 3H / AMS 3P)
    ha.set(X1.status, 'prepare');
    ha.set(X1.stage, 'heatbed_preheating');
    ha.set(X1.name, 'multicolor');
    ha.set(X1.file, 'multicolor.gcode.3mf');
    ha.attr(X1.tray(1), { active: true });
    ha.tick(1_000);
    ha.set(X1.weight, 100, {});
    await tracker.flush();
    ha.set(X1.progress, 0);
    ha.set(X1.status, 'running');
    ha.set(X1.stage, 'printing');
    await tracker.flush();

    // Swap back and forth Tray 1 -> Tray 2 -> Tray 1 -> Tray 2 -> Tray 1 -> Tray 2
    for (const [pct, tray] of [[10, 2], [20, 1], [30, 2], [40, 1], [50, 2], [60, 1]] as const) {
      for (const m of [1, 2, 3, 4]) ha.attr(X1.tray(m), { active: m === tray });
      ha.set(X1.progress, pct);
      ha.tick(10_000);
      await tracker.flush();
    }
    await tracker.drainRunout();

    // Checked once for tray 1 and once for tray 2 (never re-checked on return swaps)
    expect(runoutCheck).toHaveBeenCalledTimes(2);
  });

  it('triggers Creality runoutCheck early before extrusion and avoids CFS multi-color swap storms', async () => {
    const runoutCheck = vi.fn().mockResolvedValue(undefined);
    for (const n of [1, 2, 3, 4]) spoolman.add(10 + n, K2.key(n));
    crealityIdle(ha);

    tracker = new UsageTracker({
      discover: async () => [crealityPrinter()],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      runoutCheck,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();

    // Case 1: Frame 1 starts printing with Slot 1 selected and counter still at 0 (no extrusion yet!)
    crealityFrame(ha, 'printing', 0, 'benchy.gcode');
    await tracker.flush();
    await tracker.drainRunout();
    expect(runoutCheck).toHaveBeenCalledTimes(1);
    expect(runoutCheck.mock.calls[0][1].lastTray).toBe(K2.key(1));

    // Swap Slot 1 -> Slot 2 -> Slot 1 -> Slot 2 -> Slot 1
    for (const [step, slot] of [[1, 2], [2, 1], [3, 2], [4, 1]] as const) {
      for (const n of [1, 2, 3, 4]) ha.attr(K2.slot(n), { selected: n === slot ? 1 : 0 });
      crealityFrame(ha, 'printing', step * 100, 'benchy.gcode');
      ha.tick(30_000);
      await tracker.flush();
    }
    await tracker.drainRunout();
    expect(runoutCheck).toHaveBeenCalledTimes(2);

    // Finish Print 1 and test Case 2: 4-slot CFS starts with NO slot selected yet -> still checks!
    crealityFrame(ha, 'completed', 400, 'benchy.gcode');
    ha.tick(1_000);
    await tracker.flush();
    await tracker.drainRunout();
    runoutCheck.mockClear();

    for (const n of [1, 2, 3, 4]) ha.attr(K2.slot(n), { selected: 0 });
    ha.tick(5_000);
    crealityFrame(ha, 'printing', 0, 'second.gcode');
    await tracker.flush();
    await tracker.drainRunout();
    expect(runoutCheck).toHaveBeenCalledTimes(1);
    expect(runoutCheck.mock.calls[0][1].lastTray).toBeNull();
  });

  it('aborts stale runoutCheck on fast cancel, sequences clear before next check, and clears on abandon', async () => {
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
    const origGetSpools = spoolman.getSpools.bind(spoolman);
    let blockNextFetch = true;
    spoolman.getSpools = async (includeArchived = false) => {
      if (blockNextFetch) {
        blockNextFetch = false;
        await fetchGate;
      }
      return origGetSpools(includeArchived);
    };

    const events: string[] = [];
    const runoutCheck = vi.fn().mockImplementation(async () => { events.push('check'); });
    const runoutClear = vi.fn().mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      events.push('clear');
    });
    bambuIdle(ha);

    let discoverList = [bambuPrinter()];
    tracker = new UsageTracker({
      discover: async () => discoverList,
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      runoutCheck,
      runoutClear,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();

    // Start Print 1 (blocks on fetchSpoolsForRunout) then immediately cancel it before fetch resolves!
    ha.set(X1.status, 'prepare');
    ha.set(X1.name, 'cancelled-fast');
    ha.set(X1.file, 'cancelled-fast.gcode.3mf');
    ha.tick(1_000);
    ha.set(X1.weight, 100, { 'AMS 1 Tray 1': 100 });
    await tracker.flush();

    ha.tick(1_000);
    ha.set(X1.status, 'failed');
    await tracker.flush();

    releaseFetch();
    await tracker.drainRunout();
    expect(runoutCheck).not.toHaveBeenCalled();
    expect(runoutClear).toHaveBeenCalledTimes(1);

    // Next: Print 2 running -> Print 3 interrupts in the SAME pass (end + start): clear MUST run before check!
    events.length = 0;
    runoutCheck.mockClear();
    runoutClear.mockClear();
    ha.tick(5_000);
    ha.set(X1.status, 'prepare');
    ha.set(X1.name, 'job-2');
    ha.set(X1.file, 'job-2.gcode.3mf');
    ha.tick(1_000);
    ha.set(X1.weight, 100, { 'AMS 1 Tray 1': 100 });
    ha.set(X1.progress, 0);
    ha.set(X1.status, 'running');
    await tracker.flush();
    await tracker.drainRunout();
    events.length = 0;

    // Jump straight to a new print in prepare with fresh weight -> ends job-2 and starts job-3 in one pass!
    ha.tick(5_000);
    ha.set(X1.status, 'prepare');
    ha.set(X1.name, 'job-3');
    ha.set(X1.file, 'job-3.gcode.3mf');
    ha.set(X1.weight, 150, { 'AMS 1 Tray 1': 150 });
    await tracker.flush();
    await tracker.drainRunout();
    expect(events).toEqual(['clear', 'check']);

    // Removing printer and waiting ABANDON_AFTER_MS abandons job-3 in settleEnded() and calls runoutClear
    runoutClear.mockClear();
    discoverList = [];
    await tracker.rediscover();
    ha.tick(ABANDON_AFTER_MS + 1_000);
    await tracker.heartbeat();
    await tracker.drainRunout();
    expect(runoutClear).toHaveBeenCalledWith('x1c_serial');
  });

  it('invokes onDryingFinished only on genuine countdown near 0 with unit conversion, and ignores cancels/outages', async () => {
    const onDryingFinished = vi.fn().mockResolvedValue(undefined);
    const printer = bambuPrinter();
    printer.ams_units[0].environment = { drying_entity_id: 'sensor.x1c_ams_1_dry_time' };

    bambuIdle(ha);
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'min' });

    let triggerStatus!: (connected: boolean) => void;
    tracker = new UsageTracker({
      discover: async () => [printer],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      onDryingFinished,
      source: (onChange, onStatus) => {
        triggerStatus = onStatus;
        return ha.source(onChange, onStatus);
      },
      now: () => ha.now,
    });
    await tracker.start();
    await tracker.flush();
    expect(onDryingFinished).not.toHaveBeenCalled();

    // Cancel an 8h cycle at 478 min -> 0: MUST NOT stamp last_dried!
    ha.set('sensor.x1c_ams_1_dry_time', '478', { unit_of_measurement: 'min' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'min' });
    await tracker.flush();
    expect(onDryingFinished).not.toHaveBeenCalled();

    // Unavailable outage mid-countdown (10 -> unavailable -> 0): MUST NOT stamp!
    ha.set('sensor.x1c_ams_1_dry_time', '10', { unit_of_measurement: 'min' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', 'unavailable', { unit_of_measurement: 'min' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'min' });
    await tracker.flush();
    expect(onDryingFinished).not.toHaveBeenCalled();

    // WS disconnect while at 10m -> reconnect at 0: MUST NOT stamp!
    ha.set('sensor.x1c_ams_1_dry_time', '10', { unit_of_measurement: 'min' });
    await tracker.flush();
    triggerStatus(false);
    triggerStatus(true);
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'min' });
    await tracker.flush();
    expect(onDryingFinished).not.toHaveBeenCalled();

    // ha-bambulab default hours unit: 8h -> 0 (cancelled) MUST NOT stamp, but 0.2h (12m) -> 0 DOES stamp!
    ha.set('sensor.x1c_ams_1_dry_time', '8', { unit_of_measurement: 'h' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'h' });
    await tracker.flush();
    expect(onDryingFinished).not.toHaveBeenCalled();

    ha.set('sensor.x1c_ams_1_dry_time', '0.2', { unit_of_measurement: 'h' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'h' });
    await tracker.flush();
    expect(onDryingFinished).toHaveBeenCalledTimes(1);
    expect(onDryingFinished).toHaveBeenCalledWith(
      'X1C',
      'AMS 1',
      [X1.key(1), X1.key(2), X1.key(3), X1.key(4)],
      [X1.tray(1), X1.tray(2), X1.tray(3), X1.tray(4)]
    );

    // Seconds unit: 600s (10m) -> 0 DOES stamp!
    ha.set('sensor.x1c_ams_1_dry_time', '600', { unit_of_measurement: 's' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 's' });
    await tracker.flush();
    expect(onDryingFinished).toHaveBeenCalledTimes(2);

    // Helper unit parsing check
    expect(parseDryingRemainingMinutes({ state: '1.5', attributes: { unit_of_measurement: 'hours' } })).toBe(90);
    expect(parseDryingRemainingMinutes({ state: '90', attributes: { unit_of_measurement: 'sec' } })).toBe(1.5);
    expect(parseDryingRemainingMinutes({ state: 'unknown' })).toBeNull();
  });

  it('recordAmsDryingFinished ensures field once, matches entity_id fallback, and isolates per-spool failures', async () => {
    const spools = [
      spoolman.add(101, X1.key(1)),
      spoolman.add(102, X1.tray(2)), // pre-migration entity_id!
      spoolman.add(103, X1.key(3)),
    ];
    const ensureLastDriedFieldExist = vi.fn().mockResolvedValue(undefined);
    const markSpoolDried = vi.fn().mockImplementation(async (id: number) => {
      if (id === 102) throw new Error('Spoolman 500');
      return spools.find((s) => s.id === id);
    });
    const fakeClient = {
      getSpools: async () => spools,
      ensureLastDriedFieldExist,
      markSpoolDried,
    } as unknown as SpoolmanClient;

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const stamped = await recordAmsDryingFinished(
        fakeClient,
        'X1C',
        'AMS 1',
        [X1.key(1), X1.key(2), X1.key(3), X1.key(4)],
        [X1.tray(1), X1.tray(2), X1.tray(3), X1.tray(4)]
      );
      expect(ensureLastDriedFieldExist).toHaveBeenCalledTimes(1);
      expect(markSpoolDried).toHaveBeenCalledTimes(3);
      expect(stamped).toEqual([101, 103]);
      const logs = await prisma.activityLog.findMany({ where: { type: 'spool_dried' } });
      expect(logs).toHaveLength(1);
      expect(logs[0].message).toContain('#101, #103');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('runs background humidity checks when connected and skips when disconnected or stopped', async () => {
    const checkMoisture = vi.fn().mockResolvedValue(undefined);
    bambuIdle(ha);

    tracker = new UsageTracker({
      discover: async () => [bambuPrinter()],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      checkMoisture,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();

    tracker.pollMoisture();
    await vi.waitFor(() => expect(checkMoisture).toHaveBeenCalledTimes(1));

    tracker.stop();
    tracker.pollMoisture();
    await new Promise((r) => setTimeout(r, 20));
    expect(checkMoisture).toHaveBeenCalledTimes(1);
  });

  it('preserves active Creality and unsplit Bambu runout warnings across mid-print multi-color tray switches', async () => {
    await saveRunoutConfig({ enabled: true, safetyMarginPercent: 5, crealityMinGrams: 50 });

    // Creality CFS: Slot 1 short (20g), Slot 2 healthy (800g), Slot 3 short (15g), distinct colors so no auto-refill backup
    const s1 = spoolman.add(11, K2.key(1), { color_hex: '111111' });
    s1.initial_weight = 20;
    s1.remaining_weight = 20;
    const s2 = spoolman.add(12, K2.key(2), { color_hex: '222222' });
    s2.initial_weight = 800;
    s2.remaining_weight = 800;
    const s3 = spoolman.add(13, K2.key(3), { color_hex: '333333' });
    s3.initial_weight = 15;
    s3.remaining_weight = 15;
    crealityIdle(ha);

    tracker = new UsageTracker({
      discover: async () => [crealityPrinter()],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      runoutCheck: runRunoutCheck,
      runoutClear: clearRunoutWarnings,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();

    // Start on short Slot 1 -> warning raised for Slot 1
    crealityFrame(ha, 'printing', 0, 'multi.gcode');
    await tracker.flush();
    await tracker.drainRunout();
    expect((await getActiveRunoutWarnings()).map((w) => w.trayKey)).toEqual([K2.key(1)]);

    // Switch to healthy Slot 2 -> Slot 1 warning MUST stay active!
    for (const n of [1, 2, 3, 4]) ha.attr(K2.slot(n), { selected: n === 2 ? 1 : 0 });
    ha.tick(30_000);
    crealityFrame(ha, 'printing', 100, 'multi.gcode');
    await tracker.flush();
    await tracker.drainRunout();
    expect((await getActiveRunoutWarnings()).map((w) => w.trayKey)).toEqual([K2.key(1)]);

    // Switch to also-short Slot 3 -> BOTH Slot 1 and Slot 3 warnings must be active!
    for (const n of [1, 2, 3, 4]) ha.attr(K2.slot(n), { selected: n === 3 ? 1 : 0 });
    ha.tick(30_000);
    crealityFrame(ha, 'printing', 200, 'multi.gcode');
    await tracker.flush();
    await tracker.drainRunout();
    expect((await getActiveRunoutWarnings()).map((w) => w.trayKey).sort()).toEqual([K2.key(1), K2.key(3)]);

    // Print ends -> clears all warnings for K2
    crealityFrame(ha, 'completed', 250, 'multi.gcode');
    ha.tick(1_000);
    await tracker.flush();
    await tracker.drainRunout();
    expect(await getActiveRunoutWarnings()).toEqual([]);

    // Now verify unsplit Bambu (plate.trays === null, as on AMS 3H / AMS 3P)
    tracker.stop();
    const b1 = spoolman.spools.find((s) => s.id === 1)!;
    b1.initial_weight = 30;
    b1.remaining_weight = 30;
    b1.filament.color_hex = 'aa0000';
    const b2 = spoolman.spools.find((s) => s.id === 2)!;
    b2.initial_weight = 900;
    b2.remaining_weight = 900;
    b2.filament.color_hex = '00aa00';
    const b3 = spoolman.spools.find((s) => s.id === 3)!;
    b3.initial_weight = 40;
    b3.remaining_weight = 40;
    b3.filament.color_hex = '0000aa';
    bambuIdle(ha);

    tracker = new UsageTracker({
      discover: async () => [bambuPrinter()],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      runoutCheck: runRunoutCheck,
      runoutClear: clearRunoutWarnings,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();

    ha.set(X1.status, 'prepare');
    ha.set(X1.stage, 'heatbed_preheating');
    ha.set(X1.name, 'ams3h-multi');
    ha.set(X1.file, 'ams3h-multi.gcode.3mf');
    ha.attr(X1.tray(1), { active: true });
    ha.tick(1_000);
    ha.set(X1.weight, 100, {}); // unsplit plate
    await tracker.flush();
    await tracker.drainRunout();
    expect((await getActiveRunoutWarnings()).map((w) => w.trayKey)).toEqual([X1.key(1)]);

    // Switch to healthy Tray 2 -> Tray 1 warning stays!
    ha.set(X1.progress, 0);
    ha.set(X1.status, 'running');
    ha.set(X1.stage, 'printing');
    for (const m of [1, 2, 3, 4]) ha.attr(X1.tray(m), { active: m === 2 });
    ha.tick(5_000);
    ha.set(X1.progress, 20);
    await tracker.flush();
    await tracker.drainRunout();
    expect((await getActiveRunoutWarnings()).map((w) => w.trayKey)).toEqual([X1.key(1)]);

    // Switch to short Tray 3 -> BOTH Tray 1 and Tray 3 warnings stay!
    for (const m of [1, 2, 3, 4]) ha.attr(X1.tray(m), { active: m === 3 });
    ha.tick(5_000);
    ha.set(X1.progress, 40);
    await tracker.flush();
    await tracker.drainRunout();
    expect((await getActiveRunoutWarnings()).map((w) => w.trayKey).sort()).toEqual([X1.key(1), X1.key(3)]);

    // Print ends -> clears all warnings
    ha.set(X1.status, 'finish');
    ha.tick(1_000);
    await tracker.flush();
    await tracker.drainRunout();
    expect(await getActiveRunoutWarnings()).toEqual([]);
  });

  it('defers runout check for power-loss resumed Bambu prints until resumedFrom resolves and re-evaluates when it changes', async () => {
    await saveRunoutConfig({ enabled: true, safetyMarginPercent: 5, crealityMinGrams: 50 });
    const runoutCheck = vi.fn(runRunoutCheck);
    bambuIdle(ha);

    // Spool #1 starts with 230g: Print 1 uses 140g (70% of 200g) leaving 90g (enough for remaining 60g + 5% = 63g, NOT full 200g!)
    spoolman.spools.find((s) => s.id === 1)!.initial_weight = 230;
    spoolman.spools.find((s) => s.id === 1)!.remaining_weight = 230;

    tracker = new UsageTracker({
      discover: async () => [bambuPrinter()],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      runoutCheck,
      runoutClear: clearRunoutWarnings,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();

    await bambuPrint(ha, () => tracker!.flush(), { name: 'tall-part', plate: 200, tray: 1, endAt: 70, outcome: 'failed' });
    await tracker.drainRunout();
    expect(spoolman.spools.find((s) => s.id === 1)!.remaining_weight).toBeCloseTo(90, 1);
    runoutCheck.mockClear();

    // Power-cycle and resume the same job with fresh 200g plate
    ha.set(X1.status, 'offline');
    ha.set(X1.progress, 'unavailable');
    ha.tick(10 * 60_000);
    await tracker.flush();
    ha.set(X1.status, 'idle');
    ha.set(X1.progress, 70);
    ha.tick(60_000);
    await tracker.flush();

    ha.set(X1.status, 'prepare');
    ha.tick(1_000);
    ha.set(X1.weight, 200, { 'AMS 1 Tray 1': 200 });
    await tracker.flush();
    await tracker.drainRunout();
    // Must defer while resumedFrom is still undefined -> zero false urgent warnings!
    expect(runoutCheck).not.toHaveBeenCalled();
    expect(await getActiveRunoutWarnings()).toEqual([]);

    // Enters running before progress updates -> still deferred
    ha.set(X1.status, 'running');
    ha.attr(X1.tray(1), { active: true });
    ha.tick(5_000);
    await tracker.flush();
    await tracker.drainRunout();
    expect(runoutCheck).not.toHaveBeenCalled();

    // First running progress reading (71%) resolves resumedFrom = 70 -> evaluates remaining 30% (60g + 5% = 63g <= 90g) -> NO warning!
    ha.set(X1.progress, 71);
    ha.tick(30_000);
    await tracker.flush();
    await tracker.drainRunout();
    expect(runoutCheck).toHaveBeenCalledTimes(1);
    expect(runoutCheck.mock.calls[0][1].resumedFrom).toBe(70);
    expect(await getActiveRunoutWarnings()).toEqual([]);

    // Finish resumed print and verify re-evaluation also clears a stale warning if job name arrived late
    ha.set(X1.status, 'failed');
    ha.tick(1_000);
    await tracker.flush();
    await tracker.drainRunout();
    runoutCheck.mockClear();

    // Suppose a third attempt starts with unknown job name first (so mayBeResume is false), firing a stale warning
    ha.set(X1.name, 'unknown');
    ha.set(X1.file, 'unknown');
    ha.tick(5_000);
    ha.set(X1.status, 'prepare');
    ha.set(X1.weight, 0, {});
    ha.tick(1_000);
    ha.set(X1.weight, 200, { 'AMS 1 Tray 1': 200 });
    await tracker.flush();
    await tracker.drainRunout();
    expect(await getActiveRunoutWarnings()).toHaveLength(1);

    // Then job name matches previous unfinished print and progress = 72% resolves resumedFrom = 71 -> key changes, clears stale warning!
    ha.set(X1.name, 'tall-part');
    ha.set(X1.file, 'tall-part.gcode.3mf');
    ha.set(X1.status, 'running');
    ha.tick(5_000);
    ha.set(X1.progress, 72);
    await tracker.flush();
    await tracker.drainRunout();
    expect(runoutCheck).toHaveBeenCalledTimes(2);
    expect(runoutCheck.mock.calls[1][1].resumedFrom).toBe(71);
    expect(await getActiveRunoutWarnings()).toEqual([]);

    // Finish third attempt failed at 72%, then restart the same job FROM SCRATCH (progress = 5%) ->
    // resumedFrom resolves to 0 and warns on the full 200g plate!
    ha.set(X1.status, 'failed');
    ha.tick(1_000);
    await tracker.flush();
    await tracker.drainRunout();
    runoutCheck.mockClear();

    ha.tick(5_000);
    ha.set(X1.status, 'prepare');
    ha.set(X1.weight, 0, {});
    ha.tick(1_000);
    ha.set(X1.weight, 200, { 'AMS 1 Tray 1': 200 });
    await tracker.flush();
    await tracker.drainRunout();
    expect(runoutCheck).not.toHaveBeenCalled();

    ha.set(X1.progress, 0);
    ha.set(X1.status, 'running');
    ha.tick(5_000);
    ha.set(X1.progress, 5);
    await tracker.flush();
    await tracker.drainRunout();
    expect(runoutCheck).toHaveBeenCalledTimes(1);
    expect(runoutCheck.mock.calls[0][1].resumedFrom).toBe(0);
    expect(await getActiveRunoutWarnings()).toHaveLength(1);
  });

  it('watches all AMS 3H multi-zone drying entities and prunes dryingRemaining on rediscover()', async () => {
    const onDryingFinished = vi.fn().mockResolvedValue(undefined);
    const printer = bambuPrinter();
    printer.ams_units[0].name = 'AMS 3H';
    printer.ams_units[0].environment = {
      drying_entity_id: 'sensor.h3c_ams_3h_zone_1_remaining_drying_time',
      drying_entity_ids: [
        'sensor.h3c_ams_3h_zone_1_remaining_drying_time',
        'sensor.h3c_ams_3h_zone_2_remaining_drying_time',
      ],
    };

    bambuIdle(ha);
    let discovered = [printer];
    tracker = new UsageTracker({
      discover: async () => discovered,
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      onDryingFinished,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();

    ha.set('sensor.h3c_ams_3h_zone_1_remaining_drying_time', '120', { unit_of_measurement: 'min' });
    ha.set('sensor.h3c_ams_3h_zone_2_remaining_drying_time', '10', { unit_of_measurement: 'min' });
    await tracker.flush();
    expect(onDryingFinished).not.toHaveBeenCalled();

    // Zone 2 finishes (10m -> 0) while Zone 1 is still active (120m): MUST trigger onDryingFinished with Zone 2 label!
    ha.set('sensor.h3c_ams_3h_zone_2_remaining_drying_time', '0', { unit_of_measurement: 'min' });
    await tracker.flush();
    expect(onDryingFinished).toHaveBeenCalledTimes(1);
    expect(onDryingFinished).toHaveBeenLastCalledWith(
      'X1C',
      'AMS 3H',
      [X1.key(1), X1.key(2), X1.key(3), X1.key(4)],
      [X1.tray(1), X1.tray(2), X1.tray(3), X1.tray(4)],
      'Zone 2'
    );

    // Zone 1 counts down to 8m, then printer is hidden/removed via rediscover(), then returns at 0:
    // rediscover() must have pruned zone 1 from dryingRemaining so no false stamp occurs!
    ha.set('sensor.h3c_ams_3h_zone_1_remaining_drying_time', '8', { unit_of_measurement: 'min' });
    await tracker.flush();
    discovered = [];
    await tracker.rediscover();

    ha.set('sensor.h3c_ams_3h_zone_1_remaining_drying_time', '0', { unit_of_measurement: 'min' });
    discovered = [printer];
    await tracker.rediscover();
    await tracker.heartbeat();
    expect(onDryingFinished).toHaveBeenCalledTimes(1);

    // Simultaneous finish on both zones in one pass only fires once for the AMS unit
    ha.set('sensor.h3c_ams_3h_zone_1_remaining_drying_time', '5', { unit_of_measurement: 'min' });
    ha.set('sensor.h3c_ams_3h_zone_2_remaining_drying_time', '5', { unit_of_measurement: 'min' });
    await tracker.flush();
    ha.set('sensor.h3c_ams_3h_zone_1_remaining_drying_time', '0', { unit_of_measurement: 'min' });
    ha.set('sensor.h3c_ams_3h_zone_2_remaining_drying_time', '0', { unit_of_measurement: 'min' });
    await tracker.flush();
    expect(onDryingFinished).toHaveBeenCalledTimes(2);
    expect(onDryingFinished).toHaveBeenLastCalledWith(
      'X1C',
      'AMS 3H',
      [X1.key(1), X1.key(2), X1.key(3), X1.key(4)],
      [X1.tray(1), X1.tray(2), X1.tray(3), X1.tray(4)],
      'Zone 1, Zone 2'
    );

    // Activity log includes zone label when passed to recordAmsDryingFinished
    const fakeClient = {
      getSpools: async () => [spoolman.spools[0]],
      ensureLastDriedFieldExist: vi.fn().mockResolvedValue(undefined),
      markSpoolDried: vi.fn().mockResolvedValue(spoolman.spools[0]),
    } as unknown as SpoolmanClient;
    await recordAmsDryingFinished(fakeClient, 'X1C', 'AMS 3H', [X1.key(1)], [X1.tray(1)], 'Zone 2');
    const logs = await prisma.activityLog.findMany({ where: { type: 'spool_dried' } });
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toContain('X1C AMS 3H (Zone 2) finished drying.');
    expect(JSON.parse(logs[0].details ?? '{}')).toMatchObject({ amsName: 'AMS 3H', zoneLabel: 'Zone 2' });
  });

  it('allows 1h -> 0 finish only for whole-integer hour sensors observed counting down from >1h', async () => {
    const onDryingFinished = vi.fn().mockResolvedValue(undefined);
    const printer = bambuPrinter();
    printer.ams_units[0].environment = { drying_entity_id: 'sensor.x1c_ams_1_dry_time' };

    bambuIdle(ha);
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'h' });

    tracker = new UsageTracker({
      discover: async () => [printer],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      onDryingFinished,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();
    await tracker.flush();

    // Direct 1h -> 0 without prior countdown from >1h (e.g. cancelled 1h cycle): MUST NOT fire
    ha.set('sensor.x1c_ams_1_dry_time', '1', { unit_of_measurement: 'h' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'h' });
    await tracker.flush();
    expect(onDryingFinished).not.toHaveBeenCalled();

    // Direct 8h -> 0 cancel: MUST NOT fire
    ha.set('sensor.x1c_ams_1_dry_time', '8', { unit_of_measurement: 'h' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'h' });
    await tracker.flush();
    expect(onDryingFinished).not.toHaveBeenCalled();

    // Fractional-hour sensor cancelled at 1h (2h -> 1.5h -> 1h -> 0): MUST NOT fire
    ha.set('sensor.x1c_ams_1_dry_time', '2', { unit_of_measurement: 'h' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '1.5', { unit_of_measurement: 'h' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '1', { unit_of_measurement: 'h' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'h' });
    await tracker.flush();
    expect(onDryingFinished).not.toHaveBeenCalled();

    // Minute-unit sensor cancelled at 60m (120m -> 60m -> 0): MUST NOT fire
    ha.set('sensor.x1c_ams_1_dry_time', '120', { unit_of_measurement: 'min' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '60', { unit_of_measurement: 'min' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'min' });
    await tracker.flush();
    expect(onDryingFinished).not.toHaveBeenCalled();

    // Whole-integer hour sensor counting down (3h -> 2h -> 1h -> repeated 1h -> 0): MUST fire once
    ha.set('sensor.x1c_ams_1_dry_time', '3', { unit_of_measurement: 'h' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '2', { unit_of_measurement: 'h' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '1', { unit_of_measurement: 'h' });
    await tracker.flush();
    // Repeated heartbeat at 1h must preserve integer countdown state
    await tracker.heartbeat();
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'h' });
    await tracker.flush();
    expect(onDryingFinished).toHaveBeenCalledTimes(1);

    // After finishing, a subsequent cancelled 1h -> 0 MUST NOT inherit prior countdown state
    ha.set('sensor.x1c_ams_1_dry_time', '1', { unit_of_measurement: 'h' });
    await tracker.flush();
    ha.set('sensor.x1c_ams_1_dry_time', '0', { unit_of_measurement: 'h' });
    await tracker.flush();
    expect(onDryingFinished).toHaveBeenCalledTimes(1);
  });

  it('invokes onConnected on HA reconnect and onRediscover after printer discovery', async () => {
    const onConnected = vi.fn();
    const onRediscover = vi.fn();
    const printer = bambuPrinter();
    bambuIdle(ha);

    tracker = new UsageTracker({
      discover: async () => [printer],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      onConnected,
      onRediscover,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();
    // start() calls rediscover() and starts the source (which emits connected=true)
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(onRediscover).toHaveBeenCalled();

    const prevConnected = onConnected.mock.calls.length;
    const prevRediscover = onRediscover.mock.calls.length;
    tracker.reconnect();
    await Promise.resolve();
    expect(onConnected).toHaveBeenCalledTimes(prevConnected + 1);
    expect(onRediscover.mock.calls.length).toBeGreaterThanOrEqual(prevRediscover + 1);
  });
});
