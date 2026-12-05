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
    if (!(await client.supportsOpenPrintTag())) {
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
      await createActivityLog({
        type: 'spool_created',
        message: `Created spool #${scan.matched_spool_id} (${name}) from OpenPrintTag ${uid}`,
        details: { spoolId: scan.matched_spool_id, uid, format: 'openprinttag' },
      });
      spoolEvents.emit(SPOOL_UPDATED, {
        type: 'created',
        spoolId: scan.matched_spool_id,
        spoolName: name,
        timestamp: Date.now(),
      });
    }

    return NextResponse.json({ supported: true, scan });
  } catch (error) {
    console.error('Error scanning OpenPrintTag:', error);
    return NextResponse.json({ error: 'Failed to decode OpenPrintTag in Spoolman' }, { status: 500 });
  }
}
