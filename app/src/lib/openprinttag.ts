/**
 * Browser-safe helpers for Spoolman 0.27.1+ OpenPrintTag support.
 *
 * Chrome's Web NFC API returns parsed NDEF records (mediaType
 * `application/vnd.openprinttag` + raw CBOR payload bytes), while Spoolman's
 * `/api/v1/tag/scan` OpenPrintTag decoder expects raw NFC-V tag memory
 * starting with the 0xE1 capability container and an NDEF TLV wrapper.
 * `wrapOpenPrintTagMimePayload()` wraps the MIME record bytes so Spoolman
 * decodes them identically to an ESPHome / NFC-V hardware reader.
 */
import type { SpoolmanDecodedTag } from '@/lib/api/spoolman';

export const OPENPRINTTAG_MIME = 'application/vnd.openprinttag';

const MIME_BYTES = new TextEncoder().encode(OPENPRINTTAG_MIME);

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Wrap an `application/vnd.openprinttag` NDEF MIME record payload in a minimal
 * NFC-V capability container + NDEF TLV + NDEF MIME record + terminator TLV,
 * returning base64 ready for Spoolman's `POST /api/v1/tag/scan`.
 */
export function wrapOpenPrintTagMimePayload(payload: Uint8Array): string {
  const shortRecord = payload.length < 256;
  // MB (0x80) | ME (0x40) | SR (0x10 if short) | TNF_MEDIA_TYPE (0x02)
  const header = shortRecord ? 0xd2 : 0xc2;
  const ndefHeaderLen = 2 + (shortRecord ? 1 : 4) + MIME_BYTES.length;
  const ndefLen = ndefHeaderLen + payload.length;
  if (ndefLen > 0xfffe) {
    throw new RangeError('OpenPrintTag payload exceeds maximum TLV length');
  }

  const tlvHeaderLen = ndefLen < 0xff ? 2 : 4;
  // 4-byte capability container + TLV header + NDEF record + 1-byte terminator (0xFE)
  const totalLen = 4 + tlvHeaderLen + ndefLen + 1;
  const out = new Uint8Array(totalLen);

  // ISO 15693 / NFC-V Capability Container (only byte 0 == 0xE1 is checked by Spoolman)
  out[0] = 0xe1;
  out[1] = 0x40;
  out[2] = 0x40;
  out[3] = 0x00;

  let pos = 4;
  // NDEF Message TLV (0x03)
  out[pos++] = 0x03;
  if (ndefLen < 0xff) {
    out[pos++] = ndefLen;
  } else {
    out[pos++] = 0xff;
    out[pos++] = (ndefLen >> 8) & 0xff;
    out[pos++] = ndefLen & 0xff;
  }

  // NDEF MIME record
  out[pos++] = header;
  out[pos++] = MIME_BYTES.length;
  if (shortRecord) {
    out[pos++] = payload.length;
  } else {
    out[pos++] = (payload.length >>> 24) & 0xff;
    out[pos++] = (payload.length >>> 16) & 0xff;
    out[pos++] = (payload.length >>> 8) & 0xff;
    out[pos++] = payload.length & 0xff;
  }
  out.set(MIME_BYTES, pos);
  pos += MIME_BYTES.length;
  out.set(payload, pos);
  pos += payload.length;

  // Terminator TLV
  out[pos] = 0xfe;

  return bytesToBase64(out);
}

/** Build a short, readable label for a decoded OpenPrintTag payload. */
export function formatDecodedTagSummary(decoded: SpoolmanDecodedTag): string {
  const parts: string[] = [];
  if (decoded.vendor_name) parts.push(decoded.vendor_name);
  if (decoded.name) {
    parts.push(decoded.name);
  } else if (decoded.material) {
    parts.push(decoded.material);
  }
  if (decoded.material && decoded.name && !decoded.name.toLowerCase().includes(decoded.material.toLowerCase())) {
    parts.push(decoded.material);
  }
  const weight = decoded.initial_weight ?? decoded.weight;
  if (typeof weight === 'number' && weight > 0) {
    parts.push(`${Math.round(weight)}g`);
  }
  return parts.join(' • ') || 'OpenPrintTag spool';
}
