import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { createActivityLog } from '@/lib/activity-log';

/**
 * Stamp Spoolman's `extra.last_dried` datetime field on a spool.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { spoolId } = body;

    if (typeof spoolId !== 'number' || !Number.isFinite(spoolId)) {
      return NextResponse.json({ error: 'spoolId is required and must be a number' }, { status: 400 });
    }

    const conn = await prisma.spoolmanConnection.findFirst();
    if (!conn) {
      return NextResponse.json({ error: 'Spoolman not configured' }, { status: 400 });
    }

    const driedAt = new Date().toISOString();
    const client = new SpoolmanClient(conn.url);
    const spool = await client.markSpoolDried(spoolId, driedAt);

    await createActivityLog({
      type: 'spool_dried',
      message: `Marked spool #${spoolId} (${spool.filament.name || spool.filament.material}) as dried`,
      details: { spoolId, driedAt, source: 'manual' },
    });

    return NextResponse.json({ success: true, spool, driedAt });
  } catch (error) {
    console.error('Error marking spool dried:', error);
    return NextResponse.json({ error: 'Failed to update last dried date' }, { status: 500 });
  }
}
