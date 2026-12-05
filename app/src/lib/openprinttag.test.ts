import { describe, expect, it } from 'vitest';
import {
  OPENPRINTTAG_MIME,
  formatDecodedTagSummary,
  wrapOpenPrintTagMimePayload,
} from './openprinttag';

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
