import { describe, it, expect, vi } from 'vitest';
import type { Spool } from '@/lib/api/spoolman';
import { normalizeTagUid, parseScanLink, scanTargetPath, slotKeyFromSegment, slotPath } from './scan-codes';
import { resolveScanCode } from './scan-resolve';

const spool = (id: number, extra: Record<string, string> = {}) => ({ id, extra, archived: false }) as unknown as Spool;

describe('parseScanLink', () => {
  it('reads SpoolmanSync and Spoolman spool and filament links (including v2 ?sel= URLs)', () => {
    expect(parseScanLink('https://sync.example.com/scan/spool/12')).toEqual({ kind: 'spool', id: 12 });
    expect(parseScanLink('web+spoolman:s-7')).toEqual({ kind: 'spool', id: 7 });
    expect(parseScanLink('WEB+SPOOLMAN:S-7')).toEqual({ kind: 'spool', id: 7 });
    expect(parseScanLink('http://192.168.1.5:7912/spool/show/31')).toEqual({ kind: 'spool', id: 31 });
    expect(parseScanLink('http://192.168.1.5:7912/?dir=asc&sel=spool:45')).toEqual({ kind: 'spool', id: 45 });
    expect(parseScanLink('http://192.168.1.5:7912/?sel=spool%3A46')).toEqual({ kind: 'spool', id: 46 });
    expect(parseScanLink('http://192.168.1.5:7912/filament/show/8')).toEqual({ kind: 'filament', id: 8 });
    expect(parseScanLink('WEB+SPOOLMAN:F-9')).toEqual({ kind: 'filament', id: 9 });
    expect(parseScanLink('http://192.168.1.5:7912/?sel=filament%3A10')).toEqual({ kind: 'filament', id: 10 });
  });

  it('reads slot links, whatever the slot key holds', () => {
    expect(parseScanLink('https://sync.example.com/scan/tray/X1C_00M09A_AMS_1_tray_2')).toEqual({ kind: 'slot', key: 'X1C_00M09A_AMS_1_tray_2' });
    const key = 'virtual_Dry Box/1 #2_tray_3';
    expect(parseScanLink(`http://host:3000${slotPath(key)}`)).toEqual({ kind: 'slot', key });
  });

  it('leaves anything else to the server', () => {
    expect(parseScanLink('12')).toBeNull();
    expect(parseScanLink('04:a2:b3:c4')).toBeNull();
    expect(parseScanLink('https://example.com/other/12')).toBeNull();
    expect(parseScanLink('https://sync.example.com/scan/tray/%E0%A4%A')).toBeNull();
  });

  it('rejects zero, unsafe, or trailing-garbage IDs while accepting leading zeros in URL-anchored links', () => {
    expect(parseScanLink('http://192.168.1.5:7912/?sel=spool:0')).toBeNull();
    expect(parseScanLink('http://192.168.1.5:7912/?sel=spool:00')).toBeNull();
    expect(parseScanLink('http://192.168.1.5:7912/?sel=spool:12abc')).toBeNull();
    expect(parseScanLink('http://192.168.1.5:7912/spool/show/0')).toBeNull();
    expect(parseScanLink('http://192.168.1.5:7912/spool/show/00')).toBeNull();
    expect(parseScanLink('http://192.168.1.5:7912/spool/show/12-pack')).toBeNull();
    expect(parseScanLink('https://sync.example.com/scan/spool/0')).toBeNull();
    expect(parseScanLink('https://sync.example.com/scan/spool/12abc')).toBeNull();
    expect(parseScanLink('web+spoolman:s-0')).toBeNull();
    expect(parseScanLink('web+spoolman:s-12abc')).toBeNull();
    expect(parseScanLink('web+spoolman:s-99999999999999999999999')).toBeNull();
    expect(parseScanLink('web+spoolman:f-0')).toBeNull();
    expect(parseScanLink('http://192.168.1.5:7912/?sel=filament:10xyz')).toBeNull();
    expect(parseScanLink('https://sync.example.com/scan/spool/012')).toEqual({ kind: 'spool', id: 12 });
    expect(parseScanLink('http://192.168.1.5:7912/spool/show/007')).toEqual({ kind: 'spool', id: 7 });
    expect(parseScanLink('web+spoolman:s-007')).toEqual({ kind: 'spool', id: 7 });
    expect(parseScanLink('http://192.168.1.5:7912/?sel=spool:045&other=1')).toEqual({ kind: 'spool', id: 45 });
    expect(parseScanLink('http://192.168.1.5:7912/filament/show/008')).toEqual({ kind: 'filament', id: 8 });
    expect(parseScanLink('web+spoolman:f-009')).toEqual({ kind: 'filament', id: 9 });
    expect(parseScanLink('http://192.168.1.5:7912/?sel=filament:010')).toEqual({ kind: 'filament', id: 10 });
    expect(parseScanLink('https://sync.example.com/scan/spool/12?tab=1')).toEqual({ kind: 'spool', id: 12 });
    expect(parseScanLink('http://192.168.1.5:7912/spool/show/31#details')).toEqual({ kind: 'spool', id: 31 });
  });
});

