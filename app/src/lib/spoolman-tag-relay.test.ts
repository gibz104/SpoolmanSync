import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  buildSpoolmanTagScanWsUrl,
  INTERNAL_WEB_READER_ID,
  isValidTagReaderId,
  parseSpoolmanTagScanMessage,
} from './spoolman-tag-relay';

const relayMocks = vi.hoisted(() => {
  const instances: Array<{
    url: string;
    options?: unknown;
    readyState: number;
    sent: string[];
    terminated: boolean;
    emit: (event: string, ...args: unknown[]) => boolean;
    open: () => void;
    close: () => void;
  }> = [];
  const findFirstSpoolman = vi.fn();
  return { instances, findFirstSpoolman };
});

vi.mock('ws', async () => {
  const { EventEmitter } = await import('events');
  class FakeWebSocket extends EventEmitter {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    terminated = false;

    constructor(public url: string, public options?: unknown) {
      super();
      relayMocks.instances.push(this);
    }

    open() {
      this.readyState = FakeWebSocket.OPEN;
      this.emit('open');
    }

    send(data: string) {
      this.sent.push(data);
    }

    close() {
      this.readyState = FakeWebSocket.CLOSED;
      this.emit('close');
    }

    terminate() {
      const wasConnecting = this.readyState === FakeWebSocket.CONNECTING;
      this.terminated = true;
      this.readyState = FakeWebSocket.CLOSED;
      if (wasConnecting) {
        // Mirrors real `ws`: terminating while CONNECTING emits 'error'.
        // Without a listener attached, Node.js throws an uncaught error.
        this.emit('error', new Error('WebSocket was closed before the connection was established'));
      }
    }
  }
  return { default: FakeWebSocket };
});

vi.mock('@/lib/db', () => ({
  default: {
    spoolmanConnection: { findFirst: relayMocks.findFirstSpoolman },
  },
}));

import { GET as tagReadersGet } from '@/app/api/spools/tag-readers/route';
import { GET as tagRelayGet } from '@/app/api/spools/tag-relay/route';

function stubSpoolmanVersion(version: string, readers: Array<{ reader_id: string; name?: string; last_seen: string }> = []) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/info')) return Response.json({ version });
    if (url.endsWith('/tag/reader')) return Response.json(readers);
    return new Response('Not Found', { status: 404 });
  }));
}

async function readSseEvents(reader: ReadableStreamDefaultReader<Uint8Array>, count: number): Promise<Array<Record<string, unknown>>> {
  const decoder = new TextDecoder();
  const events: Array<Record<string, unknown>> = [];
  let buf = '';
  while (events.length < count) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (frame.startsWith('data: ')) {
        events.push(JSON.parse(frame.slice(6)) as Record<string, unknown>);
      }
    }
  }
  return events;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  relayMocks.instances.length = 0;
  // Clear shared relay hubs between tests so state never bleeds across cases.
  const store = (globalThis as { __spoolmansync?: Map<string, unknown> }).__spoolmansync;
  const hubs = store?.get('tag-relay-hubs') as Map<string, unknown> | undefined;
  hubs?.clear();
});

