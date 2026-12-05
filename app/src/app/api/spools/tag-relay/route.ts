import { NextRequest, NextResponse } from 'next/server';
import WebSocket from 'ws';
import prisma from '@/lib/db';
import {
  buildSpoolmanTagScanWsUrl,
  isValidTagReaderId,
  parseSpoolmanTagScanMessage,
} from '@/lib/spoolman-tag-relay';

export const dynamic = 'force-dynamic';

const PING_INTERVAL_MS = 25_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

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

  let wsUrl: string;
  try {
    wsUrl = buildSpoolmanTagScanWsUrl(conn.url, readerParam || null);
  } catch {
    return NextResponse.json({ error: 'Invalid Spoolman URL or readerId' }, { status: 400 });
  }

  const encoder = new TextEncoder();
  let cleanup: () => void = () => {};

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let socket: WebSocket | null = null;
      let pingTimer: NodeJS.Timeout | null = null;
      let reconnectTimer: NodeJS.Timeout | null = null;
      let attempts = 0;

      const send = (payload: Record<string, unknown>) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        } catch {
          cleanup();
        }
      };

      const clearSocketTimers = () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
      };

      const scheduleReconnect = () => {
        if (closed || reconnectTimer) return;
        const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(attempts, 5));
        attempts += 1;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, delay);
      };

      const connect = () => {
        if (closed) return;
        let ws: WebSocket;
        try {
          ws = new WebSocket(wsUrl);
        } catch {
          send({ type: 'status', connected: false, readerId: readerParam || null });
          scheduleReconnect();
          return;
        }
        socket = ws;

        ws.on('open', () => {
          if (closed || socket !== ws) {
            ws.close();
            return;
          }
          attempts = 0;
          send({ type: 'status', connected: true, readerId: readerParam || null });
          clearSocketTimers();
          pingTimer = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              try {
                ws.send('ping');
              } catch {
                // Close handler will reconnect
              }
            }
          }, PING_INTERVAL_MS);
        });

        ws.on('message', (data) => {
          if (closed || socket !== ws) return;
          const text = typeof data === 'string' ? data : data.toString('utf8');
          const scan = parseSpoolmanTagScanMessage(text);
          if (scan) {
            send({ type: 'scan', scan });
          }
        });

        ws.on('close', () => {
          if (socket === ws) {
            socket = null;
            clearSocketTimers();
          }
          if (!closed) {
            send({ type: 'status', connected: false, readerId: readerParam || null });
            scheduleReconnect();
          }
        });

        ws.on('error', () => {
          // Close event handles reconnect cleanly.
        });
      };

      // Flush proxy buffers (HA ingress / nginx) immediately.
      controller.enqueue(encoder.encode(`: ${' '.repeat(4096)}\n\n`));
      send({ type: 'status', connected: false, readerId: readerParam || null });

      const heartbeatTimer = setInterval(() => {
        send({ type: 'heartbeat', timestamp: Date.now() });
      }, HEARTBEAT_INTERVAL_MS);

      cleanup = () => {
        if (closed) return;
        closed = true;
        clearSocketTimers();
        clearInterval(heartbeatTimer);
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (socket) {
          const toClose = socket;
          socket = null;
          toClose.removeAllListeners();
          toClose.terminate();
        }
      };

      if (request.signal) {
        if (request.signal.aborted) {
          cleanup();
          return;
        }
        request.signal.addEventListener('abort', () => cleanup(), { once: true });
      }

      connect();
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
