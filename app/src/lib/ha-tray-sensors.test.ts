import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const settingsStore = new Map<string, string>();
let mockHAConnection: { url: string; accessToken: string; refreshToken: string | null; expiresAt: Date | null; clientId: string } | null = null;
let mockSpoolmanConnection: { url: string } | null = null;

vi.mock('@/lib/db', () => ({
  default: {
    settings: {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) => {
        const value = settingsStore.get(where.key);
        return value !== undefined ? { key: where.key, value } : null;
      }),
      upsert: vi.fn(async ({ where, create, update }: { where: { key: string }; create: { key: string; value: string }; update: { value: string } }) => {
        const value = settingsStore.has(where.key) ? update.value : create.value;
        settingsStore.set(where.key, value);
        return { key: where.key, value };
      }),
      deleteMany: vi.fn(async ({ where }: { where: { key: string } }) => {
        const existed = settingsStore.delete(where.key);
        return { count: existed ? 1 : 0 };
      }),
    },
    hAConnection: {
      findFirst: vi.fn(async () => mockHAConnection),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    spoolmanConnection: {
      findFirst: vi.fn(async () => mockSpoolmanConnection),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      create: vi.fn(async () => ({})),
    },
  },
}));

const mockDiscoverPrinters = vi.fn();
const mockSetState = vi.fn();
const mockDeleteState = vi.fn();
const mockCheckHAConnection = vi.fn();
const mockGetSpools = vi.fn();
const mockIsAddonMode = vi.fn(() => false);
const mockIsEmbeddedMode = vi.fn(() => false);

vi.mock('@/lib/api/homeassistant', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/homeassistant')>();
  class MockHAClient {
    discoverPrinters = mockDiscoverPrinters;
    setState = mockSetState;
    deleteState = mockDeleteState;
    checkConnection = mockCheckHAConnection;
    static fromConnection = vi.fn(async () => (mockHAConnection || mockIsAddonMode() ? new MockHAClient() : null));
    static forAddon = vi.fn(() => new MockHAClient());
    static forEmbedded = vi.fn(() => new MockHAClient());
  }
  return {
    ...actual,
    // Keep the real class accessible under a separate export for direct HTTP tests below
    RealHomeAssistantClient: actual.HomeAssistantClient,
    HomeAssistantClient: MockHAClient,
    isAddonMode: () => mockIsAddonMode(),
    isEmbeddedMode: () => mockIsEmbeddedMode(),
  };
});

vi.mock('@/lib/api/spoolman', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/spoolman')>();
  class MockSpoolmanClient {
    getSpools = mockGetSpools;
  }
  return {
    ...actual,
    SpoolmanClient: MockSpoolmanClient,
  };
});

import * as haModule from '@/lib/api/homeassistant';
import {
  AMS_3H_NAME,
  AMS_3H_NUMBER,
  AMS_3P_NAME,
  AMS_3P_NUMBER,
  AMS_LITE_MIXED_NUMBER,
  type HAPrinter,
} from '@/lib/api/homeassistant';
import type { Spool } from '@/lib/api/spoolman';
import { spoolEvents, SPOOL_UPDATED } from '@/lib/events';
import {
  PUBLISH_HA_TRAY_SENSORS_KEY,
  PUBLISHED_HA_TRAY_SENSORS_KEY,
  buildDesiredTraySensors,
  buildTraySensorEntityId,
  buildTraySensorPayload,
  buildTraySlotLabel,
  parsePublishedHATraySensors,
  resetHATraySensorStateForTests,
  startHATraySensorListener,
  stopHATraySensorListener,
  syncHATraySensors,
} from '@/lib/ha-tray-sensors';
import { GET as settingsGet, POST as settingsPost } from '@/app/api/settings/route';

function makeSpool(overrides: Partial<Spool> = {}): Spool {
  return {
    id: 42,
    filament: {
      id: 7,
      name: 'PolyLite PLA Pro Jet Black',
      vendor: { id: 2, name: 'Polymaker', registered: '2026-01-01T00:00:00Z' },
      material: 'PLA',
      color_hex: '1a1a1a',
      multi_color_hexes: null,
      multi_color_direction: null,
      density: 1.24,
      diameter: 1.75,
      weight: 1000,
    },
    remaining_weight: 742.34,
    used_weight: 257.66,
    initial_weight: 1000,
    registered: '2026-01-01T00:00:00Z',
    extra: {
      active_tray: JSON.stringify('X1C_SERIAL_AMS1_tray_1'),
      last_dried: JSON.stringify('2026-12-18T10:30:00.000Z'),
    },
    archived: false,
    location: 'X1C - AMS 1 Tray 1',
    ...overrides,
  };
}

