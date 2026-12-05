import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  OPENPRINTTAG_MIME,
  formatDecodedTagSummary,
  wrapOpenPrintTagMimePayload,
} from './openprinttag';
import { spoolEvents, SPOOL_UPDATED, type SpoolUpdateEvent } from './events';
import { INTERNAL_WEB_READER_ID } from './spoolman-tag-relay';

const dbMocks = vi.hoisted(() => ({
  findFirstSpoolman: vi.fn(),
  createActivityLog: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  default: {
    spoolmanConnection: { findFirst: dbMocks.findFirstSpoolman },
  },
}));

vi.mock('@/lib/activity-log', () => ({
  createActivityLog: dbMocks.createActivityLog,
}));

import { POST as openPrintTagPost } from '@/app/api/spools/openprinttag/route';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/**
 * Mirror of Spoolman's `spoolman/tags/openprinttag.py` `_find_ndef_payload`
 * and `_parse_ndef_records` to verify our wrapped payload unpacks cleanly to
 * the exact original CBOR bytes.
 */
function unpackSpoolmanNfcvPayload(raw: Uint8Array): Uint8Array | null {
  if (raw.length < 4 || raw[0] !== 0xe1) return null;
  let pos = 4;
  while (pos < raw.length) {
    const tag = raw[pos++];
    if (tag === 0xfe) break;
    if (tag === 0x00) continue;
    if (pos >= raw.length) break;
    let tlvLen = raw[pos++];
    if (tlvLen === 0xff) {
      tlvLen = (raw[pos] << 8) | raw[pos + 1];
      pos += 2;
    }
    if (tag === 0x03) {
      const ndef = raw.slice(pos, pos + tlvLen);
      const header = ndef[0];
      const shortRecord = Boolean(header & 0x10);
      const tnf = header & 0x07;
      const typeLen = ndef[1];
      let p = 2;
      let payloadLen: number;
      if (shortRecord) {
        payloadLen = ndef[p++];
      } else {
        payloadLen = ((ndef[p] << 24) >>> 0) | (ndef[p + 1] << 16) | (ndef[p + 2] << 8) | ndef[p + 3];
        p += 4;
      }
      const mime = new TextDecoder().decode(ndef.slice(p, p + typeLen));
      p += typeLen;
      if (tnf === 0x02 && mime === OPENPRINTTAG_MIME) {
        return ndef.slice(p, p + payloadLen);
      }
    }
    pos += tlvLen;
  }
  return null;
}

describe('wrapOpenPrintTagMimePayload', () => {
  it('wraps short OpenPrintTag payloads (<256 bytes) cleanly for Spoolman', () => {
    const original = new Uint8Array([0xa2, 0x00, 0x06, 0x02, 0x20, 0xa1, 0x08, 0x00]);
    const b64 = wrapOpenPrintTagMimePayload(original);
    const wrapped = new Uint8Array(Buffer.from(b64, 'base64'));
    expect(wrapped[0]).toBe(0xe1);
    expect(wrapped[wrapped.length - 1]).toBe(0xfe);
    expect(unpackSpoolmanNfcvPayload(wrapped)).toEqual(original);
  });

  it('wraps long OpenPrintTag payloads (>=256 bytes) using 3-byte TLV and 4-byte NDEF lengths', () => {
    const original = new Uint8Array(320);
    for (let i = 0; i < original.length; i++) original[i] = i & 0xff;
    const b64 = wrapOpenPrintTagMimePayload(original);
    const wrapped = new Uint8Array(Buffer.from(b64, 'base64'));
    expect(wrapped[0]).toBe(0xe1);
    expect(wrapped[wrapped.length - 1]).toBe(0xfe);
    expect(unpackSpoolmanNfcvPayload(wrapped)).toEqual(original);
  });

  it('enforces the 16-bit TLV length boundary (0xfffe) and throws RangeError above it', () => {
    // 2 + 4 + 28 (MIME) = 34 header bytes; 65500 + 34 = 65534 (0xfffe) fits.
    const maxPayload = new Uint8Array(65_500);
    expect(() => wrapOpenPrintTagMimePayload(maxPayload)).not.toThrow();

    // 65501 + 34 = 65535 (0xffff > 0xfffe) must throw RangeError.
    const tooLarge = new Uint8Array(65_501);
    expect(() => wrapOpenPrintTagMimePayload(tooLarge)).toThrow(
      new RangeError('OpenPrintTag payload exceeds maximum TLV length')
    );
  });
});

