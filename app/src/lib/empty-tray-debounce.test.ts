import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cancelPendingEmptyClear,
  clearAllPendingEmptyClears,
  getPendingEmptyClearCount,
  isAutoClearBlockedByPrinterOptOut,
  isAutoClearDisabledForPrinter,
  MAX_EMPTY_TRAY_DEBOUNCE_SECONDS,
  parseEmptyTrayDebounceSeconds,
  parseNeverAutoClearPrinters,
  scheduleEmptyTrayClear,
} from './empty-tray-debounce';
import { HomeAssistantClient } from './api/homeassistant';

afterEach(() => {
  clearAllPendingEmptyClears();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('empty-tray debounce and per-printer auto-clear helpers (#118)', () => {
  it('parses and deduplicates never_auto_clear_printers safely', () => {
    expect(parseNeverAutoClearPrinters(null)).toEqual([]);
    expect(parseNeverAutoClearPrinters('not-json')).toEqual([]);
    expect(parseNeverAutoClearPrinters('{}')).toEqual([]);
    expect(parseNeverAutoClearPrinters(JSON.stringify(['entry_p3c', ' entry_p3c ', '', 42, 'entry_x1c']))).toEqual([
      'entry_p3c',
      'entry_x1c',
    ]);
  });

  it('clamps empty_tray_debounce_seconds to 0..MAX', () => {
    expect(parseEmptyTrayDebounceSeconds(null)).toBe(0);
    expect(parseEmptyTrayDebounceSeconds('abc')).toBe(0);
    expect(parseEmptyTrayDebounceSeconds('-5')).toBe(0);
    expect(parseEmptyTrayDebounceSeconds('0')).toBe(0);
    expect(parseEmptyTrayDebounceSeconds('10.9')).toBe(10);
    expect(parseEmptyTrayDebounceSeconds('999')).toBe(MAX_EMPTY_TRAY_DEBOUNCE_SECONDS);
  });

  it('checks global and per-printer auto-clear opt-out independently and fails safe when entryId is unknown', () => {
    expect(isAutoClearDisabledForPrinter(true, [], 'entry_x1c')).toBe(true);
    expect(isAutoClearDisabledForPrinter(false, ['entry_p3c'], 'entry_p3c')).toBe(true);
    expect(isAutoClearDisabledForPrinter(false, ['entry_p3c'], 'entry_x1c')).toBe(false);
    expect(isAutoClearDisabledForPrinter(false, ['entry_p3c'], undefined)).toBe(false);

    expect(isAutoClearBlockedByPrinterOptOut(true, [], undefined)).toEqual({ blocked: true, scope: 'global' });
    expect(isAutoClearBlockedByPrinterOptOut(false, ['entry_p3c'], 'entry_p3c')).toEqual({ blocked: true, scope: 'printer' });
    expect(isAutoClearBlockedByPrinterOptOut(false, ['entry_p3c'], 'entry_x1c')).toEqual({ blocked: false });
    expect(isAutoClearBlockedByPrinterOptOut(false, ['entry_p3c'], undefined)).toEqual({ blocked: true, scope: 'unknown_printer' });
    expect(isAutoClearBlockedByPrinterOptOut(false, [], undefined)).toEqual({ blocked: false });
  });

  it('invalidates in-flight tasks via isCurrent() when cancelled by canonical key, alias key, or shutdown', async () => {
    vi.useFakeTimers();

    // Case 1: cancelled mid-flight by alias key (e.g. tray_entity_id when scheduled by trayUniqueId)
    let releaseTask!: () => void;
    const paused = new Promise<void>((r) => { releaseTask = r; });
    let beforeAwait = false;
    let afterAwait = true;
    scheduleEmptyTrayClear(
      'unique_tray_1',
      1_000,
      async (isCurrent) => {
        beforeAwait = isCurrent();
        await paused;
        afterAwait = isCurrent();
      },
      ['sensor.p3c_tray_1'],
    );

    vi.advanceTimersByTime(1_000);
    await Promise.resolve();
    expect(beforeAwait).toBe(true);
    // Cancel via alias key while the async callback is suspended
    cancelPendingEmptyClear('sensor.p3c_tray_1');
    releaseTask();
    await Promise.resolve();
    await Promise.resolve();
    expect(afterAwait).toBe(false);

    // Case 2: cancelled mid-flight by clearAllPendingEmptyClears()
    let releaseSecond!: () => void;
    const pausedSecond = new Promise<void>((r) => { releaseSecond = r; });
    let secondAfterAwait = true;
    scheduleEmptyTrayClear('unique_tray_2', 1_000, async (isCurrent) => {
      await pausedSecond;
      secondAfterAwait = isCurrent();
    });
    vi.advanceTimersByTime(1_000);
    await Promise.resolve();
    clearAllPendingEmptyClears();
    releaseSecond();
    await Promise.resolve();
    await Promise.resolve();
    expect(secondAfterAwait).toBe(false);

    // Case 3: rescheduling under an alias key while original canonical task is in-flight
    // invalidates the canonical task AND makes the new alias-keyed timer cancellable
    let releaseThird!: () => void;
    const pausedThird = new Promise<void>((r) => { releaseThird = r; });
    let thirdAfterAwait = true;
    scheduleEmptyTrayClear(
      'unique_tray_3',
      1_000,
      async (isCurrent) => {
        await pausedThird;
        thirdAfterAwait = isCurrent();
      },
      ['sensor.p3c_tray_3'],
    );
    vi.advanceTimersByTime(1_000);
    await Promise.resolve();

    let fourthRan = false;
    scheduleEmptyTrayClear('sensor.p3c_tray_3', 5_000, async () => { fourthRan = true; });
    releaseThird();
    await Promise.resolve();
    await Promise.resolve();
    expect(thirdAfterAwait).toBe(false);
    expect(getPendingEmptyClearCount()).toBe(1);
    expect(cancelPendingEmptyClear('sensor.p3c_tray_3')).toBe(true);
    expect(getPendingEmptyClearCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    await Promise.resolve();
    expect(fourthRan).toBe(false);
  });

  it('schedules, resets on duplicate empty reports, cancels cleanly, and clears all on shutdown', async () => {
    vi.useFakeTimers();
    const ran: string[] = [];

    scheduleEmptyTrayClear('tray_a', 5_000, async () => { ran.push('first'); });
    expect(getPendingEmptyClearCount()).toBe(1);

    // Rescheduling the same tray resets the window instead of firing the first timer
    vi.advanceTimersByTime(3_000);
    scheduleEmptyTrayClear('tray_a', 5_000, async () => { ran.push('second'); });
    vi.advanceTimersByTime(3_000);
    expect(ran).toEqual([]);

    vi.advanceTimersByTime(2_000);
    await Promise.resolve();
    expect(ran).toEqual(['second']);
    expect(getPendingEmptyClearCount()).toBe(0);

    // Cancel prevents execution
    scheduleEmptyTrayClear('tray_b', 5_000, async () => { ran.push('cancelled'); });
    expect(cancelPendingEmptyClear('tray_b')).toBe(true);
    expect(cancelPendingEmptyClear('tray_b')).toBe(false);
    vi.advanceTimersByTime(10_000);
    await Promise.resolve();
    expect(ran).toEqual(['second']);

    // clearAllPendingEmptyClears drops every pending timer
    scheduleEmptyTrayClear('tray_c', 5_000, async () => { ran.push('c'); });
    scheduleEmptyTrayClear('tray_d', 5_000, async () => { ran.push('d'); });
    expect(getPendingEmptyClearCount()).toBe(2);
    clearAllPendingEmptyClears();
    expect(getPendingEmptyClearCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    await Promise.resolve();
    expect(ran).toEqual(['second']);
  });
});

describe('HomeAssistantClient.getTrayEntityRegistry metadata resolution (#118)', () => {
  it('resolves parent printer entryId and printStatusEntityId for Bambu AMS child devices and Creality printers', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    vi.spyOn(client, 'getEntityAndDeviceRegistry').mockResolvedValue({
      devices: [
        {
          id: 'dev_p3c',
          identifiers: [['bambu_lab', 'P3C001']],
          via_device_id: null,
          manufacturer: 'Bambu Lab',
          model: 'P3C',
          name: 'P3C',
          name_by_user: null,
          config_entry_id: 'entry_p3c',
        },
        {
          id: 'dev_ams3p',
          identifiers: [['bambu_lab', 'AMS3P001']],
          via_device_id: 'dev_p3c',
          manufacturer: 'Bambu Lab',
          model: 'AMS 3P',
          name: 'P3C_P3C001_AMS_3P',
          name_by_user: null,
          config_entry_id: 'entry_p3c',
        },
        {
          id: 'dev_k2',
          identifiers: [['ha_creality_ws', 'k2plus']],
          via_device_id: null,
          manufacturer: 'Creality',
          model: 'K2 Plus',
          name: 'K2 Plus',
          name_by_user: null,
          config_entry_id: 'entry_k2',
        },
        // Cyclic device pair to verify cycle protection
        {
          id: 'dev_cyc_a',
          identifiers: [['bambu_lab', 'CYCA']],
          via_device_id: 'dev_cyc_b',
          manufacturer: 'Bambu Lab',
          model: 'AMS',
          name: 'CycA',
          name_by_user: null,
          config_entry_id: 'entry_cyc',
        },
        {
          id: 'dev_cyc_b',
          identifiers: [['bambu_lab', 'CYCB']],
          via_device_id: 'dev_cyc_a',
          manufacturer: 'Bambu Lab',
          model: 'AMS',
          name: 'CycB',
          name_by_user: null,
          config_entry_id: 'entry_cyc',
        },
      ],
      entities: [
        {
          entity_id: 'sensor.p3c_print_status',
          platform: 'bambu_lab',
          device_id: 'dev_p3c',
          translation_key: 'print_status',
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P3C_P3C001_print_status',
        },
        {
          entity_id: 'sensor.p3c_ams_3p_tray_1',
          platform: 'bambu_lab',
          device_id: 'dev_ams3p',
          translation_key: 'tray_1',
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P3C_P3C001_AMS_3P_tray_1',
        },
        {
          entity_id: 'sensor.k2_plus_print_status',
          platform: 'ha_creality_ws',
          device_id: 'dev_k2',
          translation_key: null,
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'k2_print_status',
        },
        {
          entity_id: 'sensor.k2_plus_cfs_box_1_slot_1_filament',
          platform: 'ha_creality_ws',
          device_id: 'dev_k2',
          translation_key: null,
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'k2_cfs_1_1',
        },
        {
          entity_id: 'sensor.cyc_tray_1',
          platform: 'bambu_lab',
          device_id: 'dev_cyc_a',
          translation_key: 'tray_1',
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'cyc_tray_1',
        },
      ],
    });

    const registry = await client.getTrayEntityRegistry();
    expect(registry.get('sensor.p3c_ams_3p_tray_1')).toEqual({
      uniqueId: 'P3C_P3C001_AMS_3P_tray_1',
      platform: 'bambu_lab',
      entryId: 'entry_p3c',
      printStatusEntityId: 'sensor.p3c_print_status',
      printStatusEntityIds: ['sensor.p3c_print_status'],
    });
    expect(registry.get('sensor.k2_plus_cfs_box_1_slot_1_filament')).toEqual({
      uniqueId: 'k2_cfs_1_1',
      platform: 'ha_creality_ws',
      entryId: 'entry_k2',
      printStatusEntityId: 'sensor.k2_plus_print_status',
      printStatusEntityIds: ['sensor.k2_plus_print_status'],
    });
    expect(registry.get('sensor.cyc_tray_1')).toMatchObject({
      uniqueId: 'cyc_tray_1',
      platform: 'bambu_lab',
      entryId: 'entry_cyc',
    });
  });

  it('collects duplicate versioned (_2) print_status entities on the same printer device', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    vi.spyOn(client, 'getEntityAndDeviceRegistry').mockResolvedValue({
      devices: [
        {
          id: 'dev_p3c',
          identifiers: [['bambu_lab', 'P3C001']],
          via_device_id: null,
          manufacturer: 'Bambu Lab',
          model: 'P3C',
          name: 'P3C',
          name_by_user: null,
          config_entry_id: 'entry_p3c',
        },
      ],
      entities: [
        {
          entity_id: 'sensor.p3c_print_status',
          platform: 'bambu_lab',
          device_id: 'dev_p3c',
          translation_key: 'print_status',
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P3C_print_status_old',
        },
        {
          entity_id: 'sensor.p3c_print_status_2',
          platform: 'bambu_lab',
          device_id: 'dev_p3c',
          translation_key: 'print_status',
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P3C_print_status_new',
        },
        {
          entity_id: 'sensor.p3c_external_spool',
          platform: 'bambu_lab',
          device_id: 'dev_p3c',
          translation_key: 'external_spool',
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P3C_ext',
        },
      ],
    });

    const registry = await client.getTrayEntityRegistry();
    expect(registry.get('sensor.p3c_external_spool')).toEqual({
      uniqueId: 'P3C_ext',
      platform: 'bambu_lab',
      entryId: 'entry_p3c',
      printStatusEntityId: 'sensor.p3c_print_status',
      printStatusEntityIds: ['sensor.p3c_print_status', 'sensor.p3c_print_status_2'],
    });
  });
});
