import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpoolmanClient } from './api/spoolman';

afterEach(() => vi.unstubAllGlobals());

/**
 * A Spoolman with one spool (id 1) and one filament (id 10).
 * - From 0.22.0 Spoolman merges a spool PATCH's extra fields by key.
 * - From 0.26.0 Spoolman also merges a filament PATCH's extra fields by key
 *   and accepts `null` to delete an extra field value cleanly.
 * - Before those versions, PATCH replaced the whole extra map.
 */
function fakeSpoolman(version: string | null) {
  const snapshot = {
    active_tray: JSON.stringify('printer_tray_1'),
    tag: JSON.stringify('old-tag'),
    custom_note: JSON.stringify('old note'),
  };
  const filamentSnapshot = {
    bambu_profile_id: JSON.stringify('GFA00'),
    custom_filament_note: JSON.stringify('keep me'),
  };
  const state = {
    extra: { ...snapshot, tag: JSON.stringify('new-tag'), custom_note: JSON.stringify('new note') } as Record<string, string>,
    filamentExtra: { ...filamentSnapshot, custom_filament_note: JSON.stringify('updated elsewhere') } as Record<string, string>,
    patches: [] as Record<string, string | null>[],
    filamentPatches: [] as Record<string, string | null>[],
    measuredWeights: [] as number[],
  };
  const [major, minor] = (version ?? '0.0').split('.').map(Number);
  const mergesSpool = major > 0 || minor >= 22;
  const mergesFilament = major > 0 || minor >= 26;
  const supportsNullClear = major > 0 || minor >= 26;

  const applyExtraPatch = (
    current: Record<string, string>,
    patch: Record<string, string | null>,
    merges: boolean,
  ): Record<string, string> => {
    const next: Record<string, string> = merges ? { ...current } : {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) {
        if (!supportsNullClear) throw new Error('422 null rejected before 0.26');
        delete next[k];
      } else {
        next[k] = v;
      }
    }
    return next;
  };

  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    if (url.endsWith('/info')) {
      return version === null ? new Response('', { status: 500 }) : Response.json({ version });
    }
    if (url.endsWith('/field/filament')) {
      return Response.json([{ key: 'bambu_profile_id', name: 'Bambu Profile ID', field_type: 'text' }]);
    }
    if (url.endsWith('/spool/1/measure') && options.method === 'PUT') {
      const body = JSON.parse(options.body as string) as { weight: number };
      state.measuredWeights.push(body.weight);
      return Response.json({ id: 1, remaining_weight: Math.max(0, body.weight - 200), extra: state.extra });
    }
    if (url.endsWith('/filament/10') && options.method === 'PATCH') {
      const extra = JSON.parse(options.body as string).extra as Record<string, string | null>;
      state.filamentPatches.push(extra);
      state.filamentExtra = applyExtraPatch(state.filamentExtra, extra, mergesFilament);
      return Response.json({ id: 10, extra: state.filamentExtra });
    }
    if (url.endsWith('/filament/10')) {
      return Response.json({ id: 10, extra: filamentSnapshot });
    }
    if (options.method === 'PATCH') {
      const extra = JSON.parse(options.body as string).extra as Record<string, string | null>;
      state.patches.push(extra);
      state.extra = applyExtraPatch(state.extra, extra, mergesSpool);
      return Response.json({ id: 1, extra: state.extra });
    }
    if (url.endsWith('/spool')) return Response.json([{ id: 1, extra: state.extra }]);
    return Response.json({ id: 1, extra: snapshot });
  }));
  return state;
}