describe('POST /api/spools/openprinttag', () => {
  const makeRequest = (body: string) =>
    new NextRequest('http://localhost/api/spools/openprinttag', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });

  it('returns distinct 400 errors for malformed JSON, empty, oversized, and invalid base64 payloads', async () => {
    const badJson = await openPrintTagPost(makeRequest('{bad'));
    expect(badJson.status).toBe(400);

    const arrayBody = await openPrintTagPost(makeRequest('[]'));
    expect(arrayBody.status).toBe(400);

    const empty = await openPrintTagPost(makeRequest(JSON.stringify({ uid: '04A2B3C4', payloadB64: '' })));
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual({ error: 'payloadB64 is required' });

    const oversized = await openPrintTagPost(makeRequest(JSON.stringify({ uid: '04A2B3C4', payloadB64: 'A'.repeat(8196) })));
    expect(oversized.status).toBe(400);
    expect(await oversized.json()).toEqual({ error: 'payloadB64 is too large' });

    for (const badB64 of ['not valid!', 'abc', '====', 'AB=C', 'AAA==']) {
      const invalid = await openPrintTagPost(makeRequest(JSON.stringify({ uid: '04A2B3C4', payloadB64: badB64 })));
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: 'payloadB64 must be valid base64' });
    }
  });

  it('returns supported: false on Spoolman 0.27.0 (requires 0.27.1+)', async () => {
    dbMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/info')) return Response.json({ version: '0.27.0' });
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await openPrintTagPost(makeRequest(JSON.stringify({ uid: '04A2B3C4', payloadB64: '4UBAAA==' })));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ supported: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('submits INTERNAL_WEB_READER_ID and emits SPOOL_UPDATED type "created" on Spoolman 0.27.1+', async () => {
    dbMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    const scanBodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, opts: RequestInit = {}) => {
      if (url.endsWith('/info')) return Response.json({ version: '0.27.1' });
      if (url.endsWith('/tag/scan') && opts.method === 'POST') {
        scanBodies.push(JSON.parse(opts.body as string) as Record<string, unknown>);
        return Response.json({
          uid: '04A2B3C4',
          reader_id: INTERNAL_WEB_READER_ID,
          matched_spool_id: 99,
          matched_filament_id: 5,
          spool: { id: 99, filament: { name: 'Prusament PETG' } },
          created: true,
        });
      }
      return new Response('not found', { status: 404 });
    }));

    const emitted: SpoolUpdateEvent[] = [];
    const unsub = spoolEvents.on(SPOOL_UPDATED, (e) => emitted.push(e as SpoolUpdateEvent));
    try {
      const res = await openPrintTagPost(
        makeRequest(JSON.stringify({ uid: '04:a2:b3:c4', payloadB64: '4UBAAA==', create: true }))
      );
      expect(res.status).toBe(200);
      expect(scanBodies[0]?.reader_id).toBe(INTERNAL_WEB_READER_ID);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        type: 'created',
        spoolId: 99,
        spoolName: 'Prusament PETG',
      });
    } finally {
      unsub();
    }
  });
});

describe('formatDecodedTagSummary', () => {
  it('builds a concise label without duplicating the material already in the name', () => {
    expect(
      formatDecodedTagSummary({
        vendor_name: 'Prusament',
        name: 'PETG Prusa Orange',
        material: 'PETG',
        initial_weight: 1000,
      })
    ).toBe('Prusament • PETG Prusa Orange • 1000g');

    expect(
      formatDecodedTagSummary({
        vendor_name: 'Polymaker',
        name: 'Charcoal Black',
        material: 'PLA',
        weight: 950.4,
      })
    ).toBe('Polymaker • Charcoal Black • PLA • 950g');
  });

  it('falls back cleanly when decoded fields are sparse', () => {
    expect(formatDecodedTagSummary({})).toBe('OpenPrintTag spool');
  });
});
