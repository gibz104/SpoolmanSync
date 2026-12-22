import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/db', () => ({ default: {} }));
const mockCreateActivityLog = vi.fn();
vi.mock('@/lib/activity-log', () => ({
  createActivityLog: (...args: unknown[]) => mockCreateActivityLog(...args),
}));

import { HomeAssistantClient, type HAPrinter } from '@/lib/api/homeassistant';
import { spoolEvents, SPOOL_UPDATED, type SpoolUpdateEvent } from '@/lib/events';
import { POST as readRfidPost } from '@/app/api/printers/read-rfid/route';

function makePrinters(bambuState = 'idle'): HAPrinter[] {
  return [
    {
      brand: 'bambu_lab',
      entity_id: 'sensor.x1c_print_status',
      name: 'X1C',
      state: bambuState,
      prefix: 'x1c_serial',
      ams_units: [
        {
          entity_id: 'sensor.x1c_ams_1_humidity',
          name: 'AMS 1',
          ams_number: 1,
          trays: [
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
    },
    {
      brand: 'creality',
      entity_id: 'sensor.k2_print_status',
      name: 'K2 Plus',
      state: 'idle',
      prefix: 'k2_plus',
      ams_units: [
        {
          entity_id: 'sensor.k2_cfs_1',
          name: 'CFS 1',
          ams_number: 1,
          trays: [
            {
              entity_id: 'sensor.k2_cfs_box_1_slot_1_filament',
              unique_id: 'k2_cfs_box_1_slot_1',
              tray_number: 1,
            },
          ],
        },
      ],
      external_spools: [],
    },
  ];
}

function makeReq(body: unknown): NextRequest {
  return new NextRequest('http://localhost/api/printers/read-rfid', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('POST /api/printers/read-rfid', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockCreateActivityLog.mockReset().mockResolvedValue({});
  });

  it('calls bambu_lab.read_rfid with the tray entity_id, logs activity, and emits silent refresh', async () => {
    const mockClient = {
      discoverPrinters: vi.fn().mockResolvedValue(makePrinters('idle')),
      callService: vi.fn().mockResolvedValue({}),
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(mockClient as unknown as HomeAssistantClient);

    const events: SpoolUpdateEvent[] = [];
    const unsub = spoolEvents.on(SPOOL_UPDATED, (e) => events.push(e as SpoolUpdateEvent));
    try {
      const res = await readRfidPost(makeReq({ trayId: 'X1C_SERIAL_AMS1_tray_2' }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        success: true,
        entityId: 'sensor.x1c_ams_1_tray_2',
        trayLabel: 'AMS 1 Tray 2',
      });
      expect(mockClient.callService).toHaveBeenCalledWith('bambu_lab', 'read_rfid', {
        entity_id: 'sensor.x1c_ams_1_tray_2',
      });
      expect(mockCreateActivityLog).toHaveBeenCalledWith(expect.objectContaining({
        type: 'bambu_rfid_read',
      }));
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('refresh');
    } finally {
      unsub();
    }
  });

  it('rejects external spools, Creality trays, unknown trays, and invalid bodies', async () => {
    const mockClient = {
      discoverPrinters: vi.fn().mockResolvedValue(makePrinters('idle')),
      callService: vi.fn(),
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(mockClient as unknown as HomeAssistantClient);

    expect((await readRfidPost(makeReq('{invalid'))).status).toBe(400);
    expect((await readRfidPost(makeReq({ trayId: '' }))).status).toBe(400);

    const extRes = await readRfidPost(makeReq({ trayId: 'X1C_SERIAL_ExternalSpool_external_spool' }));
    expect(extRes.status).toBe(400);
    expect((await extRes.json()).error).toMatch(/External spools/i);

    const crealityRes = await readRfidPost(makeReq({ trayId: 'k2_cfs_box_1_slot_1' }));
    expect(crealityRes.status).toBe(400);
    expect((await crealityRes.json()).error).toMatch(/Bambu Lab AMS/i);

    const missingRes = await readRfidPost(makeReq({ trayId: 'does_not_exist' }));
    expect(missingRes.status).toBe(404);
    expect(mockClient.callService).not.toHaveBeenCalled();
  });

  it.each(['running', 'printing', 'prepare', 'pause', 'offline', 'unavailable'])(
    'blocks RFID re-read when printer state is %s',
    async (state) => {
      const mockClient = {
        discoverPrinters: vi.fn().mockResolvedValue(makePrinters(state)),
        callService: vi.fn(),
      };
      vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(mockClient as unknown as HomeAssistantClient);

      const res = await readRfidPost(makeReq({ trayId: 'sensor.x1c_ams_1_tray_2' }));
      expect(res.status).toBe(400);
      expect(mockClient.callService).not.toHaveBeenCalled();
    }
  );

  it('surfaces HA 400 validation messages and hides raw 500 details', async () => {
    const mockClient = {
      discoverPrinters: vi.fn().mockResolvedValue(makePrinters('idle')),
      callService: vi.fn()
        .mockRejectedValueOnce(new Error('HA API error: 400 - {"message":"Action bambu_lab.read_rfid not found."}'))
        .mockRejectedValueOnce(new Error('ECONNREFUSED 10.0.0.5:8123 secret')),
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(mockClient as unknown as HomeAssistantClient);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const err400 = await readRfidPost(makeReq({ trayId: 'X1C_SERIAL_AMS1_tray_2' }));
    expect(err400.status).toBe(400);
    expect(await err400.json()).toEqual({ error: 'Action bambu_lab.read_rfid not found.' });

    const err500 = await readRfidPost(makeReq({ trayId: 'X1C_SERIAL_AMS1_tray_2' }));
    expect(err500.status).toBe(500);
    const body = await err500.json();
    expect(body.error).toBe('Failed to request RFID re-read');
    expect(body.error).not.toContain('10.0.0.5');

    // Non-JSON HA 422 response falls back to generic rejected-command error
    mockClient.callService.mockRejectedValueOnce(new Error('HA API error: 422 - Unprocessable Entity'));
    const err422 = await readRfidPost(makeReq({ trayId: 'X1C_SERIAL_AMS1_tray_2' }));
    expect(err422.status).toBe(500);
    expect((await err422.json()).error).toMatch(/rejected the RFID re-read command/i);
  });
});