describe('tray writes preserve unrelated extra fields', () => {
  it('assign on Spoolman 0.22+ sends only the assignment, preserving other changes', async () => {
    const state = fakeSpoolman('0.27.1');

    const client = new SpoolmanClient('http://spoolman');
    await client.assignSpoolToTray(1, 'printer_tray_2');

    expect(state.patches).toEqual([{ active_tray: JSON.stringify('printer_tray_2') }]);
    expect(state.extra).toEqual({
      active_tray: JSON.stringify('printer_tray_2'),
      tag: JSON.stringify('new-tag'),
      custom_note: JSON.stringify('new note'),
    });
  });

  it('unassign on Spoolman 0.26+ clears active_tray with null, removing the key cleanly', async () => {
    const state = fakeSpoolman('0.27.1');

    const client = new SpoolmanClient('http://spoolman');
    await client.unassignSpoolFromTray(1);

    expect(state.patches).toEqual([{ active_tray: null }]);
    expect(state.extra).toEqual({
      tag: JSON.stringify('new-tag'),
      custom_note: JSON.stringify('new note'),
    });
  });

  it('unassign on Spoolman 0.22-0.25 clears active_tray with JSON empty string', async () => {
    const state = fakeSpoolman('0.25.0');

    const client = new SpoolmanClient('http://spoolman');
    await client.unassignSpoolFromTray(1);

    expect(state.patches).toEqual([{ active_tray: JSON.stringify('') }]);
    expect(state.extra).toEqual({
      active_tray: JSON.stringify(''),
      tag: JSON.stringify('new-tag'),
      custom_note: JSON.stringify('new note'),
    });
  });

  it.each(['0.21.0', null])(
    'sends every field back when Spoolman replaces the whole object (version %s)',
    async (version) => {
      const state = fakeSpoolman(version);

      await new SpoolmanClient('http://spoolman').assignSpoolToTray(1, 'printer_tray_2');

      expect(state.extra).toEqual({
        active_tray: JSON.stringify('printer_tray_2'),
        tag: JSON.stringify('old-tag'),
        custom_note: JSON.stringify('old note'),
      });
    },
  );

  it('stores a serial on Spoolman 0.22+ without rewriting the assignment', async () => {
    const state = fakeSpoolman('0.22.0');

    await new SpoolmanClient('http://spoolman').setSpoolTag(1, 'SERIAL1');

    expect(state.patches).toEqual([{ tag: JSON.stringify('SERIAL1') }]);
    expect(state.extra.active_tray).toBe(JSON.stringify('printer_tray_1'));
  });

  it('stores a serial on older Spoolman with the spool\'s other fields', async () => {
    const state = fakeSpoolman('0.21.0');

    await new SpoolmanClient('http://spoolman').setSpoolTag(1, 'SERIAL1');

    expect(state.extra).toEqual({
      active_tray: JSON.stringify('printer_tray_1'),
      tag: JSON.stringify('SERIAL1'),
      custom_note: JSON.stringify('old note'),
    });
  });
});

describe('filament extra field writes respect Spoolman 0.26 merge boundary', () => {
  it('merges per-key on Spoolman 0.26+ without overwriting concurrent edits', async () => {
    const state = fakeSpoolman('0.26.0');
    const client = new SpoolmanClient('http://spoolman');

    await client.setFilamentBambuProfile(10, 'GFB01');
    expect(state.filamentPatches).toEqual([{ bambu_profile_id: JSON.stringify('GFB01') }]);
    expect(state.filamentExtra).toEqual({
      bambu_profile_id: JSON.stringify('GFB01'),
      custom_filament_note: JSON.stringify('updated elsewhere'),
    });

    await client.setFilamentBambuProfile(10, '');
    expect(state.filamentPatches[1]).toEqual({ bambu_profile_id: null });
    expect(state.filamentExtra).toEqual({
      custom_filament_note: JSON.stringify('updated elsewhere'),
    });
  });

  it('sends the full filament extra map on Spoolman 0.22-0.25 so unrelated fields are not wiped', async () => {
    const state = fakeSpoolman('0.25.0');
    const client = new SpoolmanClient('http://spoolman');

    await client.setFilamentBambuProfile(10, 'GFB01');
    expect(state.filamentExtra).toEqual({
      bambu_profile_id: JSON.stringify('GFB01'),
      custom_filament_note: JSON.stringify('keep me'),
    });

    await client.setFilamentBambuProfile(10, '');
    expect(state.filamentExtra).toEqual({
      custom_filament_note: JSON.stringify('keep me'),
    });
  });
});

describe('measureSpool and checkConnectionDetailed', () => {
  it('sends gross scale weight to PUT /spool/{id}/measure', async () => {
    const state = fakeSpoolman('0.27.1');
    const updated = await new SpoolmanClient('http://spoolman').measureSpool(1, 750);
    expect(state.measuredWeights).toEqual([750]);
    expect(updated.remaining_weight).toBe(550);
  });

  it('surfaces SPOOLMAN_ALLOWED_HOSTS refusals clearly on HTTP 400', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ message: 'Request refused: list it in SPOOLMAN_ALLOWED_HOSTS.' }),
      { status: 400 }
    )));
    const result = await new SpoolmanClient('https://spoolman.example.com').checkConnectionDetailed();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('SPOOLMAN_ALLOWED_HOSTS');
  });
});
