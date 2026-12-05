import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { createActivityLog } from '@/lib/activity-log';
import { spoolEvents, SPOOL_UPDATED } from '@/lib/events';
import { checkAndUpdateAlerts } from '@/lib/alerts';
import { isPositiveSafeInt, parseJsonObject } from '@/lib/url-safety';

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
 * Update a spool's remaining weight from a gross scale reading via Spoolman's
 * PUT /api/v1/spool/{id}/measure endpoint.
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { spoolId, weight } = parsed.data;

    if (!isPositiveSafeInt(spoolId)) {
      return NextResponse.json({ error: 'spoolId is required and must be a positive integer' }, { status: 400 });
    }
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 50_000) {
      return NextResponse.json({ error: 'weight must be a number between 0 and 50000 grams' }, { status: 400 });
    }

    const conn = await prisma.spoolmanConnection.findFirst();
    if (!conn) {
      return NextResponse.json({ error: 'Spoolman not configured' }, { status: 400 });
    }

    const client = new SpoolmanClient(conn.url);
    const spool = await client.measureSpool(spoolId, weight);
    const name = spool.filament.name || spool.filament.material;
    const remaining = typeof spool.remaining_weight === 'number' ? Math.round(spool.remaining_weight) : null;

    try {
      await createActivityLog({
        type: 'spool_measured',
        message: remaining !== null
          ? `Weighed spool #${spoolId} (${name}): ${weight}g gross (${remaining}g remaining)`
          : `Weighed spool #${spoolId} (${name}): ${weight}g gross`,
        details: { spoolId, grossWeight: weight, remainingWeight: spool.remaining_weight },
      });
    } catch (err) {
      console.warn('Could not log spool measurement:', err);
    }

    spoolEvents.emit(SPOOL_UPDATED, {
      type: 'measured',
      spoolId,
      spoolName: name,
      newWeight: spool.remaining_weight,
      timestamp: Date.now(),
    });

    void checkAndUpdateAlerts().catch((err) => {
      console.error('Failed to update alerts after measure:', err);
    });

    return NextResponse.json({ success: true, spool });
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    if (status === 400 || status === 404 || status === 422) {
      const extracted = extractSpoolmanMessage(error);
      const msg = status === 404
        ? (extracted && extracted.toLowerCase() !== 'not found'
            ? extracted
            : 'Spool not found or this Spoolman version does not support scale measurements')
        : (extracted || 'Spoolman rejected this weight measurement. Check that empty spool weight is set.');
      return NextResponse.json({ error: msg }, { status });
    }
    console.error('Error measuring spool:', error);
    return NextResponse.json({ error: 'Failed to update spool weight in Spoolman' }, { status: 500 });
  }
}
