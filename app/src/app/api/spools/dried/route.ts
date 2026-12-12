import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, SPOOL_UPDATED } from '@/lib/events';
import { isPositiveSafeInt, parseJsonObject } from '@/lib/url-safety';

/**
 * Stamp Spoolman's `extra.last_dried` datetime field on a spool.
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { spoolId } = parsed.data;

    if (!isPositiveSafeInt(spoolId)) {
      return NextResponse.json({ error: 'spoolId is required and must be a positive integer' }, { status: 400 });
    }

    const conn = await prisma.spoolmanConnection.findFirst();
    if (!conn) {
      return NextResponse.json({ error: 'Spoolman not configured' }, { status: 400 });
    }

    const driedAt = new Date().toISOString();
    const client = new SpoolmanClient(conn.url);
    const spool = await client.markSpoolDried(spoolId, driedAt);

    try {
      await createActivityLog({
        type: 'spool_dried',
        message: `Marked spool #${spoolId} (${spool.filament.name || spool.filament.material}) as dried`,
        details: { spoolId, driedAt, source: 'manual' },
      });
    } catch (err) {
      console.warn('Could not log spool dried event:', err);
    }

    spoolEvents.emit(SPOOL_UPDATED, {
      type: 'refresh',
      spoolId,
      spoolName: spool?.filament?.name || spool?.filament?.material,
      timestamp: Date.now(),
    });

    return NextResponse.json({ success: true, spool, driedAt });
  } catch (error) {
    console.error('Error marking spool dried:', error);
    return NextResponse.json({ error: 'Failed to update last dried date' }, { status: 500 });
  }
}
