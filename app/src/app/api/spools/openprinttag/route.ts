import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, SPOOL_UPDATED } from '@/lib/events';
import { normalizeTagUid } from '@/lib/scan-codes';
import { INTERNAL_WEB_READER_ID } from '@/lib/spoolman-tag-relay';
import { parseJsonObject } from '@/lib/url-safety';

const MAX_PAYLOAD_B64_LENGTH = 8192;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/** Extract a concise human message from a Spoolman API error (which embeds the JSON body). */
function extractSpoolmanMessage(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const idx = error.message.indexOf(' - ');
  if (idx === -1) return null;
  const body = error.message.slice(idx + 3).trim();
  try {
    const parsed = JSON.parse(body) as { message?: unknown; detail?: unknown };
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
    if (typeof parsed.detail === 'string' && parsed.detail.trim()) return parsed.detail.trim();
    if (Array.isArray(parsed.detail)) {
      const first = parsed.detail[0] as { msg?: unknown } | undefined;
      if (typeof first?.msg === 'string' && first.msg.trim()) return first.msg.trim();
    }
  } catch {
    if (body) return body;
  }
  return null;
}

/**
 * Decode an OpenPrintTag payload via Spoolman 0.27.1+'s POST /api/v1/tag/scan,
 * optionally creating the manufacturer, filament, and spool in Spoolman when
 * `create: true` is passed for an unknown tag.
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const body = parsed.data;
    const uid = typeof body.uid === 'string' ? normalizeTagUid(body.uid) : '';
    const payloadB64 = typeof body.payloadB64 === 'string' ? body.payloadB64.trim() : '';
    const create = body.create === true;

    if (!uid) {
      return NextResponse.json({ error: 'uid must be a valid tag UID' }, { status: 400 });
    }
    if (!payloadB64) {
      return NextResponse.json({ error: 'payloadB64 is required' }, { status: 400 });
    }
    if (payloadB64.length > MAX_PAYLOAD_B64_LENGTH) {
      return NextResponse.json({ error: 'payloadB64 is too large' }, { status: 400 });
    }
    if (payloadB64.length % 4 !== 0 || !BASE64_PATTERN.test(payloadB64)) {
      return NextResponse.json({ error: 'payloadB64 must be valid base64' }, { status: 400 });
    }

    const conn = await prisma.spoolmanConnection.findFirst();
    if (!conn) {
      return NextResponse.json({ error: 'Spoolman not configured' }, { status: 400 });
    }

    const client = new SpoolmanClient(conn.url);
    const support = await client.checkVersionAtLeast(27, 1);
    if (support === 'unreachable') {
      return NextResponse.json({ error: 'Spoolman could not be reached' }, { status: 503 });
    }
    if (support === 'unsupported') {
      return NextResponse.json({ supported: false });
    }

    const scan = await client.scanTag({
      uid,
      reader_id: INTERNAL_WEB_READER_ID,
      name: 'SpoolmanSync',
      format: 'openprinttag',
      payload_b64: payloadB64,
      create,
    });

    if (scan.created && scan.matched_spool_id) {
      const name = scan.spool?.filament?.name || scan.decoded?.name || scan.decoded?.material || 'spool';
      try {
        await createActivityLog({
          type: 'spool_created',
          message: `Created spool #${scan.matched_spool_id} (${name}) from OpenPrintTag ${uid}`,
          details: { spoolId: scan.matched_spool_id, uid, format: 'openprinttag' },
        });
      } catch (err) {
        console.warn('Could not log OpenPrintTag spool creation:', err);
      }
      spoolEvents.emit(SPOOL_UPDATED, {
        type: 'created',
        spoolId: scan.matched_spool_id,
        spoolName: name,
        timestamp: Date.now(),
      });
    }

    return NextResponse.json({ supported: true, scan });
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    if (status === 400 || status === 422) {
      const extracted = extractSpoolmanMessage(error);
      return NextResponse.json(
        { error: extracted || 'Spoolman rejected this OpenPrintTag payload' },
        { status },
      );
    }
    console.error('Error scanning OpenPrintTag:', error);
    return NextResponse.json({ error: 'Failed to decode OpenPrintTag in Spoolman' }, { status: 500 });
  }
}
