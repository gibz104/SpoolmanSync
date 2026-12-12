import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mockSettingsFindUnique = vi.fn();
const mockSettingsUpsert = vi.fn();
vi.mock('@/lib/db', () => ({
  default: {
    settings: {
      findUnique: (...args: unknown[]) => mockSettingsFindUnique(...args),
      upsert: (...args: unknown[]) => mockSettingsUpsert(...args),
    },
  },
}));
vi.mock('@/lib/usage/tracker', () => ({
  refreshUsagePrinters: vi.fn(),
}));

const { HomeAssistantClient } = await import('@/lib/api/homeassistant');
const { GET, POST } = await import('@/app/api/printers/setup/route');

describe('GET /api/printers/setup domain failure & hidden printer pruning', () => {
  beforeEach(() => {
    mockSettingsFindUnique.mockReset();
    mockSettingsUpsert.mockReset();
    mockSettingsUpsert.mockResolvedValue({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prunes stale hidden entries on healthy Bambu-only installs where Creality returns 200 []', async () => {
    mockSettingsFindUnique.mockResolvedValue({
      key: 'hidden_printers',
      value: JSON.stringify([
        { entryId: 'e_bambu_hidden', title: 'Hidden X1C' },
        { entryId: 'e_removed', title: 'Deleted Printer' },
      ]),
    });

    const mockClient = {
      getConfigEntries: vi.fn(async (domain: string) => {
        if (domain === 'bambu_lab') {
          return [
            { entry_id: 'e_bambu_visible', title: 'Visible X1C' },
            { entry_id: 'e_bambu_hidden', title: 'Hidden X1C' },
          ];
        }
        return [];
      }),
      getEntityAndDeviceRegistry: vi.fn().mockResolvedValue({
        devices: [
          { id: 'd1', model: 'X1C', config_entry_id: 'e_bambu_visible' },
          { id: 'd2', model: 'X1C', config_entry_id: 'e_bambu_hidden' },
        ],
        entities: [
          { platform: 'bambu_lab', device_id: 'd1', translation_key: 'print_status', unique_id: 'x1_ps' },
          { platform: 'bambu_lab', device_id: 'd2', translation_key: 'print_status', unique_id: 'x2_ps' },
        ],
      }),
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(
      mockClient as unknown as InstanceType<typeof HomeAssistantClient>,
    );

    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.entries.map((e: { entry_id: string }) => e.entry_id)).toEqual(['e_bambu_visible']);
    expect(body.hiddenEntries.map((e: { entry_id: string }) => e.entry_id)).toEqual(['e_bambu_hidden']);
    expect(mockSettingsUpsert).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(mockSettingsUpsert.mock.calls[0][0].update.value);
    expect(saved).toEqual([{ entryId: 'e_bambu_hidden', title: 'Hidden X1C' }]);
  });

  it('skips stale hidden printer pruning when any domain query fails transiently', async () => {
    mockSettingsFindUnique.mockResolvedValue({
      key: 'hidden_printers',
      value: JSON.stringify([
        { entryId: 'e_bambu_hidden', title: 'Hidden X1C' },
        { entryId: 'e_creality_hidden', title: 'Hidden K2 Plus' },
      ]),
    });

    const mockClient = {
      getConfigEntries: vi.fn(async (domain: string) => {
        if (domain === 'bambu_lab') {
          return [
            { entry_id: 'e_bambu_visible', title: 'Visible X1C' },
            { entry_id: 'e_bambu_hidden', title: 'Hidden X1C' },
          ];
        }
        throw new Error('HA API error: 500 timeout');
      }),
      getEntityAndDeviceRegistry: vi.fn().mockResolvedValue({
        devices: [
          { id: 'd1', model: 'X1C', config_entry_id: 'e_bambu_visible' },
          { id: 'd2', model: 'X1C', config_entry_id: 'e_bambu_hidden' },
        ],
        entities: [
          { platform: 'bambu_lab', device_id: 'd1', translation_key: 'print_status', unique_id: 'x1_ps' },
          { platform: 'bambu_lab', device_id: 'd2', translation_key: 'print_status', unique_id: 'x2_ps' },
        ],
      }),
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(
      mockClient as unknown as InstanceType<typeof HomeAssistantClient>,
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const res = await GET();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.entries.map((e: { entry_id: string }) => e.entry_id)).toEqual(['e_bambu_visible']);
      expect(body.hiddenEntries.map((e: { entry_id: string }) => e.entry_id)).toEqual(['e_bambu_hidden']);
      // Must NOT prune e_creality_hidden because ha_creality_ws failed transiently
      expect(mockSettingsUpsert).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('returns 502 without pruning hidden printers when every supported domain fails', async () => {
    mockSettingsFindUnique.mockResolvedValue({
      key: 'hidden_printers',
      value: JSON.stringify([{ entryId: 'e_bambu_hidden', title: 'Hidden X1C' }]),
    });

    const mockClient = {
      getConfigEntries: vi.fn(async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8123');
      }),
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(
      mockClient as unknown as InstanceType<typeof HomeAssistantClient>,
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const res = await GET();
      expect(res.status).toBe(502);
      expect(mockSettingsUpsert).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('POST /api/printers/setup error sanitization', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs the underlying error server-side and returns a generic 500 message instead of raw error.message', async () => {
    const mockClient = {
      continueConfigFlow: vi.fn().mockRejectedValue(
        new Error('HA internal stack leak: bearer=secret-token http://10.0.0.5:8123'),
      ),
    };
    vi.spyOn(HomeAssistantClient, 'fromConnection').mockResolvedValue(
      mockClient as unknown as InstanceType<typeof HomeAssistantClient>,
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const res = await POST(new NextRequest('http://localhost/api/printers/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'continue', flowId: 'flow_123', userInput: {} }),
      }));
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toBe('Failed to process printer setup request');
      expect(body.error).not.toContain('secret-token');
      expect(body.error).not.toContain('10.0.0.5');
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
