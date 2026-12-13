import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HomeAssistantClient,
  isGlobalStatesFallbackError,
  type HAState,
} from './api/homeassistant';

function makeState(entity_id: string, state: string, attributes: Record<string, unknown> = {}): HAState {
  return {
    entity_id,
    state,
    attributes,
    last_changed: '2026-12-13T00:00:00Z',
    last_updated: '2026-12-13T00:00:00Z',
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('isGlobalStatesFallbackError', () => {
  it('returns true for HA 5xx errors, JSON SyntaxError, and timeouts', () => {
    expect(isGlobalStatesFallbackError(new Error('HA API error: 500 - 500 Internal Server Error'))).toBe(true);
    expect(isGlobalStatesFallbackError(new Error('HA API error: 502 - Bad Gateway'))).toBe(true);
    expect(isGlobalStatesFallbackError(new Error('HA API error: 504 - Gateway Timeout'))).toBe(true);
    expect(isGlobalStatesFallbackError(new SyntaxError('Unexpected end of JSON input'))).toBe(true);

    const timeoutErr = new Error('The operation timed out');
    timeoutErr.name = 'TimeoutError';
    expect(isGlobalStatesFallbackError(timeoutErr)).toBe(true);

    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    expect(isGlobalStatesFallbackError(abortErr)).toBe(true);
  });

  it('returns false for auth errors, 4xx errors, spoofed bodies, and network failures', () => {
    expect(isGlobalStatesFallbackError(new Error('HA API error: 401 - Unauthorized'))).toBe(false);
    expect(isGlobalStatesFallbackError(new Error('HA API error: 403 - Forbidden'))).toBe(false);
    expect(isGlobalStatesFallbackError(new Error('HA API error: 404 - Not Found'))).toBe(false);
    expect(isGlobalStatesFallbackError(new Error('HA API error: 400 - HA API error: 500'))).toBe(false);
    expect(isGlobalStatesFallbackError(new TypeError('fetch failed'))).toBe(false);
    expect(isGlobalStatesFallbackError(new Error('connect ECONNREFUSED 127.0.0.1:8123'))).toBe(false);
    expect(isGlobalStatesFallbackError(null)).toBe(false);
    expect(isGlobalStatesFallbackError(undefined)).toBe(false);
  });
});

describe('HomeAssistantClient.getStatesForEntities', () => {
  it('trims and deduplicates entity IDs, enforces bounded concurrency, skips 404s, and allows 255-char IDs', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    let inFlight = 0;
    let maxInFlight = 0;
    const longId = `sensor.${'a'.repeat(248)}`; // 255 chars (HA MAX_LENGTH_STATE_ENTITY_ID)

    const getStateSpy = vi.spyOn(client, 'getState').mockImplementation(async (id: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      if (id === 'sensor.missing') {
        throw new Error('HA API error: 404 - 404: Not Found');
      }
      return makeState(id, 'ok');
    });

    const ids = [
      ...Array.from({ length: 15 }, (_, i) => `sensor.s_${i}`),
      '  sensor.s_0  ',
      longId,
      'sensor.missing',
      '   ',
      '',
    ];
    const states = await client.getStatesForEntities(ids);

    expect(getStateSpy).toHaveBeenCalledTimes(17);
    expect(maxInFlight).toBeLessThanOrEqual(10);
    expect(states).toHaveLength(16);
    expect(states.some((s) => s.entity_id === longId)).toBe(true);
  });

  it('keeps working when one entity throws 500 while others succeed', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.spyOn(client, 'getState').mockImplementation(async (id: string) => {
      if (id === 'sensor.broken') {
        throw new Error('HA API error: 500 - Type is not JSON serializable: sentinel');
      }
      return makeState(id, 'idle');
    });

    const states = await client.getStatesForEntities(['sensor.good', 'sensor.broken']);
    expect(states.map((s) => s.entity_id)).toEqual(['sensor.good']);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('sensor.broken'));
  });

  it('rethrows when every non-404 entity fails with 500 so complete failures are not masked', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.spyOn(client, 'getState').mockRejectedValue(new Error('HA API error: 500 - Internal Server Error'));

    await expect(client.getStatesForEntities(['sensor.a', 'sensor.b']))
      .rejects.toThrow('HA API error: 500');
  });

  it('returns empty array when all requested entities are 404', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    vi.spyOn(client, 'getState').mockRejectedValue(new Error('HA API error: 404 - Not Found'));

    await expect(client.getStatesForEntities(['sensor.offline_1'])).resolves.toEqual([]);
  });

  it('aborts remaining queued entities and rethrows on 401/403 even after earlier entities succeeded', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    const ids = Array.from({ length: 25 }, (_, i) => `sensor.s_${i}`);

    for (const status of [401, 403]) {
      let calls = 0;
      const spy = vi.spyOn(client, 'getState').mockImplementation(async (id: string) => {
        calls++;
        if (id === 'sensor.s_0') return makeState(id, 'ok');
        if (id === 'sensor.s_1') throw new Error(`HA API error: ${status} - Denied`);
        await new Promise((r) => setTimeout(r, 15));
        return makeState(id, 'ok');
      });

      await expect(client.getStatesForEntities(ids)).rejects.toThrow(`HA API error: ${status}`);
      // Wave 1 starts at most 10 concurrent calls (plus at most 1 sync microtask pickup for s_0);
      // remaining queued entities (12..25) must never be started.
      expect(calls).toBeLessThanOrEqual(11);
      spy.mockRestore();
    }
  });

  it('fails fast on expired/revoked OAuth refresh token upfront with only one /auth/token call', async () => {
    const expiredAt = new Date(Date.now() - 10_000);
    const client = new HomeAssistantClient('http://ha.local:8123', 'expired-tok', 'revoked-refresh', expiredAt, false, 'http://spoolmansync', false);
    const fetchMock = vi.fn().mockResolvedValue(new Response('invalid_grant', { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);

    const ids = Array.from({ length: 25 }, (_, i) => `sensor.s_${i}`);
    await expect(client.getStatesForEntities(ids))
      .rejects.toThrow('Failed to refresh HA access token: 400 - invalid_grant');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('http://ha.local:8123/auth/token');
  });

  it('aborts and rethrows on mid-batch OAuth token refresh failure even after earlier entities succeeded', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    const ids = Array.from({ length: 25 }, (_, i) => `sensor.s_${i}`);
    let calls = 0;

    vi.spyOn(client, 'getState').mockImplementation(async (id: string) => {
      calls++;
      if (id === 'sensor.s_0') return makeState(id, 'ok');
      if (id === 'sensor.s_1') throw new Error('Failed to refresh HA access token: 400 - invalid_grant');
      await new Promise((r) => setTimeout(r, 15));
      return makeState(id, 'ok');
    });

    await expect(client.getStatesForEntities(ids)).rejects.toThrow('Failed to refresh HA access token: 400');
    expect(calls).toBeLessThanOrEqual(11);
  });

  it('aborts and rethrows on mid-batch HA outages (503, network error, TimeoutError) even after earlier entities succeeded', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    const ids = Array.from({ length: 25 }, (_, i) => `sensor.s_${i}`);
    const timeoutErr = new DOMException('Request timed out', 'TimeoutError');

    for (const outageErr of [
      new Error('HA API error: 503 - Service Unavailable'),
      new TypeError('fetch failed'),
      timeoutErr,
    ]) {
      let calls = 0;
      const spy = vi.spyOn(client, 'getState').mockImplementation(async (id: string) => {
        calls++;
        if (id === 'sensor.s_0') return makeState(id, 'ok');
        if (id === 'sensor.s_1') throw outageErr;
        await new Promise((r) => setTimeout(r, 15));
        return makeState(id, 'ok');
      });

      await expect(client.getStatesForEntities(ids)).rejects.toBe(outageErr);
      expect(calls).toBeLessThanOrEqual(11);
      spy.mockRestore();
    }
  });

  it('enforces the overall batch timeout and cancels in-flight signals', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    vi.spyOn(client, 'getState').mockImplementation((_id: string, signal?: AbortSignal) =>
      new Promise((_resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      })
    );

    await expect(client.getStatesForEntities(['sensor.hang_1', 'sensor.hang_2'], 40))
      .rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('wires real getState -> fetch (255-char pathSegment, invalid 256-char isolation, 404/500, and AbortSignal cancellation)', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const longValidId = `sensor.${'a'.repeat(248)}`; // 255 chars
    const tooLongId = `sensor.${'b'.repeat(249)}`; // 256 chars -> pathSegment throws

    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith(`/states/${longValidId}`)) {
        return new Response(JSON.stringify(makeState(longValidId, 'ok')), { status: 200 });
      }
      if (url.endsWith('/states/sensor.missing')) {
        return new Response('Not Found', { status: 404 });
      }
      if (url.endsWith('/states/sensor.broken')) {
        return new Response('sentinel error', { status: 500 });
      }
      return new Response('Unexpected', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const states = await client.getStatesForEntities([longValidId, tooLongId, 'sensor.missing', 'sensor.broken']);
    expect(states.map((s) => s.entity_id)).toEqual([longValidId]);
    expect(fetchMock).toHaveBeenCalledTimes(3); // tooLongId rejected before fetch()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(tooLongId));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('sensor.broken'));

    // Mid-batch 401 cancels in-flight sibling fetch via AbortSignal
    let siblingSignal: AbortSignal | undefined;
    const abortFetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/states/sensor.slow')) {
        siblingSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          siblingSignal?.addEventListener('abort', () => reject(siblingSignal!.reason), { once: true });
        });
      }
      return Promise.resolve(new Response('Unauthorized', { status: 401 }));
    });
    vi.stubGlobal('fetch', abortFetchMock);

    await expect(client.getStatesForEntities(['sensor.slow', 'sensor.unauth']))
      .rejects.toThrow('HA API error: 401');
    expect(siblingSignal?.aborted).toBe(true);
  });
});