describe('slot keys in paths', () => {
  it('round-trips any key through its page path', () => {
    for (const key of ['X1C_00M09A_AMS_1_tray_2', 'virtual_Dry Box/1 #2 100%_tray_3', 'virtual_Ätzbox_tray_1']) {
      const segment = slotPath(key).split('/').at(-1)!;
      expect(slotKeyFromSegment(segment)).toBe(key);
    }
  });

  it('gives null for a segment that does not decode, or decodes to nothing', () => {
    expect(slotKeyFromSegment('%E0%A4%A')).toBeNull();
    expect(slotKeyFromSegment('')).toBeNull();
  });

  it('opens a spool or a slot page', () => {
    expect(scanTargetPath({ kind: 'spool', id: 4 })).toBe('/scan/spool/4');
    expect(scanTargetPath({ kind: 'slot', key: 'a b' })).toBe('/scan/tray/a%20b');
  });
});

describe('normalizeTagUid', () => {
  it('spells a UID the way Spoolman stores it, whatever the reader used', () => {
    expect(normalizeTagUid('04:a2:b3:c4:d5:e6:f7')).toBe('04A2B3C4D5E6F7');
    expect(normalizeTagUid('04-A2-B3-C4')).toBe('04A2B3C4');
    expect(normalizeTagUid(' 0x04a2b3c4 ')).toBe('04A2B3C4');
  });

  it('rejects text that is not a whole number of hex bytes', () => {
    expect(normalizeTagUid('hello')).toBe('');
    expect(normalizeTagUid('04A2B')).toBe('');
    expect(normalizeTagUid('')).toBe('');
    expect(normalizeTagUid('AB'.repeat(33))).toBe('');
  });
});

describe('resolveScanCode', () => {
  const spools = [spool(3), spool(12, { barcode: JSON.stringify('4006381333931') }), spool(20, { barcode: 'RAW-CODE' })];
  const deps = (tagged: Record<string, number> = {}) => ({
    spools: vi.fn(async () => spools),
    spoolByTagUid: vi.fn(async (uid: string) => (tagged[uid] ? spool(tagged[uid]) : null)),
  });

  it('follows a link without looking anything up', async () => {
    const d = deps();
    expect(await resolveScanCode(' web+spoolman:s-99 ', d)).toEqual({ kind: 'spool', id: 99 });
    expect(await resolveScanCode('/scan/tray/abc', d)).toEqual({ kind: 'slot', key: 'abc' });
    expect(d.spools).not.toHaveBeenCalled();
  });

  it('takes a number as a spool id when a spool has it', async () => {
    expect(await resolveScanCode('12', deps())).toEqual({ kind: 'spool', id: 12 });
  });

  it('matches a barcode, stored JSON-encoded or raw', async () => {
    expect(await resolveScanCode('4006381333931', deps())).toEqual({ kind: 'spool', id: 12 });
    expect(await resolveScanCode('RAW-CODE', deps())).toEqual({ kind: 'spool', id: 20 });
  });

  it('looks a tag UID up in Spoolman, in any spelling', async () => {
    const d = deps({ '04A2B3C4': 3 });
    expect(await resolveScanCode('04:a2:b3:c4', d)).toEqual({ kind: 'spool', id: 3 });
    expect(d.spoolByTagUid).toHaveBeenCalledWith('04A2B3C4');
  });

  it('looks up a number no spool has as a UID typed in digits', async () => {
    expect(await resolveScanCode('04123456', deps({ '04123456': 3 }))).toEqual({ kind: 'spool', id: 3 });
  });

  it('does not let leading-zero barcodes or numeric NFC UIDs hijack spool IDs', async () => {
    const withLeadingZeroBarcode = [
      ...spools,
      spool(44, { barcode: JSON.stringify('000012') }),
    ];
    const barcodeDeps = {
      spools: vi.fn(async () => withLeadingZeroBarcode),
      spoolByTagUid: vi.fn(async () => null),
    };
    // Must resolve the barcode on spool #44, not spool #12.
    expect(await resolveScanCode('000012', barcodeDeps)).toEqual({ kind: 'spool', id: 44 });

    // A 4-byte numeric-only NFC UID ("00000012") must look up tag UID, not spool #12.
    const uidDeps = deps({ '00000012': 3 });
    expect(await resolveScanCode('00000012', uidDeps)).toEqual({ kind: 'spool', id: 3 });
    expect(uidDeps.spoolByTagUid).toHaveBeenCalledWith('00000012');
  });

  it('resolves filament-linked tags when no spool holds the UID', async () => {
    const d = {
      ...deps(),
      filamentByTagUid: vi.fn(async (uid: string) =>
        uid === '0A0B0C0D' ? { id: 5, name: 'Prusament PETG Orange', material: 'PETG' } : null
      ),
    };
    expect(await resolveScanCode('0a:0b:0c:0d', d)).toEqual({
      kind: 'filament',
      id: 5,
      name: 'Prusament PETG Orange',
    });
  });

  it('finds nothing for an unknown code, and asks Spoolman only about real UIDs', async () => {
    const d = deps();
    expect(await resolveScanCode('not a code', d)).toBeNull();
    expect(d.spoolByTagUid).not.toHaveBeenCalled();
    expect(await resolveScanCode('', d)).toBeNull();
  });
});