describe('buildSpoolmanTagScanWsUrl', () => {
  it('builds all-readers and single-reader WebSocket URLs for http and https', () => {
    expect(buildSpoolmanTagScanWsUrl('http://192.168.1.5:7912/')).toBe('ws://192.168.1.5:7912/api/v1/tag/scan');
    expect(buildSpoolmanTagScanWsUrl('https://spoolman.lan', 'esphome-desk')).toBe(
      'wss://spoolman.lan/api/v1/tag/scan/esphome-desk'
    );
  });

  it('rejects unsafe or malformed reader IDs including dot path segments', () => {
    expect(INTERNAL_WEB_READER_ID).toBe('spoolmansync-web');
    expect(isValidTagReaderId('printer-voron_1:a.b')).toBe(true);
    expect(isValidTagReaderId('.')).toBe(false);
    expect(isValidTagReaderId('..')).toBe(false);
    expect(isValidTagReaderId('../etc/passwd')).toBe(false);
    expect(() => buildSpoolmanTagScanWsUrl('http://spoolman', '.')).toThrow('Invalid tag reader ID');
    expect(() => buildSpoolmanTagScanWsUrl('http://spoolman', '..')).toThrow('Invalid tag reader ID');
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

  it('requires positive safe integers for matchedSpoolId and matchedFilamentId', () => {
    for (const badId of [0, -1, 1.5, 1e20]) {
      const raw = JSON.stringify({
        payload: {
          uid: '04A2B3C4',
          reader_id: 'desk',
          matched_spool_id: badId,
          spool: { id: badId },
          matched_filament_id: badId,
          filament: { id: badId },
        },
      });
      const parsed = parseSpoolmanTagScanMessage(raw);
      expect(parsed).not.toBeNull();
      expect(parsed!.matchedSpoolId).toBeNull();
      expect(parsed!.matchedFilamentId).toBeNull();
    }
  });
});

describe('GET /api/spools/tag-readers', () => {
  it('filters out synthetic spoolmansync-web reader while keeping hardware readers', async () => {
    relayMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    stubSpoolmanVersion('0.27.1', [
      { reader_id: INTERNAL_WEB_READER_ID, name: 'SpoolmanSync', last_seen: '2026-12-04T00:00:00Z' },
      { reader_id: 'esphome-desk', name: 'Desk Reader', last_seen: '2026-12-04T00:00:01Z' },
    ]);

    const res = await tagReadersGet();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      supported: true,
      readers: [{ reader_id: 'esphome-desk', name: 'Desk Reader', last_seen: '2026-12-04T00:00:01Z' }],
    });
  });

  it('distinguishes unreachable Spoolman (503) from pre-0.27 Spoolman (200 supported:false)', async () => {
    relayMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unavailable', { status: 503 })));
    const unreachableRes = await tagReadersGet();
    expect(unreachableRes.status).toBe(503);
    expect(await unreachableRes.json()).toEqual({ error: 'Spoolman could not be reached' });

    stubSpoolmanVersion('0.26.1');
    const oldRes = await tagReadersGet();
    expect(oldRes.status).toBe(200);
    expect(await oldRes.json()).toEqual({ supported: false, readers: [] });
  });
});