describe('HomeAssistantClient.discoverPrinters global /api/states 500 fallback', () => {
  const sampleRegistry = {
    devices: [
      {
        id: 'dev_p1s',
        identifiers: [['bambu_lab', '01P00C640202185']] as [string, string][],
        via_device_id: null,
        manufacturer: 'Bambu Lab',
        model: 'P1S',
        name: 'P1S',
        name_by_user: null,
        config_entry_id: 'entry_p1s',
      },
      {
        id: 'dev_ams1',
        identifiers: [['bambu_lab', 'AMS001']] as [string, string][],
        via_device_id: 'dev_p1s',
        manufacturer: 'Bambu Lab',
        model: 'AMS 2 Pro',
        name: 'P1S_01P00C640202185_AMS_1',
        name_by_user: null,
        config_entry_id: 'entry_p1s',
      },
      {
        id: 'dev_proxmox',
        identifiers: [['proxmoxve', 'pve_node1']] as [string, string][],
        via_device_id: null,
        manufacturer: 'Proxmox',
        model: 'Node',
        name: 'pve',
        name_by_user: null,
        config_entry_id: 'entry_proxmox',
      },
    ],
    entities: [
      {
        entity_id: 'sensor.p1s_print_status',
        platform: 'bambu_lab',
        device_id: 'dev_p1s',
        translation_key: 'print_status',
        translation_placeholders: null,
        disabled_by: null,
        unique_id: 'P1S_01P00C640202185_print_status',
      },
      {
        entity_id: 'sensor.p1s_ams_1_tray_1',
        platform: 'bambu_lab',
        device_id: 'dev_ams1',
        translation_key: 'tray_1',
        translation_placeholders: null,
        disabled_by: null,
        unique_id: 'P1S_01P00C640202185_AMS_1_tray_1',
      },
      {
        entity_id: 'sensor.p1s_ams_1_humidity',
        platform: 'bambu_lab',
        device_id: 'dev_ams1',
        translation_key: 'humidity',
        translation_placeholders: null,
        disabled_by: null,
        unique_id: 'P1S_01P00C640202185_AMS_1_humidity',
      },
      {
        entity_id: 'sensor.p1s_ams_1_temp',
        platform: 'bambu_lab',
        device_id: 'dev_ams1',
        translation_key: 'ams_temp',
        translation_placeholders: null,
        disabled_by: null,
        unique_id: 'P1S_01P00C640202185_AMS_1_temperature',
      },
      // Non-sensor Bambu entity (e.g. external heater threshold number) should not be fetched
      {
        entity_id: 'number.p1s_ams_1_heater_humidity_on',
        platform: 'bambu_lab',
        device_id: 'dev_ams1',
        translation_key: 'ams_heater_humidity_on',
        translation_placeholders: null,
        disabled_by: null,
        unique_id: 'P1S_01P00C640202185_AMS_1_heater_humidity_on',
      },
      // Disabled Bambu entity should not be fetched
      {
        entity_id: 'sensor.p1s_disabled',
        platform: 'bambu_lab',
        device_id: 'dev_p1s',
        translation_key: 'wifi_signal',
        translation_placeholders: null,
        disabled_by: 'user',
        unique_id: 'P1S_01P00C640202185_wifi_signal',
      },
      // Broken third-party Proxmox entity that crashes global /api/states with 500
      {
        entity_id: 'sensor.pve_tasks',
        platform: 'proxmoxve',
        device_id: 'dev_proxmox',
        translation_key: 'tasks',
        translation_placeholders: null,
        disabled_by: null,
        unique_id: 'proxmoxve_pve_tasks',
      },
    ],
  };

  it('falls back to per-entity state fetches for Bambu printers when GET /api/states returns HTTP 500', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.spyOn(client, 'getEntityAndDeviceRegistry').mockResolvedValue(sampleRegistry);
    vi.spyOn(client, 'getStates').mockRejectedValue(
      new Error('HA API error: 500 - 500 Internal Server Error: TypeError: Type is not JSON serializable: sentinel')
    );

    const stateById: Record<string, HAState> = {
      'sensor.p1s_print_status': makeState('sensor.p1s_print_status', 'idle'),
      'sensor.p1s_ams_1_tray_1': makeState('sensor.p1s_ams_1_tray_1', 'PLA', {
        name: 'PLA Basic Red',
        type: 'PLA',
        color: '#C12E1FFF',
      }),
      'sensor.p1s_ams_1_humidity': makeState('sensor.p1s_ams_1_humidity', '28', { device_class: 'humidity' }),
      'sensor.p1s_ams_1_temp': makeState('sensor.p1s_ams_1_temp', '24.5', {
        device_class: 'temperature',
        unit_of_measurement: '°C',
      }),
    };
    const getStateSpy = vi.spyOn(client, 'getState').mockImplementation(async (id: string) => {
      if (stateById[id]) return stateById[id];
      throw new Error('HA API error: 404 - Not Found');
    });

    const printers = await client.discoverPrinters();

    expect(printers).toHaveLength(1);
    expect(printers[0].name).toBe('P1S');
    expect(printers[0].ams_units).toHaveLength(1);
    expect(printers[0].ams_units[0].can_dry).toBe(true);
    expect(printers[0].ams_units[0].environment).toMatchObject({
      humidity_percent: 28,
      temperature: 24.5,
      temperature_unit: '°C',
    });
    expect(printers[0].ams_units[0].trays[0].name).toBe('PLA Basic Red');

    // Only enabled Bambu/Creality sensor.* entities were queried — never proxmoxve, disabled, or number.*
    const requestedIds = getStateSpy.mock.calls.map(([id]) => id);
    expect(requestedIds).toEqual([
      'sensor.p1s_print_status',
      'sensor.p1s_ams_1_tray_1',
      'sensor.p1s_ams_1_humidity',
      'sensor.p1s_ams_1_temp',
    ]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Global /api/states failed'));
  });

  it('falls back to per-entity state fetches for Creality (ha_creality_ws) printers when GET /api/states returns HTTP 500', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.spyOn(client, 'getEntityAndDeviceRegistry').mockResolvedValue({
      devices: [
        {
          id: 'dev_k2',
          identifiers: [['ha_creality_ws', 'k2plus']] as [string, string][],
          via_device_id: null,
          manufacturer: 'Creality',
          model: 'K2 Plus',
          name: 'K2 Plus',
          name_by_user: null,
          config_entry_id: 'entry_k2',
        },
      ],
      entities: [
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
          entity_id: 'sensor.k2_plus_cfs_box_1_humidity',
          platform: 'ha_creality_ws',
          device_id: 'dev_k2',
          translation_key: null,
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'k2_cfs_1_humidity',
        },
        {
          entity_id: 'number.k2_plus_cfs_box_1_humidity',
          platform: 'ha_creality_ws',
          device_id: 'dev_k2',
          translation_key: null,
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'k2_cfs_1_humidity_num',
        },
        {
          entity_id: 'sensor.pve_tasks',
          platform: 'proxmoxve',
          device_id: null,
          translation_key: null,
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'pve_tasks',
        },
      ],
    });
    vi.spyOn(client, 'getStates').mockRejectedValue(new Error('HA API error: 500 - sentinel'));

    const stateById: Record<string, HAState> = {
      'sensor.k2_plus_print_status': makeState('sensor.k2_plus_print_status', 'idle'),
      'sensor.k2_plus_cfs_box_1_slot_1_filament': makeState('sensor.k2_plus_cfs_box_1_slot_1_filament', 'Hyper PLA', {
        name: 'Hyper PLA Black',
        type: 'PLA',
        color_hex: '#0112233',
        box_id: 1,
        slot_id: 0,
      }),
      'sensor.k2_plus_cfs_box_1_humidity': makeState('sensor.k2_plus_cfs_box_1_humidity', '26'),
    };
    const getStateSpy = vi.spyOn(client, 'getState').mockImplementation(async (id: string) => {
      if (stateById[id]) return stateById[id];
      throw new Error('HA API error: 404 - Not Found');
    });

    const printers = await client.discoverPrinters();
    expect(printers).toHaveLength(1);
    expect(printers[0].brand).toBe('creality');
    expect(printers[0].ams_units[0].environment?.humidity_percent).toBe(26);
    expect(printers[0].ams_units[0].trays[0].name).toBe('Hyper PLA Black');
    expect(getStateSpy.mock.calls.map(([id]) => id)).toEqual([
      'sensor.k2_plus_print_status',
      'sensor.k2_plus_cfs_box_1_slot_1_filament',
      'sensor.k2_plus_cfs_box_1_humidity',
    ]);
  });

  it('does not fall back when GET /api/states fails with 401 Unauthorized or network error', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    vi.spyOn(client, 'getEntityAndDeviceRegistry').mockResolvedValue(sampleRegistry);
    const getStateSpy = vi.spyOn(client, 'getState');

    vi.spyOn(client, 'getStates').mockRejectedValueOnce(new Error('HA API error: 401 - Unauthorized'));
    await expect(client.discoverPrinters()).rejects.toThrow('HA API error: 401');
    expect(getStateSpy).not.toHaveBeenCalled();

    vi.spyOn(client, 'getStates').mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(client.discoverPrinters()).rejects.toThrow('fetch failed');
    expect(getStateSpy).not.toHaveBeenCalled();
  });

  it('ignores non-sensor number.* heater entities across device_class, explicit unique_id suffixes, and drying keys', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    vi.spyOn(client, 'getEntityAndDeviceRegistry').mockResolvedValue({
      devices: [
        sampleRegistry.devices[0],
        {
          ...sampleRegistry.devices[1],
          model: 'AMS', // classic AMS (cannot dry)
        },
      ],
      entities: [
        sampleRegistry.entities[0],
        sampleRegistry.entities[1],
        // Explicit unique_id suffixes ending in _humidity / _temperature with null translation_key
        {
          entity_id: 'number.p1s_ams_1_heater_turn_on_humidity',
          platform: 'bambu_lab',
          device_id: 'dev_ams1',
          translation_key: null,
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P1S_01P00C640202185_AMS_1_heater_turn_on_humidity',
        },
        {
          entity_id: 'number.p1s_ams_1_heater_max_temperature',
          platform: 'bambu_lab',
          device_id: 'dev_ams1',
          translation_key: null,
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P1S_01P00C640202185_AMS_1_heater_max_temperature',
        },
        // Non-sensor drying setpoint that would otherwise trigger drying_active / drying_entity_ids
        {
          entity_id: 'number.p1s_ams_1_drying_time',
          platform: 'bambu_lab',
          device_id: 'dev_ams1',
          translation_key: 'drying_time',
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'P1S_01P00C640202185_AMS_1_drying_time',
        },
      ],
    });
    vi.spyOn(client, 'getStates').mockResolvedValue([
      makeState('sensor.p1s_print_status', 'idle'),
      makeState('sensor.p1s_ams_1_tray_1', 'PLA', { name: 'PLA', type: 'PLA' }),
      makeState('number.p1s_ams_1_heater_turn_on_humidity', '45', { device_class: 'humidity' }),
      makeState('number.p1s_ams_1_heater_max_temperature', '55', { device_class: 'temperature', unit_of_measurement: '°C' }),
      makeState('number.p1s_ams_1_drying_time', '240', { unit_of_measurement: 'min' }),
    ]);

    const printers = await client.discoverPrinters();
    expect(printers[0].ams_units[0].environment).toBeUndefined();
    expect(printers[0].ams_units[0].can_dry).toBeUndefined();
  });
});

