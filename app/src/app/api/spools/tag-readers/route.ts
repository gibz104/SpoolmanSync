import { NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { INTERNAL_WEB_READER_ID } from '@/lib/spoolman-tag-relay';

/**
 * List recently seen hardware NFC/RFID readers registered in Spoolman 0.27+'s
 * tag scan relay (`GET /api/v1/tag/reader`).
 */
export async function GET() {
  try {
    const conn = await prisma.spoolmanConnection.findFirst();
    if (!conn) {
      return NextResponse.json({ supported: false, readers: [] });
    }

    const client = new SpoolmanClient(conn.url);
    const supported = await client.supportsTagUids().catch(() => false);
    if (!supported) {
      return NextResponse.json({ supported: false, readers: [] });
    }

    const readers = (await client.listTagReaders().catch(() => []))
      .filter((r) => r.reader_id !== INTERNAL_WEB_READER_ID);
    return NextResponse.json({ supported: true, readers });
  } catch (error) {
    console.error('Error listing Spoolman tag readers:', error);
    return NextResponse.json({ error: 'Failed to list tag readers' }, { status: 500 });
  }
}