describe('GET /api/spools/tag-relay', () => {
  it('rejects dot-segment readerIds with 400, unreachable Spoolman with 503, and pre-0.27 Spoolman with 501', async () => {
    const dotRes = await tagRelayGet(new NextRequest('http://localhost/api/spools/tag-relay?readerId=..'));
    expect(dotRes.status).toBe(400);

    relayMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('ECONNREFUSED'))));
    const downRes = await tagRelayGet(new NextRequest('http://localhost/api/spools/tag-relay'));
    expect(downRes.status).toBe(503);
    expect(await downRes.json()).toEqual({ error: 'Spoolman could not be reached' });
    expect(relayMocks.instances).toHaveLength(0);

    stubSpoolmanVersion('0.26.1');
    const oldRes = await tagRelayGet(new NextRequest('http://localhost/api/spools/tag-relay'));
    expect(oldRes.status).toBe(501);
    expect(relayMocks.instances).toHaveLength(0);
  });

  it('skips /info probe when an active hub is already connected for the Spoolman URL', async () => {
    relayMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    let infoCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/info')) {
        infoCalls += 1;
        if (infoCalls === 1) return Response.json({ version: '0.27.1' });
        return new Response('unavailable', { status: 503 });
      }
      return new Response('Not Found', { status: 404 });
    }));

    const ac1 = new AbortController();
    const res1 = await tagRelayGet(new NextRequest('http://localhost/api/spools/tag-relay', { signal: ac1.signal }));
    expect(res1.status).toBe(200);
    expect(infoCalls).toBe(1);
    relayMocks.instances[0].open();

    // Even though /info would now 503, the already-connected hub lets the 2nd SSE client attach without probing /info.
    const ac2 = new AbortController();
    const res2 = await tagRelayGet(new NextRequest('http://localhost/api/spools/tag-relay', { signal: ac2.signal }));
    expect(res2.status).toBe(200);
    expect(infoCalls).toBe(1);

    ac1.abort();
    ac2.abort();
    await res1.body?.cancel();
    await res2.body?.cancel();
  });

  it('does not leak ping setInterval or hub on re-entrant teardown during ws open', async () => {
    vi.useFakeTimers();
    relayMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    stubSpoolmanVersion('0.27.1');

    const res = await tagRelayGet(new NextRequest('http://localhost/api/spools/tag-relay'));
    expect(res.status).toBe(200);
    const ws = relayMocks.instances[0];

    // Simulate the last subscriber's SSE stream throwing during notifyStatus(true) inside ws.on('open'),
    // triggering re-entrant cleanup() -> unsubscribe() -> hub.teardown().
    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementationOnce(() => {
      throw new TypeError('Controller is already closed');
    });

    try {
      ws.open();
    } finally {
      encodeSpy.mockRestore();
    }

    expect(ws.terminated).toBe(true);
    const store = (globalThis as { __spoolmansync?: Map<string, unknown> }).__spoolmansync;
    const hubs = store?.get('tag-relay-hubs') as Map<string, unknown> | undefined;
    expect(hubs?.size ?? 0).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Advancing well past PING_INTERVAL_MS must not send any pings or reopen a socket.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ws.sent).toEqual([]);
    expect(relayMocks.instances).toHaveLength(1);
    await res.body?.cancel();
  });

  it('safely terminates a CONNECTING upstream WebSocket on client abort without crashing Node', async () => {
    relayMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    stubSpoolmanVersion('0.27.1');

    const ac = new AbortController();
    const res = await tagRelayGet(new NextRequest('http://localhost/api/spools/tag-relay', { signal: ac.signal }));
    expect(res.status).toBe(200);
    expect(relayMocks.instances).toHaveLength(1);
    expect(relayMocks.instances[0].options).toEqual({ handshakeTimeout: 15_000 });

    // Abort while still in CONNECTING state; must NOT throw unhandled 'error' event!
    expect(() => ac.abort()).not.toThrow();
    expect(relayMocks.instances[0].terminated).toBe(true);
    await res.body?.cancel();
  });

  it('multiplexes SSE clients over one WS, filters readerId + internal web reader + binary frames, and closes when count hits 0', async () => {
    relayMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test/' });
    stubSpoolmanVersion('0.27.1');

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const res1 = await tagRelayGet(new NextRequest('http://localhost/api/spools/tag-relay?readerId=desk', { signal: ac1.signal }));
    const res2 = await tagRelayGet(new NextRequest('http://localhost/api/spools/tag-relay', { signal: ac2.signal }));

    // Only ONE upstream WebSocket to /api/v1/tag/scan despite two subscribers.
    expect(relayMocks.instances).toHaveLength(1);
    const ws = relayMocks.instances[0];
    expect(ws.url).toBe('ws://spoolman.test/api/v1/tag/scan');

    const reader1 = res1.body!.getReader();
    const reader2 = res2.body!.getReader();

    // Initial connected:false events
    expect(await readSseEvents(reader1, 1)).toEqual([{ type: 'status', connected: false, readerId: 'desk' }]);
    expect(await readSseEvents(reader2, 1)).toEqual([{ type: 'status', connected: false, readerId: null }]);

    ws.open();
    expect(await readSseEvents(reader1, 1)).toEqual([{ type: 'status', connected: true, readerId: 'desk' }]);
    expect(await readSseEvents(reader2, 1)).toEqual([{ type: 'status', connected: true, readerId: null }]);

    // Binary frame must be ignored.
    ws.emit('message', Buffer.from('{"payload":{"uid":"AA11","reader_id":"desk"}}'), true);

    // Synthetic web OpenPrintTag scan must be ignored for ALL subscribers.
    ws.emit('message', JSON.stringify({
      payload: { uid: 'E0040102', reader_id: INTERNAL_WEB_READER_ID, matched_spool_id: 5 },
    }), false);

    // Scan from 'shelf' goes only to 'any' subscriber (res2), not 'desk' (res1).
    ws.emit('message', JSON.stringify({
      payload: { uid: '01020304', reader_id: 'shelf', matched_spool_id: 7 },
    }), false);

    // Scan from 'desk' goes to both.
    ws.emit('message', JSON.stringify({
      payload: { uid: '04A2B3C4', reader_id: 'desk', matched_spool_id: 12 },
    }), false);

    const events1 = await readSseEvents(reader1, 1);
    expect(events1).toHaveLength(1);
    expect(events1[0]).toMatchObject({ type: 'scan', scan: { uid: '04A2B3C4', readerId: 'desk', matchedSpoolId: 12 } });

    const events2 = await readSseEvents(reader2, 2);
    expect(events2.map((e) => (e.scan as { uid: string }).uid)).toEqual(['01020304', '04A2B3C4']);

    // Closing first subscriber leaves upstream WS open.
    ac1.abort();
    await reader1.cancel();
    expect(ws.terminated).toBe(false);

    // Closing last subscriber terminates upstream WS automatically.
    ac2.abort();
    await reader2.cancel();
    expect(ws.terminated).toBe(true);
  });

  it('closes stream with error and does not reconnect on 4xx unexpected-response', async () => {
    vi.useFakeTimers();
    relayMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    stubSpoolmanVersion('0.27.1');

    const res = await tagRelayGet(new NextRequest('http://localhost/api/spools/tag-relay?readerId=desk'));
    const reader = res.body!.getReader();
    await readSseEvents(reader, 1); // initial connected:false

    const ws = relayMocks.instances[0];
    const resume = vi.fn();
    ws.emit('unexpected-response', {}, { statusCode: 404, resume });
    expect(resume).toHaveBeenCalledTimes(1);

    const errEvents = await readSseEvents(reader, 1);
    expect(errEvents[0]).toMatchObject({
      type: 'status',
      connected: false,
      readerId: 'desk',
      error: 'Spoolman 0.27 or later is required for tag readers',
    });

    // Stream must close cleanly.
    const next = await reader.read();
    expect(next.done).toBe(true);

    // Advancing timers must NOT schedule any reconnect.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(relayMocks.instances).toHaveLength(1);
  });

  it('terminates silent upstream WS after >70s and stops reconnecting if Spoolman URL changed or was removed', async () => {
    vi.useFakeTimers();
    relayMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    stubSpoolmanVersion('0.27.1');

    const ac = new AbortController();
    const res = await tagRelayGet(new NextRequest('http://localhost/api/spools/tag-relay', { signal: ac.signal }));
    const reader = res.body!.getReader();
    await readSseEvents(reader, 1); // initial connected:false

    const ws1 = relayMocks.instances[0];
    ws1.open();
    await readSseEvents(reader, 1); // connected:true

    // Advance 75s without any server replies (25s ping, 50s ping, 75s > 70s silence -> terminate + reconnect).
    await vi.advanceTimersByTimeAsync(75_000);
    expect(ws1.terminated).toBe(true);
    expect(ws1.sent).toContain('ping');

    // Before the 1s reconnect timer fires, simulate Spoolman being disconnected in Settings.
    relayMocks.findFirstSpoolman.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(1_500);

    // No second WebSocket should have been opened!
    expect(relayMocks.instances).toHaveLength(1);
    // Drain status/heartbeat events until stream closes with fatal error.
    const decoder = new TextDecoder();
    let combined = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      combined += decoder.decode(value, { stream: true });
    }
    expect(combined).toContain('Spoolman is no longer configured');
  });

  it('reconnects on 5xx unexpected-response and stops if Spoolman URL changed on reconnect', async () => {
    vi.useFakeTimers();
    relayMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman.test' });
    stubSpoolmanVersion('0.27.1');

    const res = await tagRelayGet(new NextRequest('http://localhost/api/spools/tag-relay'));
    const reader = res.body!.getReader();
    await readSseEvents(reader, 1);

    // 503 triggers reconnect.
    relayMocks.instances[0].emit('unexpected-response', {}, { statusCode: 503, resume: vi.fn() });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(relayMocks.instances).toHaveLength(2);

    // Next close sees changed URL in DB -> stops and closes stream without opening a 3rd WS.
    relayMocks.findFirstSpoolman.mockResolvedValue({ url: 'http://spoolman-new.test' });
    relayMocks.instances[1].close();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(relayMocks.instances).toHaveLength(2);

    const decoder = new TextDecoder();
    let combined = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      combined += decoder.decode(value, { stream: true });
    }
    expect(combined).toContain('Spoolman connection settings changed');
  });
});
