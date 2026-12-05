import { describe, expect, it } from 'vitest';
import {
  buildSpoolmanTagScanWsUrl,
  isValidTagReaderId,
  parseSpoolmanTagScanMessage,
} from './spoolman-tag-relay';

describe('buildSpoolmanTagScanWsUrl', () => {
  it('builds all-readers and single-reader WebSocket URLs for http and https', () => {
    expect(buildSpoolmanTagScanWsUrl('http://192.168.1.5:7912/')).toBe('ws://192.168.1.5:7912/api/v1/tag/scan');
    expect(buildSpoolmanTagScanWsUrl('https://spoolman.lan', 'esphome-desk')).toBe(
      'wss://spoolman.lan/api/v1/tag/scan/esphome-desk'
    );
  });

  it('rejects unsafe or malformed reader IDs', () => {
    expect(isValidTagReaderId('printer-voron_1:a.b')).toBe(true);
    expect(isValidTagReaderId('../etc/passwd')).toBe(false);
    expect(() => buildSpoolmanTagScanWsUrl('http://spoolman', '../bad')).toThrow('Invalid tag reader ID');
  });
});

describe('parseSpoolmanTagScanMessage', () => {
  it('parses a spool-matched tag scan event', () => {
    const raw = JSON.stringify({
      type: 'scanned',
      resource: 'tag_scan',
      payload: {
        uid: '04A2B3C4',
        reader_id: 'esphome-desk',
        name: 'Desk Reader',
        matched_spool_id: 42,
        matched_filament_id: null,
        spool: { id: 42 },
      },
    });
    expect(parseSpoolmanTagScanMessage(raw)).toEqual({
      uid: '04A2B3C4',
      readerId: 'esphome-desk',
      readerName: 'Desk Reader',
      format: undefined,
      payloadB64: undefined,
      matchedSpoolId: 42,
      matchedFilamentId: null,
      filamentName: undefined,
      decoded: null,
      created: false,
    });
  });

  it('parses a filament-matched tag scan event', () => {
    const raw = JSON.stringify({
      type: 'scanned',
      resource: 'tag_scan',
      payload: {
        uid: '0A0B0C0D',
        reader_id: 'shelf-reader',
        matched_spool_id: null,
        matched_filament_id: 7,
        filament: { id: 7, name: 'Jet Black PLA', material: 'PLA' },
      },
    });
    expect(parseSpoolmanTagScanMessage(raw)).toMatchObject({
      uid: '0A0B0C0D',
      readerId: 'shelf-reader',
      matchedSpoolId: null,
      matchedFilamentId: 7,
      filamentName: 'Jet Black PLA',
    });
  });

  it('parses an unmatched OpenPrintTag scan with decoded info and payload', () => {
    const raw = JSON.stringify({
      type: 'scanned',
      resource: 'tag_scan',
      payload: {
        uid: 'E004010203040506',
        reader_id: 'pn532',
        format: 'openprinttag',
        payload_b64: '4UBAAA==',
        matched_spool_id: null,
        matched_filament_id: null,
        decoded: { material_class: 'FFF', material: 'PETG', vendor_name: 'Prusament' },
        created: false,
      },
    });
    expect(parseSpoolmanTagScanMessage(raw)).toMatchObject({
      uid: 'E004010203040506',
      format: 'openprinttag',
      payloadB64: '4UBAAA==',
      decoded: { material_class: 'FFF', material: 'PETG', vendor_name: 'Prusament' },
    });
  });

  it('ignores keepalive health replies and malformed frames', () => {
    expect(parseSpoolmanTagScanMessage('{"status":"healthy"}')).toBeNull();
    expect(parseSpoolmanTagScanMessage('not json')).toBeNull();
    expect(parseSpoolmanTagScanMessage('{}')).toBeNull();
  });
});
