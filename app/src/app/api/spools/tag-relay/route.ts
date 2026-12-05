import { NextRequest, NextResponse } from 'next/server';
import WebSocket, { type RawData } from 'ws';
import prisma from '@/lib/db';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { processGlobal } from '@/lib/process-global';
import { trimTrailingSlashes } from '@/lib/url-safety';
import {
  buildSpoolmanTagScanWsUrl,
  INTERNAL_WEB_READER_ID,
  isValidTagReaderId,
  parseSpoolmanTagScanMessage,
  type RelayTagScan,
} from '@/lib/spoolman-tag-relay';

export const dynamic = 'force-dynamic';

const PING_INTERVAL_MS = 25_000;
const SILENCE_TIMEOUT_MS = 70_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

interface RelaySubscriber {
  readerId: string | null;
  onStatus: (connected: boolean) => void;
  onScan: (scan: RelayTagScan) => void;
  onFatalError: (error: string) => void;
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

/**
 * Shared upstream WebSocket hub per Spoolman URL. Multiplexes any number of
 * SSE subscribers over a single `/api/v1/tag/scan` connection, filters by
 * `readerId` server-side, ignores synthetic web OpenPrintTag echoes, and closes
 * the upstream socket automatically when the last subscriber leaves.
 */
class TagRelayHub {
  private subscribers = new Set<RelaySubscriber>();
  private socket: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private attempts = 0;
  private _connected = false;
  private generation = 0;

  constructor(
    readonly spoolmanUrl: string,
    private readonly wsUrl: string,
  ) {}

  get connected(): boolean {
    return this._connected;
  }

  addSubscriber(sub: RelaySubscriber): () => void {
    this.subscribers.add(sub);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      this.subscribers.delete(sub);
      if (this.subscribers.size === 0) {
        this.teardown();
        if (relayHubs.get(this.spoolmanUrl) === this) {
          relayHubs.delete(this.spoolmanUrl);
        }
      }
    };
  }

  ensureConnected(): void {
    if (this.subscribers.size === 0) return;
    if (this.socket || this.reconnectTimer) return;
    this.openSocket();
  }

  private closeSocket(toClose: WebSocket | null): void {
    if (!toClose) return;
    toClose.removeAllListeners();
    // Re-attach a no-op error listener before terminate() so closing a socket
    // while still CONNECTING cannot throw an uncaught error in Node.js.
    toClose.on('error', () => {});
    toClose.terminate();
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private teardown(): void {
    this.generation += 1;
    this._connected = false;
    this.clearPingTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const toClose = this.socket;
    this.socket = null;
    this.closeSocket(toClose);
  }

  private notifyStatus(connected: boolean): void {
    this._connected = connected;
    for (const sub of [...this.subscribers]) {
      sub.onStatus(connected);
    }
  }

  private failAllSubscribers(error: string): void {
    this.teardown();
    if (relayHubs.get(this.spoolmanUrl) === this) {
      relayHubs.delete(this.spoolmanUrl);
    }
    const subs = [...this.subscribers];
    this.subscribers.clear();
    for (const sub of subs) {
      sub.onFatalError(error);
    }
  }

  private scheduleReconnect(): void {
    if (this.subscribers.size === 0 || this.reconnectTimer) return;
    const gen = this.generation;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(this.attempts, 5));
    this.attempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnectWithFreshConfig(gen);
    }, delay);
  }

  private async reconnectWithFreshConfig(gen: number): Promise<void> {
    if (gen !== this.generation || this.subscribers.size === 0) return;
    let conn: { url: string } | null;
    try {
      conn = await prisma.spoolmanConnection.findFirst();
    } catch {
      if (gen !== this.generation || this.subscribers.size === 0) return;
      this.scheduleReconnect();
      return;
    }
    if (gen !== this.generation || this.subscribers.size === 0) return;
    if (!conn) {
      this.failAllSubscribers('Spoolman is no longer configured');
      return;
    }
    const currentUrl = trimTrailingSlashes(conn.url.trim());
    if (currentUrl !== this.spoolmanUrl) {
      this.failAllSubscribers('Spoolman connection settings changed');
      return;
    }
    if (this.socket) return;
    this.openSocket();
  }

  private openSocket(): void {
    if (this.subscribers.size === 0 || this.socket) return;
    const gen = this.generation;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsUrl, { handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
    } catch {
      this.notifyStatus(false);
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;
    let lastHeard = Date.now();
    const heard = () => {
      lastHeard = Date.now();
    };

    ws.on('ping', heard);
    ws.on('pong', heard);

    ws.on('open', () => {
      if (gen !== this.generation || this.socket !== ws || this.subscribers.size === 0) {
        this.closeSocket(ws);
        return;
      }
      this.attempts = 0;
      heard();
      this.notifyStatus(true);
      if (gen !== this.generation || this.socket !== ws || this.subscribers.size === 0) {
        if (this.socket === ws) {
          this.socket = null;
          this.closeSocket(ws);
        }
        return;
      }
      this.clearPingTimer();
      const timer = setInterval(() => {
        if (gen !== this.generation || this.socket !== ws) {
          clearInterval(timer);
          if (this.pingTimer === timer) this.pingTimer = null;
          return;
        }
        if (Date.now() - lastHeard > SILENCE_TIMEOUT_MS) {
          this.socket = null;
          this.clearPingTimer();
          this.closeSocket(ws);
          this.notifyStatus(false);
          if (gen === this.generation && this.subscribers.size > 0) {
            this.scheduleReconnect();
          }
          return;
        }
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send('ping');
          } catch {
            // Close handler will reconnect
          }
        }
      }, PING_INTERVAL_MS);
      this.pingTimer = timer;
    });

    ws.on('message', (data, isBinary) => {
      if (gen !== this.generation || this.socket !== ws) return;
      heard();
      if (isBinary) return;
      const text = rawDataToUtf8(data);
      const scan = parseSpoolmanTagScanMessage(text);
      if (!scan) return;
      if (scan.readerId === INTERNAL_WEB_READER_ID) return;
      for (const sub of [...this.subscribers]) {
        if (sub.readerId && sub.readerId !== scan.readerId) continue;
        sub.onScan(scan);
      }
    });

    ws.on('unexpected-response', (_req, res) => {
      res.resume?.();
      if (gen !== this.generation || this.socket !== ws) {
        this.closeSocket(ws);
        return;
      }
      this.socket = null;
      this.clearPingTimer();
      this.closeSocket(ws);
      const status = res.statusCode ?? 0;
      if (status >= 400 && status < 500) {
        const error = status === 404
          ? 'Spoolman 0.27 or later is required for tag readers'
          : status === 400 || status === 403
            ? 'Spoolman refused the tag relay connection. Check SPOOLMAN_ALLOWED_HOSTS and CORS settings.'
            : `Spoolman rejected the tag relay connection (HTTP ${status})`;
        this.failAllSubscribers(error);
        return;
      }
      this.notifyStatus(false);
      this.scheduleReconnect();
    });

    ws.on('close', () => {
      if (this.socket === ws) {
        this.socket = null;
        this.clearPingTimer();
      }
      if (gen === this.generation && this.subscribers.size > 0) {
        this.notifyStatus(false);
        this.scheduleReconnect();
      }
    });

    ws.on('error', () => {
      // Close event handles reconnect cleanly.
    });
  }
}

