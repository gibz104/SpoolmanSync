import { describe, it, expect, vi } from 'vitest';
import {
  buildCrealityMaterialPayload,
  crealityWritebackSkipReason,
  isCrealityTrayWritebackEligible,
  resolveCrealityColor,
  syncSpoolToCrealitySlot,
} from './creality-writeback';
import type { Spool } from './api/spoolman';

function makeSpool(overrides: Partial<Spool['filament']> = {}): Spool {
  return {
    id: 9,
    remaining_weight: 730,
    used_weight: 270,
    initial_weight: 1000,
    registered: '2026-01-01T00:00:00Z',
    archived: false,
    extra: {},
    filament: {
      id: 109,
      name: 'Hyper PLA Crimson Red',
      material: 'PLA',
      color_hex: 'D62728',
      multi_color_hexes: null,
      multi_color_direction: null,
      density: 1.24,
      diameter: 1.75,
      vendor: { id: 5, name: 'Creality', registered: '2026-01-01' },
      ...overrides,
    },
  };
}

describe('isCrealityTrayWritebackEligible & crealityWritebackSkipReason', () => {
  it('allows Creality CFS slots with valid device_id, box_id, and 0-3 slot_id when idle', () => {
    const printer = { brand: 'creality' as const, state: 'idle', device_id: 'dev_k2' };
    const slot = { creality_box_id: 1, creality_slot_id: 2 };
    expect(isCrealityTrayWritebackEligible(printer, slot)).toBe(true);
    expect(crealityWritebackSkipReason(printer, slot)).toBeNull();
  });

  it('rejects Bambu printers, virtual printers, missing ids, and out-of-range slot_id', () => {
    expect(isCrealityTrayWritebackEligible({ brand: 'bambu_lab', device_id: 'd1' }, { creality_box_id: 1, creality_slot_id: 0 })).toBe(false);
    expect(isCrealityTrayWritebackEligible({ brand: 'creality', device_id: 'd1', is_virtual: true }, { creality_box_id: 1, creality_slot_id: 0 })).toBe(false);
    expect(isCrealityTrayWritebackEligible({ brand: 'creality', device_id: undefined }, { creality_box_id: 1, creality_slot_id: 0 })).toBe(false);
    expect(isCrealityTrayWritebackEligible({ brand: 'creality', device_id: 'd1' }, { creality_box_id: 1, creality_slot_id: 4 })).toBe(false);
  });

  it('skips write-back while printer is busy', () => {
    const reason = crealityWritebackSkipReason(
      { brand: 'creality', state: 'printing', device_id: 'dev_k2' },
      { creality_box_id: 1, creality_slot_id: 0 }
    );
    expect(reason).toMatch(/busy|idle/i);
  });
});

describe('buildCrealityMaterialPayload & resolveCrealityColor', () => {
  it('builds a clean set_cfs_material payload with lowercase #rrggbb color and never sends rfid', () => {
    const payload = buildCrealityMaterialPayload('dev_k2', 1, 0, makeSpool({ settings_extruder_temp: 215 }));
    expect(payload).toEqual({
      device_id: 'dev_k2',
      box_id: 1,
      slot_id: 0,
      type: 'PLA',
      name: 'Hyper PLA Crimson Red',
      vendor: 'Creality',
      color: '#d62728',
      min_temp: 200,
      max_temp: 230,
    });
    expect('rfid' in payload).toBe(false);
  });

  it('omits color for multi-color or missing color filaments instead of sending invalid hex', () => {
    expect(resolveCrealityColor(makeSpool({ color_hex: null, multi_color_hexes: 'ff0000,00ff00' }))).toBeUndefined();
    expect(resolveCrealityColor(makeSpool({ color_hex: null, multi_color_hexes: null }))).toBeUndefined();
    const payload = buildCrealityMaterialPayload('dev_k2', 2, 3, makeSpool({ color_hex: null, multi_color_hexes: 'ff0000,00ff00' }));
    expect(payload.color).toBeUndefined();
  });

  it('clamps min_temp to 150-300 and max_temp to 150-350', () => {
    const hot = buildCrealityMaterialPayload('dev_k2', 1, 1, makeSpool({ material: 'PPS-CF', settings_extruder_temp: 330 }));
    expect(hot.min_temp).toBe(300);
    expect(hot.max_temp).toBe(345);
  });
});

describe('syncSpoolToCrealitySlot', () => {
  it('calls ha_creality_ws.set_cfs_material and reports success', async () => {
    const callService = vi.fn().mockResolvedValue(undefined);
    const res = await syncSpoolToCrealitySlot(
      { callService },
      { brand: 'creality', state: 'idle', device_id: 'dev_k2' },
      { creality_box_id: 1, creality_slot_id: 2 },
      makeSpool()
    );
    expect(res.attempted).toBe(true);
    expect(res.ok).toBe(true);
    expect(callService).toHaveBeenCalledWith('ha_creality_ws', 'set_cfs_material', expect.objectContaining({
      device_id: 'dev_k2',
      box_id: 1,
      slot_id: 2,
      type: 'PLA',
      color: '#d62728',
    }));
  });

  it('returns non-throwing error result when HA rejects the service call', async () => {
    const callService = vi.fn().mockRejectedValue(new Error('HA API error: 400 Bad Request'));
    const res = await syncSpoolToCrealitySlot(
      { callService },
      { brand: 'creality', state: 'idle', device_id: 'dev_k2' },
      { creality_box_id: 1, creality_slot_id: 0 },
      makeSpool()
    );
    expect(res.attempted).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/ha_creality_ws/i);
  });
});
