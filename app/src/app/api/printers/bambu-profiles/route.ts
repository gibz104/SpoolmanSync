import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { HomeAssistantClient } from '@/lib/api/homeassistant';
import { SpoolmanClient } from '@/lib/api/spoolman';
import { FALLBACK_BAMBU_PROFILES, parseBambuFilamentData } from '@/lib/bambu-profiles';
import { isPathSegment, isPositiveSafeInt, parseJsonObject } from '@/lib/url-safety';

const VALID_PROFILE_ID = /^[A-Za-z0-9_-]{2,32}$/;

/**
 * GET /api/printers/bambu-profiles?deviceId=...
 * Fetches Bambu filament profiles (built-in + custom cloud slicer presets) via
 * ha-bambulab's `bambu_lab.get_filament_data` service, falling back to generic
 * Bambu presets if unavailable.
 */
export async function GET(request: NextRequest) {
  try {
    const rawDeviceId = request.nextUrl.searchParams.get('deviceId');
    const deviceId = rawDeviceId?.trim() || '';
    if (deviceId && !isPathSegment(deviceId)) {
      return NextResponse.json({ error: 'Invalid deviceId' }, { status: 400 });
    }
    const haClient = await HomeAssistantClient.fromConnection();
    if (!haClient) {
      return NextResponse.json({ profiles: FALLBACK_BAMBU_PROFILES, source: 'fallback' });
    }

    let targetDeviceId = deviceId;
    if (!targetDeviceId) {
      const printers = await haClient.discoverPrinters();
      const firstBambu = printers.find((p) => p.brand === 'bambu_lab' && p.device_id);
      targetDeviceId = firstBambu?.device_id || '';
    }

    if (!targetDeviceId) {
      return NextResponse.json({ profiles: FALLBACK_BAMBU_PROFILES, source: 'fallback' });
    }

    try {
      const raw = await haClient.callServiceWithResponse('bambu_lab', 'get_filament_data', {
        device_id: targetDeviceId,
      });
      const profiles = parseBambuFilamentData(raw);
      if (profiles.length > 0) {
        return NextResponse.json({ profiles, source: 'printer' });
      }
    } catch (err) {
      console.warn('[bambu-profiles] get_filament_data failed, using fallback presets:', err);
    }

    return NextResponse.json({ profiles: FALLBACK_BAMBU_PROFILES, source: 'fallback' });
  } catch (error) {
    console.error('Error fetching Bambu filament profiles:', error);
    return NextResponse.json({ profiles: FALLBACK_BAMBU_PROFILES, source: 'fallback' });
  }
}

/**
 * POST /api/printers/bambu-profiles
 * Save (or clear) `extra.bambu_profile_id` on a Spoolman filament so future
 * assignments reuse the chosen Bambu filament profile automatically.
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { filamentId, profileId } = parsed.data;

    if (!isPositiveSafeInt(filamentId)) {
      return NextResponse.json({ error: 'filamentId must be a positive integer' }, { status: 400 });
    }
    if (typeof profileId !== 'string') {
      return NextResponse.json({ error: 'profileId must be a string' }, { status: 400 });
    }
    const cleaned = profileId.trim();
    if (cleaned && !VALID_PROFILE_ID.test(cleaned)) {
      return NextResponse.json({ error: 'Invalid Bambu profile ID' }, { status: 400 });
    }

    const conn = await prisma.spoolmanConnection.findFirst();
    if (!conn) {
      return NextResponse.json({ error: 'Spoolman not configured' }, { status: 400 });
    }

    const client = new SpoolmanClient(conn.url);
    const filament = await client.setFilamentBambuProfile(filamentId, cleaned);
    return NextResponse.json({ success: true, filament, profileId: cleaned });
  } catch (error) {
    console.error('Error saving Bambu profile ID to Spoolman:', error);
    return NextResponse.json({ error: 'Failed to save Bambu profile in Spoolman' }, { status: 500 });
  }
}