describe('HomeAssistantClient.getEnvironmentSensors global /api/states 500 fallback', () => {
  it('getEnvironmentSensorIdsViaTemplate parses text/plain JSON array from POST /api/template', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('["sensor.drybox_humidity","sensor.drybox_temp","number.not_a_sensor"]', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const ids = await client.getEnvironmentSensorIdsViaTemplate();
    expect(ids).toEqual(['sensor.drybox_humidity', 'sensor.drybox_temp']);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://supervisor/core/api/template',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('states.sensor'),
      })
    );
  });

  it('uses POST /api/template first to find humidity/temperature sensors (including non-registry YAML sensors) when GET /api/states returns 500', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.spyOn(client, 'getStates').mockRejectedValue(new Error('HA API error: 500 - sentinel'));
    const templateSpy = vi.spyOn(client, 'getEnvironmentSensorIdsViaTemplate').mockResolvedValue([
      'sensor.yaml_template_humidity',
      'sensor.drybox_temp',
    ]);
    const registrySpy = vi.spyOn(client, 'getEntityAndDeviceRegistry');
    const getStateSpy = vi.spyOn(client, 'getState').mockImplementation(async (id: string) => {
      if (id === 'sensor.yaml_template_humidity') {
        return makeState(id, '22', {
          device_class: 'humidity',
          friendly_name: 'YAML Drybox Humidity',
          unit_of_measurement: '%',
        });
      }
      if (id === 'sensor.drybox_temp') {
        return makeState(id, '25.1', {
          device_class: 'temperature',
          friendly_name: 'Drybox Temp',
          unit_of_measurement: '°C',
        });
      }
      throw new Error('HA API error: 500 - unexpected');
    });

    const result = await client.getEnvironmentSensors();
    expect(templateSpy).toHaveBeenCalledTimes(1);
    expect(registrySpy).not.toHaveBeenCalled();
    expect(result.humidity).toEqual([
      { entity_id: 'sensor.yaml_template_humidity', name: 'YAML Drybox Humidity', state: '22', unit: '%' },
    ]);
    expect(result.temperature).toEqual([
      { entity_id: 'sensor.drybox_temp', name: 'Drybox Temp', state: '25.1', unit: '°C' },
    ]);
    expect(getStateSpy.mock.calls.map(([id]) => id)).toEqual([
      'sensor.yaml_template_humidity',
      'sensor.drybox_temp',
    ]);
  });

  it('falls back to config/entity_registry/list (partial entries without device_class) + get_entries when /api/template fails', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.spyOn(client, 'getStates').mockRejectedValue(new Error('HA API error: 500 - sentinel'));
    vi.spyOn(client, 'getEnvironmentSensorIdsViaTemplate').mockRejectedValue(
      new Error('HA API error: 500 - template unavailable')
    );
    // Realistic HA config/entity_registry/list output: NO device_class or original_device_class
    vi.spyOn(client, 'getEntityAndDeviceRegistry').mockResolvedValue({
      devices: [],
      entities: [
        {
          entity_id: 'sensor.drybox_humidity',
          platform: 'esphome',
          device_id: null,
          translation_key: null,
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'drybox_h',
        },
        {
          entity_id: 'sensor.drybox_temp',
          platform: 'esphome',
          device_id: null,
          translation_key: null,
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'drybox_t',
        },
        {
          entity_id: 'sensor.pve_tasks',
          platform: 'proxmoxve',
          device_id: null,
          translation_key: null,
          translation_placeholders: null,
          disabled_by: null,
          unique_id: 'pve_tasks',
        },
        {
          entity_id: 'sensor.disabled_humidity',
          platform: 'esphome',
          device_id: null,
          translation_key: null,
          translation_placeholders: null,
          disabled_by: 'user',
          unique_id: 'disabled_h',
        },
      ],
    });
    const extSpy = vi.spyOn(client, 'getExtendedEntityRegistryEntries').mockResolvedValue({
      'sensor.drybox_humidity': {
        entity_id: 'sensor.drybox_humidity',
        platform: 'esphome',
        device_id: null,
        translation_key: null,
        translation_placeholders: null,
        disabled_by: null,
        unique_id: 'drybox_h',
        original_device_class: 'humidity',
      },
      'sensor.drybox_temp': {
        entity_id: 'sensor.drybox_temp',
        platform: 'esphome',
        device_id: null,
        translation_key: null,
        translation_placeholders: null,
        disabled_by: null,
        unique_id: 'drybox_t',
        device_class: 'temperature',
      },
      'sensor.pve_tasks': {
        entity_id: 'sensor.pve_tasks',
        platform: 'proxmoxve',
        device_id: null,
        translation_key: null,
        translation_placeholders: null,
        disabled_by: null,
        unique_id: 'pve_tasks',
        original_device_class: null,
      },
    });
    const getStateSpy = vi.spyOn(client, 'getState').mockImplementation(async (id: string) => {
      if (id === 'sensor.drybox_humidity') {
        return makeState(id, '22', {
          device_class: 'humidity',
          friendly_name: 'Drybox Humidity',
          unit_of_measurement: '%',
        });
      }
      if (id === 'sensor.drybox_temp') {
        return makeState(id, '25.1', {
          device_class: 'temperature',
          friendly_name: 'Drybox Temp',
          unit_of_measurement: '°C',
        });
      }
      throw new Error('HA API error: 500 - unexpected');
    });

    const result = await client.getEnvironmentSensors();
    expect(extSpy).toHaveBeenCalledWith([
      'sensor.drybox_humidity',
      'sensor.drybox_temp',
      'sensor.pve_tasks',
    ]);
    expect(result.humidity).toEqual([
      { entity_id: 'sensor.drybox_humidity', name: 'Drybox Humidity', state: '22', unit: '%' },
    ]);
    expect(result.temperature).toEqual([
      { entity_id: 'sensor.drybox_temp', name: 'Drybox Temp', state: '25.1', unit: '°C' },
    ]);
    expect(getStateSpy.mock.calls.map(([id]) => id)).toEqual([
      'sensor.drybox_humidity',
      'sensor.drybox_temp',
    ]);
  });

  it('propagates auth and network errors from /api/template without opening a WebSocket registry call', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    vi.spyOn(client, 'getStates').mockRejectedValue(new Error('HA API error: 500 - sentinel'));
    const registrySpy = vi.spyOn(client, 'getEntityAndDeviceRegistry');

    vi.spyOn(client, 'getEnvironmentSensorIdsViaTemplate').mockRejectedValueOnce(
      new Error('HA API error: 401 - Unauthorized')
    );
    await expect(client.getEnvironmentSensors()).rejects.toThrow('HA API error: 401');
    expect(registrySpy).not.toHaveBeenCalled();

    vi.spyOn(client, 'getEnvironmentSensorIdsViaTemplate').mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(client.getEnvironmentSensors()).rejects.toThrow('fetch failed');
    expect(registrySpy).not.toHaveBeenCalled();
  });

  it('getExtendedEntityRegistryEntries trims, deduplicates, chunks at 250, and merges responses including null entries', async () => {
    const client = new HomeAssistantClient('http://supervisor/core', 'token', null, null, false, 'http://spoolmansync', true);
    const wsMock = vi.fn().mockImplementation(async (commands: Array<{ type: string; entity_ids: string[] }>) =>
      commands.map((cmd, chunkIdx) => {
        const chunkResult: Record<string, unknown> = {};
        for (const id of cmd.entity_ids) {
          chunkResult[id] = id === 'sensor.e_0'
            ? null
            : {
                entity_id: id,
                platform: 'esphome',
                device_id: null,
                translation_key: null,
                translation_placeholders: null,
                disabled_by: null,
                unique_id: `uid_${chunkIdx}_${id}`,
                original_device_class: id === 'sensor.e_250' ? 'humidity' : null,
              };
        }
        return chunkResult;
      })
    );
    (client as unknown as { wsCommand: typeof wsMock }).wsCommand = wsMock;

    const rawIds = [
      ...Array.from({ length: 260 }, (_, i) => `sensor.e_${i}`),
      '  sensor.e_1  ',
      '',
    ];
    const merged = await client.getExtendedEntityRegistryEntries(rawIds);

    expect(wsMock).toHaveBeenCalledTimes(1);
    const sentCommands = wsMock.mock.calls[0][0] as Array<{ type: string; entity_ids: string[] }>;
    expect(sentCommands).toHaveLength(2);
    expect(sentCommands[0]).toEqual({
      type: 'config/entity_registry/get_entries',
      entity_ids: Array.from({ length: 250 }, (_, i) => `sensor.e_${i}`),
    });
    expect(sentCommands[1]).toEqual({
      type: 'config/entity_registry/get_entries',
      entity_ids: Array.from({ length: 10 }, (_, i) => `sensor.e_${250 + i}`),
    });
    expect(Object.keys(merged)).toHaveLength(260);
    expect(merged['sensor.e_0']).toBeNull();
    expect(merged['sensor.e_250']?.original_device_class).toBe('humidity');
  });
});
