import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { SpoolmanClient, TagHeldError } from '@/lib/api/spoolman';
import { createActivityLog } from '@/lib/activity-log';
import { normalizeTagUid } from '@/lib/scan-codes';
import { isPositiveSafeInt, parseJsonObject } from '@/lib/url-safety';

/**
 * Link an NFC tag to a spool in Spoolman (0.27+, #89), so the tag's UID
 * identifies the spool in Spoolman and in tools that read tags through it.
 * `{ supported: false }` when Spoolman is older. With `move: false` (a tag
 * being read, not written), a tag Spoolman already knows is left alone.
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { spoolId, uid, move } = parsed.data;
    if (!isPositiveSafeInt(spoolId)) {
      return NextResponse.json({ error: 'spoolId is required and must be a positive integer' }, { status: 400 });
    }
    const tagUid = typeof uid === 'string' ? normalizeTagUid(uid) : '';
    if (!tagUid) {
      return NextResponse.json({ error: 'uid must be a tag UID' }, { status: 400 });
    }

    const spoolmanConnection = await prisma.spoolmanConnection.findFirst();
    if (!spoolmanConnection) {
      return NextResponse.json({ error: 'Spoolman not configured' }, { status: 400 });
    }
    const client = new SpoolmanClient(spoolmanConnection.url);
    const support = await client.checkVersionAtLeast(27);
    if (support === 'unreachable') {
      return NextResponse.json({ error: 'Spoolman could not be reached' }, { status: 503 });
    }
    if (support === 'unsupported') {
      return NextResponse.json({ supported: false });
    }

    // A tag that is only being read is linked if Spoolman doesn't know it yet,
    // and left alone (no write) if it does, whichever spool that is.
    if (move === false) {
      const holder = await client.findSpoolByTagUid(tagUid);
      if (holder) return NextResponse.json({ supported: true, linked: false, heldBy: holder.id });
    }

    const { movedFrom } = await client.linkTagUid(spoolId, tagUid, { move: move !== false });
    try {
      await createActivityLog({
        type: 'tag_linked',
        message: movedFrom !== null
          ? `Linked NFC tag ${tagUid} to spool #${spoolId} in Spoolman (moved from spool #${movedFrom})`
          : `Linked NFC tag ${tagUid} to spool #${spoolId} in Spoolman`,
        details: { spoolId, uid: tagUid, movedFrom },
      });
    } catch (err) {
      console.warn('Could not log linked NFC tag:', err);
    }
    return NextResponse.json({ supported: true, linked: true, movedFrom });
  } catch (error) {
    if (error instanceof TagHeldError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    console.error('Error linking a tag:', error);
    return NextResponse.json({ error: 'Failed to link the tag in Spoolman' }, { status: 500 });
  }
}