function makeBambuPrinter(overrides: Partial<HAPrinter> = {}): HAPrinter {
  return {
    brand: 'bambu_lab',
    entity_id: 'sensor.x1c_print_status',
    name: 'X1C',
    state: 'idle',
    prefix: 'x1c_00m09a350100123',
    entry_id: 'entry_x1c',
    ams_units: [
      {
        entity_id: 'sensor.x1c_ams_1_humidity',
        name: 'AMS 1',
        ams_number: 1,
        trays: [
          {
            entity_id: 'sensor.x1c_ams_1_tray_1',
            unique_id: 'X1C_SERIAL_AMS1_tray_1',
            tray_number: 1,
          },
          {
            entity_id: 'sensor.x1c_ams_1_tray_2',
            unique_id: 'X1C_SERIAL_AMS1_tray_2',
            tray_number: 2,
          },
        ],
      },
    ],
    external_spools: [
      {
        entity_id: 'sensor.x1c_external_spool',
        unique_id: 'X1C_SERIAL_ExternalSpool_external_spool',
        tray_number: 0,
        is_external: true,
      },
    ],
    ...overrides,
  };
}

function makeJsonReq(body: Record<string, unknown>): NextRequest {
  return new NextRequest('http://localhost/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('HA tray spool sensors (#117)', () => {
  beforeEach(() => {
    settingsStore.clear();
    resetHATraySensorStateForTests();
    mockHAConnection = {
      url: 'http://ha.local:8123',
      accessToken: 'tok',
      refreshToken: null,
      expiresAt: null,
      clientId: 'http://spoolmansync',
    };
    mockSpoolmanConnection = { url: 'http://spoolman.local:7912' };
    mockIsAddonMode.mockReturnValue(false);
    mockIsEmbeddedMode.mockReturnValue(false);
    mockDiscoverPrinters.mockReset();
    mockSetState.mockReset().mockResolvedValue({ entity_id: '', state: '', attributes: {}, last_changed: '', last_updated: '' });
    mockDeleteState.mockReset().mockResolvedValue(undefined);
    mockCheckHAConnection.mockReset().mockResolvedValue(true);
    mockGetSpools.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    stopHATraySensorListener();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('entity ID & payload builders', () => {
    it('builds stable HA-valid entity IDs across AMS, AMS 3H/3P, AMS HT, Creality CFS, and external spools', () => {
      const bambu = makeBambuPrinter();
      expect(buildTraySensorEntityId(bambu, { ams_number: 1 }, { tray_number: 3 }))
        .toBe('sensor.spoolmansync_x1c_00m09a350100123_ams_1_tray_3_spool');
      expect(buildTraySensorEntityId(bambu, { ams_number: AMS_3H_NUMBER }, { tray_number: 9 }))
        .toBe('sensor.spoolmansync_x1c_00m09a350100123_ams_3h_tray_9_spool');
      expect(buildTraySensorEntityId(bambu, { ams_number: AMS_3P_NUMBER }, { tray_number: 7 }))
        .toBe('sensor.spoolmansync_x1c_00m09a350100123_ams_3p_tray_7_spool');
      expect(buildTraySensorEntityId(bambu, { ams_number: AMS_LITE_MIXED_NUMBER }, { tray_number: 2 }))
        .toBe('sensor.spoolmansync_x1c_00m09a350100123_ams_lite_tray_2_spool');
      expect(buildTraySensorEntityId(bambu, { ams_number: 128 }, { tray_number: 1 }))
        .toBe('sensor.spoolmansync_x1c_00m09a350100123_ams_ht_1_tray_1_spool');
      expect(buildTraySensorEntityId(bambu, { ams_number: 129 }, { tray_number: 1 }))
        .toBe('sensor.spoolmansync_x1c_00m09a350100123_ams_ht_2_tray_1_spool');
      expect(buildTraySensorEntityId(bambu, null, { tray_number: 0 }, 1))
        .toBe('sensor.spoolmansync_x1c_00m09a350100123_external_spool');

      const dualExt = makeBambuPrinter({
        prefix: 'h2d_01234',
        external_spools: [
          { entity_id: 'sensor.h2d_ext_1', tray_number: 0, is_external: true, slot_name: 'External 1' },
          { entity_id: 'sensor.h2d_ext_2', tray_number: 0, is_external: true, slot_name: 'External 2' },
        ],
      });
      expect(buildTraySensorEntityId(dualExt, null, { tray_number: 0 }, 1))
        .toBe('sensor.spoolmansync_h2d_01234_external_spool_1');
      expect(buildTraySensorEntityId(dualExt, null, { tray_number: 0 }, 2))
        .toBe('sensor.spoolmansync_h2d_01234_external_spool_2');

      const creality = makeBambuPrinter({ brand: 'creality', prefix: 'K2 Plus #2!', name: 'K2 Plus' });
      expect(buildTraySensorEntityId(creality, { ams_number: 1 }, { tray_number: 4 }))
        .toBe('sensor.spoolmansync_k2_plus_2_cfs_1_slot_4_spool');

      const longPrefix = makeBambuPrinter({ prefix: 'a'.repeat(300) });
      const longId = buildTraySensorEntityId(longPrefix, { ams_number: 1 }, { tray_number: 1 });
      expect(longId.length).toBeLessThanOrEqual(255);
      expect(longId).toMatch(/^sensor\.spoolmansync_[a-z0-9_]+_ams_1_tray_1_spool$/);
    });

    it('formats assigned and unassigned payloads compatible with ha-bambulab AMS Card', () => {
      const printer = makeBambuPrinter();
      const tray = printer.ams_units[0].trays[0];
      const slotLabel = buildTraySlotLabel(printer, printer.ams_units[0], tray);
      expect(slotLabel).toBe('AMS 1 Tray 1');

      const assigned = buildTraySensorPayload(printer, slotLabel, tray, makeSpool());
      expect(assigned.state).toBe('742.3');
      expect(Number(assigned.state)).toBe(742.3);
      expect(assigned.attributes).toEqual({
        unit_of_measurement: 'g',
        device_class: 'weight',
        state_class: 'measurement',
        friendly_name: 'X1C AMS 1 Tray 1 Spool',
        icon: 'mdi:printer-3d-nozzle',
        assigned: true,
        spool_id: 42,
        filament_id: 7,
        filament_name: 'PolyLite PLA Pro Jet Black',
        material: 'PLA',
        vendor: 'Polymaker',
        color_hex: '#1A1A1A',
        remaining_weight: 742.3,
        used_weight: 257.7,
        initial_weight: 1000,
        remaining_percent: 74,
        location: 'X1C - AMS 1 Tray 1',
        last_dried: '2026-12-18T10:30:00.000Z',
        printer_name: 'X1C',
        tray_label: 'AMS 1 Tray 1',
        tray_entity_id: 'sensor.x1c_ams_1_tray_1',
        tray_unique_id: 'X1C_SERIAL_AMS1_tray_1',
        source: 'spoolmansync',
      });

      // Negative remaining weight clamps to 0; multi_color_hexes fills color_hex when color_hex is null
      const overused = buildTraySensorPayload(
        printer,
        slotLabel,
        tray,
        makeSpool({
          remaining_weight: -5.2,
          initial_weight: 0,
          filament: {
            ...makeSpool().filament,
            color_hex: null,
            multi_color_hexes: 'ff00aa,00ffaa',
            weight: 750,
          },
        }),
      );
      expect(overused.state).toBe('0');
      expect(overused.attributes.remaining_weight).toBe(0);
      expect(overused.attributes.initial_weight).toBe(750);
      expect(overused.attributes.remaining_percent).toBe(0);
      expect(overused.attributes.color_hex).toBe('#FF00AA');

      // Unassigned tray returns state "unknown" so ha-bambulab-cards treats Number(state) as NaN and falls back
      const unassigned = buildTraySensorPayload(printer, 'AMS 1 Tray 2', printer.ams_units[0].trays[1], null);
      expect(unassigned.state).toBe('unknown');
      expect(Number.isFinite(Number(unassigned.state))).toBe(false);
      expect(unassigned.attributes.assigned).toBe(false);
      expect(unassigned.attributes.spool_id).toBeNull();
      expect(unassigned.attributes.material).toBeNull();
      expect(unassigned.attributes.remaining_weight).toBeNull();
      expect(unassigned.attributes.unit_of_measurement).toBe('g');
      expect(unassigned.attributes.device_class).toBe('weight');
    });

    it('skips virtual printers and archived spools, and falls back to entity_id matching', () => {
      const real = makeBambuPrinter();
      const virtual: HAPrinter = {
        ...makeBambuPrinter({ name: 'Dry Box', prefix: 'virtual_drybox', is_virtual: true, brand: 'virtual' }),
      };
      const archivedSpool = makeSpool({ id: 10, archived: true });
      const legacyEntitySpool = makeSpool({
        id: 11,
        remaining_weight: 320,
        extra: { active_tray: JSON.stringify('sensor.x1c_ams_1_tray_2') },
      });

      const desired = buildDesiredTraySensors([real, virtual], [archivedSpool, legacyEntitySpool]);
      expect(desired.size).toBe(3); // 2 AMS trays + 1 external spool; virtual excluded
      expect(desired.get('sensor.spoolmansync_x1c_00m09a350100123_ams_1_tray_1_spool')?.state).toBe('unknown');
      expect(desired.get('sensor.spoolmansync_x1c_00m09a350100123_ams_1_tray_2_spool')?.state).toBe('320');
      expect(desired.get('sensor.spoolmansync_x1c_00m09a350100123_ams_1_tray_2_spool')?.attributes.spool_id).toBe(11);
    });

    it('filters invalid entries when parsing persisted sensor list', () => {
      expect(parsePublishedHATraySensors(JSON.stringify([
        'sensor.spoolmansync_x1c_ams_1_tray_1_spool',
        'sensor.spoolmansync_x1c_ams_1_tray_1_spool',
        'sensor.other_entity',
        'sensor.spoolmansync_../bad',
        123,
      ]))).toEqual(['sensor.spoolmansync_x1c_ams_1_tray_1_spool']);
    });
  });

  describe('HomeAssistantClient.setState and deleteState HTTP behavior', () => {
    it('POSTs state JSON and handles DELETE empty 200 / 404 / 500 cleanly', async () => {
      const RealClient = (haModule as unknown as { RealHomeAssistantClient: typeof haModule.HomeAssistantClient }).RealHomeAssistantClient;
      const client = new RealClient('http://ha.local:8123', 'secret-token');

      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
        entity_id: 'sensor.spoolmansync_x1c_ams_1_tray_1_spool',
        state: '500',
        attributes: { unit_of_measurement: 'g' },
        last_changed: '2026-12-21T00:00:00Z',
        last_updated: '2026-12-21T00:00:00Z',
      }), { status: 201 }));

      const created = await client.setState('sensor.spoolmansync_x1c_ams_1_tray_1_spool', '500', { unit_of_measurement: 'g' });
      expect(created.state).toBe('500');
      expect(fetchSpy).toHaveBeenLastCalledWith(
        'http://ha.local:8123/api/states/sensor.spoolmansync_x1c_ams_1_tray_1_spool',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ Authorization: 'Bearer secret-token' }),
          body: JSON.stringify({ state: '500', attributes: { unit_of_measurement: 'g' } }),
        }),
      );

      // DELETE returns empty 200 OK in HA — must NOT attempt response.json()
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 200 }));
      await expect(client.deleteState('sensor.spoolmansync_x1c_ams_1_tray_1_spool')).resolves.toBeUndefined();

      // DELETE 404 (already absent) is treated as success
      fetchSpy.mockResolvedValueOnce(new Response('Not found', { status: 404 }));
      await expect(client.deleteState('sensor.spoolmansync_x1c_ams_1_tray_1_spool')).resolves.toBeUndefined();

      // DELETE 500 throws
      fetchSpy.mockResolvedValueOnce(new Response('Internal error', { status: 500 }));
      await expect(client.deleteState('sensor.spoolmansync_x1c_ams_1_tray_1_spool')).rejects.toThrow('HA API error: 500');

      // Rejects invalid path segments BEFORE refreshing token or issuing any HTTP request
      fetchSpy.mockClear();
      await expect(client.deleteState('../bad')).rejects.toThrow();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('avoids double underscores when deduplicating colliding 255-char entity IDs', () => {
      const longPrefix = `${'a'.repeat(220)}_`;
      const p1 = makeBambuPrinter({ prefix: longPrefix, name: 'Printer 1' });
      const p2 = makeBambuPrinter({ prefix: longPrefix, name: 'Printer 2' });
      const desired = buildDesiredTraySensors([p1, p2], []);
      expect(desired.size).toBe(6);
      for (const id of desired.keys()) {
        expect(id.length).toBeLessThanOrEqual(255);
        expect(id).not.toContain('__');
      }
    });
  });

  describe('syncHATraySensors lifecycle', () => {
    it('is a zero-I/O no-op by default when disabled', async () => {
      const result = await syncHATraySensors();
      expect(result).toEqual({
        enabled: false,
        published: [],
        updated: 0,
        skipped: 0,
        removed: 0,
        failed: 0,
      });
      expect(mockDiscoverPrinters).not.toHaveBeenCalled();
      expect(mockGetSpools).not.toHaveBeenCalled();
      expect(mockSetState).not.toHaveBeenCalled();
    });

    it('publishes sensors, diffs unchanged payloads, re-pushes on force, and deletes stale/disabled sensors', async () => {
      settingsStore.set(PUBLISH_HA_TRAY_SENSORS_KEY, 'true');
      const printer = makeBambuPrinter();
      let currentSpool = makeSpool({ remaining_weight: 800 });

      mockDiscoverPrinters.mockImplementation(async () => [printer]);
      mockGetSpools.mockImplementation(async () => [currentSpool]);

      // Pass 1: publishes all 3 trays (2 AMS + 1 external)
      const first = await syncHATraySensors();
      expect(first.enabled).toBe(true);
      expect(first.updated).toBe(3);
      expect(first.skipped).toBe(0);
      expect(first.published).toHaveLength(3);
      expect(mockSetState).toHaveBeenCalledTimes(3);

      // Pass 2 (nothing changed): 0 POSTs
      mockSetState.mockClear();
      const second = await syncHATraySensors();
      expect(second.updated).toBe(0);
      expect(second.skipped).toBe(3);
      expect(mockSetState).not.toHaveBeenCalled();

      // Pass 3 (spool used 50g): only the 1 changed tray POSTs
      currentSpool = makeSpool({ remaining_weight: 750, used_weight: 250 });
      const third = await syncHATraySensors();
      expect(third.updated).toBe(1);
      expect(third.skipped).toBe(2);
      expect(mockSetState).toHaveBeenCalledTimes(1);
      expect(mockSetState).toHaveBeenCalledWith(
        'sensor.spoolmansync_x1c_00m09a350100123_ams_1_tray_1_spool',
        '750',
        expect.objectContaining({ remaining_weight: 750, remaining_percent: 75 }),
        expect.any(AbortSignal),
      );

      // Pass 4 (force: true, e.g. HA restarted): re-pushes all 3 even though unchanged
      mockSetState.mockClear();
      const forced = await syncHATraySensors({ force: true });
      expect(forced.updated).toBe(3);
      expect(forced.skipped).toBe(0);
      expect(mockSetState).toHaveBeenCalledTimes(3);

      // Pass 5 (printer hidden): removes all 3 stale sensors
      settingsStore.set('hidden_printers', JSON.stringify([{ entryId: 'entry_x1c', title: 'X1C' }]));
      const hiddenPass = await syncHATraySensors();
      expect(hiddenPass.removed).toBe(3);
      expect(hiddenPass.published).toEqual([]);
      expect(mockDeleteState).toHaveBeenCalledTimes(3);

      // Re-show printer, publish again, then turn setting OFF -> deletes all sensors
      settingsStore.delete('hidden_printers');
      mockDeleteState.mockClear();
      await syncHATraySensors();
      expect(parsePublishedHATraySensors(settingsStore.get(PUBLISHED_HA_TRAY_SENSORS_KEY))).toHaveLength(3);

      settingsStore.set(PUBLISH_HA_TRAY_SENSORS_KEY, 'false');
      const disabledPass = await syncHATraySensors({ force: true });
      expect(disabledPass.enabled).toBe(false);
      expect(disabledPass.removed).toBe(3);
      expect(disabledPass.published).toEqual([]);
      expect(settingsStore.has(PUBLISHED_HA_TRAY_SENSORS_KEY)).toBe(false);
      expect(mockDeleteState).toHaveBeenCalledTimes(3);
    });

    it('serializes concurrent runs so toggling OFF mid-sync cleans up sensors created by the in-flight pass', async () => {
      settingsStore.set(PUBLISH_HA_TRAY_SENSORS_KEY, 'true');
      let releaseFirstDiscovery!: () => void;
      const discoveryBlocked = new Promise<void>((resolve) => { releaseFirstDiscovery = resolve; });

      mockDiscoverPrinters.mockImplementationOnce(async () => {
        await discoveryBlocked;
        return [makeBambuPrinter()];
      });
      mockGetSpools.mockResolvedValue([makeSpool()]);

      const inFlight = syncHATraySensors({ force: true });
      // Wait a microtask so Pass 1 is actively awaiting discovery
      await Promise.resolve();

      // User disables the feature while Pass 1 is still running
      settingsStore.set(PUBLISH_HA_TRAY_SENSORS_KEY, 'false');
      const disableCall = syncHATraySensors({ force: true });

      releaseFirstDiscovery();
      const [firstResult, secondResult] = await Promise.all([inFlight, disableCall]);

      expect(firstResult.enabled).toBe(true);
      expect(firstResult.updated).toBe(3);
      expect(secondResult.enabled).toBe(false);
      expect(secondResult.removed).toBe(3);
      expect(secondResult.published).toEqual([]);
      expect(mockDeleteState).toHaveBeenCalledTimes(3);
    });

    it('retains failed delete IDs so cleanup retries later', async () => {
      settingsStore.set(PUBLISH_HA_TRAY_SENSORS_KEY, 'false');
      settingsStore.set(PUBLISHED_HA_TRAY_SENSORS_KEY, JSON.stringify([
        'sensor.spoolmansync_x1c_ams_1_tray_1_spool',
        'sensor.spoolmansync_x1c_ams_1_tray_2_spool',
      ]));

      mockDeleteState
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('HA 503'));

      const result = await syncHATraySensors({ force: true });
      expect(result.removed).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.published).toEqual(['sensor.spoolmansync_x1c_ams_1_tray_2_spool']);
      expect(parsePublishedHATraySensors(settingsStore.get(PUBLISHED_HA_TRAY_SENSORS_KEY)))
        .toEqual(['sensor.spoolmansync_x1c_ams_1_tray_2_spool']);
    });

    it('debounces rapid SPOOL_UPDATED events into a single sync pass', async () => {
      vi.useFakeTimers();
      settingsStore.set(PUBLISH_HA_TRAY_SENSORS_KEY, 'true');
      mockDiscoverPrinters.mockResolvedValue([makeBambuPrinter()]);
      mockGetSpools.mockResolvedValue([makeSpool()]);

      startHATraySensorListener();
      spoolEvents.emit(SPOOL_UPDATED, { type: 'usage', spoolId: 42, timestamp: Date.now() });
      spoolEvents.emit(SPOOL_UPDATED, { type: 'usage', spoolId: 42, timestamp: Date.now() });
      spoolEvents.emit(SPOOL_UPDATED, { type: 'assign', spoolId: 42, timestamp: Date.now() });

      expect(mockDiscoverPrinters).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(350);
      expect(mockDiscoverPrinters).toHaveBeenCalledTimes(1);
      expect(mockSetState).toHaveBeenCalledTimes(3);
    });

    it('never runs two passes concurrently and preserves queued force flags across handoff', async () => {
      settingsStore.set(PUBLISH_HA_TRAY_SENSORS_KEY, 'true');
      const printer = makeBambuPrinter();
      mockGetSpools.mockResolvedValue([makeSpool()]);

      // Seed cache with an initial non-forced pass
      mockDiscoverPrinters.mockResolvedValueOnce([printer]);
      await syncHATraySensors();
      mockSetState.mockClear();

      let active = 0;
      let maxActive = 0;
      let releaseFirst!: () => void;
      const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });

      mockDiscoverPrinters
        .mockImplementationOnce(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          try {
            await firstBlocked;
            return [printer];
          } finally {
            active--;
          }
        })
        .mockImplementation(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          try {
            await Promise.resolve();
            return [printer];
          } finally {
            active--;
          }
        });

      const p1 = syncHATraySensors();
      await Promise.resolve();
      // Queue a forced pass while p1 is still in flight
      const p2 = syncHATraySensors({ force: true });

      releaseFirst();
      await p1;
      // Immediately enqueue a non-forced p3 right when p1 resolves
      const p3 = syncHATraySensors();
      const [r2, r3] = await Promise.all([p2, p3]);

      expect(maxActive).toBe(1);
      // p2 MUST have run with force: true (re-POSTed all 3 unchanged sensors)
      expect(r2.updated).toBe(3);
      expect(r2.skipped).toBe(0);
      // p3 either coalesced with p2 or ran after and saw clean cache
      expect(r3.failed).toBe(0);
    });

    it('clears cached payloads even when a forced HA-restart sync fails so the next non-forced pass still republishes', async () => {
      settingsStore.set(PUBLISH_HA_TRAY_SENSORS_KEY, 'true');
      const printer = makeBambuPrinter();
      mockDiscoverPrinters.mockResolvedValueOnce([printer]);
      mockGetSpools.mockResolvedValue([makeSpool()]);

      // Initial sync populates lastPayloads
      const initial = await syncHATraySensors();
      expect(initial.updated).toBe(3);
      mockSetState.mockClear();

      // Forced sync (e.g. HA restarted) fails transiently during discovery
      const connRefused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:8123'), { code: 'ECONNREFUSED' });
      mockDiscoverPrinters.mockRejectedValueOnce(new TypeError('fetch failed', { cause: connRefused }));
      const failedForced = await syncHATraySensors({ force: true });
      expect(failedForced.error).toBeDefined();
      expect(failedForced.error).not.toContain('10.0.0.5');
      expect(failedForced.errorCode).toBe('unreachable');

      // Next regular (non-forced) sync MUST still re-POST all 3 sensors instead of skipping them
      mockDiscoverPrinters.mockResolvedValueOnce([printer]);
      const recovery = await syncHATraySensors();
      expect(recovery.updated).toBe(3);
      expect(recovery.skipped).toBe(0);
      expect(mockSetState).toHaveBeenCalledTimes(3);
    });

    it('circuit-breaks remaining deletes on 401 auth errors and retains unattempted sensor IDs', async () => {
      settingsStore.set(PUBLISH_HA_TRAY_SENSORS_KEY, 'false');
      const tenSensors = Array.from({ length: 10 }, (_, i) => `sensor.spoolmansync_x1c_ams_1_tray_${i + 1}_spool`);
      settingsStore.set(PUBLISHED_HA_TRAY_SENSORS_KEY, JSON.stringify(tenSensors));

      mockDeleteState.mockRejectedValue(new Error('HA API error: 401 - Unauthorized (Bearer secret-tok)'));

      const result = await syncHATraySensors({ force: true });
      expect(mockDeleteState.mock.calls.length).toBeLessThan(10);
      expect(result.removed).toBe(0);
      expect(result.failed).toBe(10);
      expect(result.errorCode).toBe('auth');
      expect(result.error).toMatch(/authentication failed/i);
      expect(result.error).not.toContain('secret-tok');
      const expectedSorted = [...tenSensors].sort();
      expect(result.published).toEqual(expectedSorted);
      expect(parsePublishedHATraySensors(settingsStore.get(PUBLISHED_HA_TRAY_SENSORS_KEY))).toEqual(expectedSorted);
    });

    it('classifies Spoolman outages separately from Home Assistant errors and recognizes HA WS / refresh errors accurately', async () => {
      settingsStore.set(PUBLISH_HA_TRAY_SENSORS_KEY, 'true');
      const printer = makeBambuPrinter();

      // Spoolman down while HA is healthy -> must blame Spoolman, NOT Home Assistant
      mockDiscoverPrinters.mockResolvedValueOnce([printer]);
      const spoolmanDown = Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:7912'), { code: 'ECONNREFUSED' });
      mockGetSpools.mockRejectedValueOnce(new TypeError('fetch failed', { cause: spoolmanDown }));
      const spoolmanRes = await syncHATraySensors();
      expect(spoolmanRes.errorCode).toBe('unreachable');
      expect(spoolmanRes.error).toBe('Could not reach Spoolman.');

      // HA WebSocket auth error during discovery -> auth
      mockDiscoverPrinters.mockRejectedValueOnce(new Error('WebSocket authentication failed: invalid token'));
      mockGetSpools.mockResolvedValueOnce([]);
      const wsAuthRes = await syncHATraySensors();
      expect(wsAuthRes.errorCode).toBe('auth');
      expect(wsAuthRes.error).toMatch(/authentication failed/i);

      // HA WebSocket error / timeout -> unreachable
      mockDiscoverPrinters.mockRejectedValueOnce(new Error('WebSocket error: connect ECONNREFUSED'));
      mockGetSpools.mockResolvedValueOnce([]);
      const wsErrRes = await syncHATraySensors();
      expect(wsErrRes.errorCode).toBe('unreachable');
      expect(wsErrRes.error).toBe('Could not reach Home Assistant.');

      // HA token refresh 503 -> unreachable (not auth); 400 -> auth
      expect(haModule.isHAAuthError(new Error('Failed to refresh HA access token: 503 - Service Unavailable'))).toBe(false);
      expect(haModule.isHAOutageError(new Error('Failed to refresh HA access token: 503 - Service Unavailable'))).toBe(true);
      expect(haModule.isHAAuthError(new Error('Failed to refresh HA access token: 400 - invalid_grant'))).toBe(true);

      // WS HTTP upgrade 401/403 -> auth (not outage); premature WS close -> outage
      const ws401 = new Error('WebSocket error: Unexpected server response: 401');
      const ws403 = new Error('WebSocket error: Unexpected server response: 403');
      expect(haModule.isHAAuthError(ws401)).toBe(true);
      expect(haModule.isHAOutageError(ws401)).toBe(false);
      expect(haModule.isHAAuthError(ws403)).toBe(true);
      expect(haModule.isHAOutageError(ws403)).toBe(false);

      const wsClosed = new Error('WebSocket closed before response (code 1001: Going Away)');
      expect(haModule.isHAAuthError(wsClosed)).toBe(false);
      expect(haModule.isHAOutageError(wsClosed)).toBe(true);
    });

    it('clears cached payload digest when stale-sensor delete fails so unhiding the printer still re-publishes', async () => {
      settingsStore.set(PUBLISH_HA_TRAY_SENSORS_KEY, 'true');
      const printer = makeBambuPrinter();
      mockDiscoverPrinters.mockResolvedValue([printer]);
      mockGetSpools.mockResolvedValue([makeSpool()]);

      // Pass 1: publish 3 sensors
      const first = await syncHATraySensors();
      expect(first.updated).toBe(3);
      mockSetState.mockClear();

      // Hide printer and simulate deleteState timing out after HA already removed the entities
      settingsStore.set('hidden_printers', JSON.stringify([{ entryId: 'entry_x1c', title: 'X1C' }]));
      const timeoutErr = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      mockDeleteState.mockRejectedValue(timeoutErr);
      const hideRes = await syncHATraySensors();
      expect(hideRes.failed).toBe(3);

      // Unhide printer and run a regular (non-forced) sync: all 3 MUST re-POST instead of hitting stale cache
      settingsStore.delete('hidden_printers');
      mockDeleteState.mockReset().mockResolvedValue(undefined);
      const unhideRes = await syncHATraySensors();
      expect(unhideRes.updated).toBe(3);
      expect(unhideRes.skipped).toBe(0);
      expect(mockSetState).toHaveBeenCalledTimes(3);
    });
  });

  describe('/api/settings integration', () => {
    it('rejects non-boolean publish_ha_tray_sensors and maps unconfigured vs unreachable sync errors cleanly', async () => {
      const badBool = await settingsPost(makeJsonReq({ type: PUBLISH_HA_TRAY_SENSORS_KEY, enabled: 'true' }));
      expect(badBool.status).toBe(400);

      // Enable while HA is unconfigured -> sync_ha_tray_sensors returns 400 (not 502)
      settingsStore.set(PUBLISH_HA_TRAY_SENSORS_KEY, 'true');
      mockHAConnection = null;
      const unconfigured = await settingsPost(makeJsonReq({ type: 'sync_ha_tray_sensors' }));
      expect(unconfigured.status).toBe(400);

      // Unreachable HA returns 502 with sanitized error (never leaking internal IP)
      mockHAConnection = {
        url: 'http://10.1.2.3:8123',
        accessToken: 'tok',
        refreshToken: null,
        expiresAt: null,
        clientId: 'http://spoolmansync',
      };
      mockDiscoverPrinters.mockRejectedValueOnce(new Error('fetch failed: ECONNREFUSED 10.1.2.3:8123'));
      const unreachable = await settingsPost(makeJsonReq({ type: 'sync_ha_tray_sensors' }));
      expect(unreachable.status).toBe(502);
      const body = await unreachable.json();
      expect(body.error).not.toContain('10.1.2.3');
    });
    it('round-trips publish_ha_tray_sensors and sync_ha_tray_sensors in external and add-on modes', async () => {
      mockDiscoverPrinters.mockResolvedValue([
        makeBambuPrinter({
          ams_units: [
            {
              entity_id: 'sensor.h3c_ams_3h',
              name: AMS_3H_NAME,
              ams_number: AMS_3H_NUMBER,
              trays: [{ entity_id: 'sensor.h3c_ams_3h_tray_1', unique_id: 'H3C_AMS3H_T1', tray_number: 1 }],
            },
            {
              entity_id: 'sensor.p3c_ams_3p',
              name: AMS_3P_NAME,
              ams_number: AMS_3P_NUMBER,
              trays: [{ entity_id: 'sensor.p3c_ams_3p_tray_1', unique_id: 'P3C_AMS3P_T1', tray_number: 1 }],
            },
          ],
          external_spools: [],
        }),
      ]);
      mockGetSpools.mockResolvedValue([]);

      // Manual sync while disabled returns 400
      const syncDisabled = await settingsPost(makeJsonReq({ type: 'sync_ha_tray_sensors' }));
      expect(syncDisabled.status).toBe(400);

      // Enable via POST -> immediately pushes sensors
      const enableRes = await settingsPost(makeJsonReq({ type: PUBLISH_HA_TRAY_SENSORS_KEY, enabled: true }));
      expect(enableRes.status).toBe(200);
      const enableBody = await enableRes.json();
      expect(enableBody.publishHaTraySensors).toBe(true);
      expect(enableBody.publishedHaTraySensors).toEqual([
        'sensor.spoolmansync_x1c_00m09a350100123_ams_3h_tray_1_spool',
        'sensor.spoolmansync_x1c_00m09a350100123_ams_3p_tray_1_spool',
      ]);

      // GET reflects setting and published list in both external and add-on modes
      const extGet = await (await settingsGet()).json();
      expect(extGet.publishHaTraySensors).toBe(true);
      expect(extGet.publishedHaTraySensors).toHaveLength(2);

      mockIsAddonMode.mockReturnValue(true);
      const addonGet = await (await settingsGet()).json();
      expect(addonGet.publishHaTraySensors).toBe(true);
      expect(addonGet.publishedHaTraySensors).toHaveLength(2);

      // Manual sync when enabled returns 200 and force-updates sensors
      mockSetState.mockClear();
      const syncEnabled = await settingsPost(makeJsonReq({ type: 'sync_ha_tray_sensors' }));
      expect(syncEnabled.status).toBe(200);
      expect(mockSetState).toHaveBeenCalledTimes(2);

      // Disable via POST -> removes sensors
      const disableRes = await settingsPost(makeJsonReq({ type: PUBLISH_HA_TRAY_SENSORS_KEY, enabled: false }));
      expect(disableRes.status).toBe(200);
      const disableBody = await disableRes.json();
      expect(disableBody.publishHaTraySensors).toBe(false);
      expect(disableBody.publishedHaTraySensors).toEqual([]);
      expect(disableBody.removed).toBe(2);
    });
  });
});