const relayHubs = processGlobal('tag-relay-hubs', () => new Map<string, TagRelayHub>());

function getOrCreateHub(spoolmanUrl: string, wsUrl: string): TagRelayHub {
  let hub = relayHubs.get(spoolmanUrl);
  if (!hub) {
    hub = new TagRelayHub(spoolmanUrl, wsUrl);
    relayHubs.set(spoolmanUrl, hub);
  }
  return hub;
}

/**
 * Server-Sent Events proxy for Spoolman 0.27+'s tag scan WebSocket relay.
 *
 * Connecting server-side via Node's `ws` sends no browser Origin header, so
 * Spoolman 0.26+'s cross-origin WebSocket guard allows it without requiring
 * SPOOLMAN_CORS_ORIGIN configuration.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const readerParam = request.nextUrl.searchParams.get('readerId')?.trim() || '';
  if (readerParam && !isValidTagReaderId(readerParam)) {
    return NextResponse.json({ error: 'Invalid readerId' }, { status: 400 });
  }

  const conn = await prisma.spoolmanConnection.findFirst();
  if (!conn) {
    return NextResponse.json({ error: 'Spoolman not configured' }, { status: 400 });
  }

  const normalizedUrl = trimTrailingSlashes(conn.url.trim());
  let wsUrl: string;
  try {
    wsUrl = buildSpoolmanTagScanWsUrl(normalizedUrl, null);
  } catch {
    return NextResponse.json({ error: 'Invalid Spoolman URL or readerId' }, { status: 400 });
  }

  if (!relayHubs.get(normalizedUrl)?.connected) {
    const client = new SpoolmanClient(normalizedUrl);
    const support = await client.checkVersionAtLeast(27);
    if (support === 'unreachable') {
      return NextResponse.json(
        { error: 'Spoolman could not be reached' },
        { status: 503 },
      );
    }
    if (support === 'unsupported') {
      return NextResponse.json(
        { error: 'Spoolman 0.27 or later is required for tag readers' },
        { status: 501 },
      );
    }
  }

  const encoder = new TextEncoder();
  let cleanup: () => void = () => {};

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let heartbeatTimer: NodeJS.Timeout | null = null;
      let unsubscribe: (() => void) | null = null;

      cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (unsubscribe) {
          const unsub = unsubscribe;
          unsubscribe = null;
          unsub();
        }
      };

      const closeStream = () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // Stream already closed or cancelled.
        }
      };

      const send = (payload: Record<string, unknown>) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        } catch {
          cleanup();
        }
      };

      if (request.signal) {
        if (request.signal.aborted) {
          cleanup();
          return;
        }
        request.signal.addEventListener('abort', () => cleanup(), { once: true });
      }

      // Flush proxy buffers (HA ingress / nginx) immediately.
      try {
        controller.enqueue(encoder.encode(`: ${' '.repeat(4096)}\n\n`));
      } catch {
        cleanup();
        return;
      }

      heartbeatTimer = setInterval(() => {
        send({ type: 'heartbeat', timestamp: Date.now() });
      }, HEARTBEAT_INTERVAL_MS);

      const hub = getOrCreateHub(normalizedUrl, wsUrl);
      unsubscribe = hub.addSubscriber({
        readerId: readerParam || null,
        onStatus: (connected) => {
          send({ type: 'status', connected, readerId: readerParam || null });
        },
        onScan: (scan) => {
          send({ type: 'scan', scan });
        },
        onFatalError: (error) => {
          send({ type: 'status', connected: false, readerId: readerParam || null, error });
          closeStream();
        },
      });

      send({ type: 'status', connected: hub.connected, readerId: readerParam || null });
      if (!closed) {
        hub.ensureConnected();
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Content-Encoding': 'identity',
    },
  });
}
