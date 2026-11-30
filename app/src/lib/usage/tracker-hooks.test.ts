import { FakeHA, FakeSpoolman, X1, bambuPrinter, bambuIdle, bambuPrint } from './test-fixtures';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import prisma from '@/lib/db';
import type { SpoolmanClient } from '@/lib/api/spoolman';
import { UsageTracker } from './tracker';

describe('UsageTracker hooks (runout guard & AMS drying finish)', () => {
  let ha: FakeHA;
  let spoolman: FakeSpoolman;
  let tracker: UsageTracker | undefined;

  beforeEach(async () => {
    await prisma.usageDeduction.deleteMany();
    await prisma.printSession.deleteMany();
    await prisma.activityLog.deleteMany();
    ha = new FakeHA();
    spoolman = new FakeSpoolman();
    for (const n of [1, 2, 3, 4]) spoolman.add(n, X1.key(n));
  });

  afterEach(() => tracker?.stop());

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

    expect(runoutCheck).toHaveBeenCalledTimes(1);
    expect(runoutClear).toHaveBeenCalledWith('x1c_serial');
  });

  it('invokes onDryingFinished when an AMS drying timer drops from >0 to 0', async () => {
    const onDryingFinished = vi.fn().mockResolvedValue(undefined);
    const printer = bambuPrinter();
    printer.ams_units[0].environment = { drying_entity_id: 'sensor.x1c_ams_1_dry_time' };

    bambuIdle(ha);
    ha.set('sensor.x1c_ams_1_dry_time', '0');

    tracker = new UsageTracker({
      discover: async () => [printer],
      spoolman: async () => spoolman as unknown as SpoolmanClient,
      onDryingFinished,
      source: (onChange, onStatus) => ha.source(onChange, onStatus),
      now: () => ha.now,
    });
    await tracker.start();
    await tracker.flush();
    expect(onDryingFinished).not.toHaveBeenCalled();

    // Drying starts (120 min remaining) -> no finish yet
    ha.set('sensor.x1c_ams_1_dry_time', '120');
    await tracker.flush();
    expect(onDryingFinished).not.toHaveBeenCalled();

    // Drying finishes (0 min remaining) -> fires once with all tray keys in that AMS
    ha.set('sensor.x1c_ams_1_dry_time', '0');
    await tracker.flush();
    expect(onDryingFinished).toHaveBeenCalledTimes(1);
    expect(onDryingFinished).toHaveBeenCalledWith('X1C', 'AMS 1', [X1.key(1), X1.key(2), X1.key(3), X1.key(4)]);
  });
});
