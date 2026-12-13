'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Link2, Loader2, PlusCircle, Radio, RefreshCw, Tag } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { SpoolPickList } from '@/components/spool-pick-list';
import type { Spool } from '@/lib/api/spoolman';
import { formatDecodedTagSummary } from '@/lib/openprinttag';
import { linkTag, scanOpenPrintTag } from '@/lib/scan-client';
import type { RelayTagScan } from '@/lib/spoolman-tag-relay';
import { useSpoolmanTagRelay } from '@/lib/use-spoolman-tag-relay';

interface SpoolmanTagRelayCardProps {
  spools: Spool[];
  spoolsLoading?: boolean;
}

const RELAY_DEDUPE_WINDOW_MS = 1500;

/**
 * Pair this browser with an ESPHome / Home Assistant / PN532 NFC reader
 * reporting scans to Spoolman 0.27+'s tag scan relay. Works on any browser
 * (including iOS, desktop, and the Home Assistant sidebar).
 */
export function SpoolmanTagRelayCard({ spools, spoolsLoading = false }: SpoolmanTagRelayCardProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [pendingScan, setPendingScan] = useState<RelayTagScan | null>(null);
  const [linking, setLinking] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [prevPathname, setPrevPathname] = useState(pathname);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const navResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScanRef = useRef<{ uid: string; at: number } | null>(null);

  if (prevPathname !== pathname) {
    setPrevPathname(pathname);
    setLinking(false);
    setCreating(false);
  }

  const clearNavResetTimer = useCallback(() => {
    if (navResetTimerRef.current !== null) {
      clearTimeout(navResetTimerRef.current);
      navResetTimerRef.current = null;
    }
  }, []);

  const armNavigationResetFallback = useCallback(() => {
    clearNavResetTimer();
    if (!mountedRef.current) return;
    navResetTimerRef.current = setTimeout(() => {
      navResetTimerRef.current = null;
      if (!mountedRef.current) return;
      busyRef.current = false;
      setLinking(false);
      setCreating(false);
    }, 4000);
  }, [clearNavResetTimer]);

  useEffect(() => {
    busyRef.current = false;
    clearNavResetTimer();
  }, [pathname, clearNavResetTimer]);

  useEffect(() => {
    mountedRef.current = true;
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        clearNavResetTimer();
        busyRef.current = false;
        setLinking(false);
        setCreating(false);
      }
    };
    window.addEventListener('pageshow', handlePageShow);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('pageshow', handlePageShow);
      clearNavResetTimer();
    };
  }, [clearNavResetTimer]);

  const handleRelayScan = useCallback((scan: RelayTagScan) => {
    if (!mountedRef.current || busyRef.current) return;

    const uid = scan.uid.trim().toLowerCase();
    const now = Date.now();
    if (
      uid &&
      lastScanRef.current &&
      lastScanRef.current.uid === uid &&
      now - lastScanRef.current.at < RELAY_DEDUPE_WINDOW_MS
    ) {
      return;
    }
    if (uid) {
      lastScanRef.current = { uid, at: now };
    }

    setCreateError(null);
    if (scan.matchedSpoolId) {
      busyRef.current = true;
      armNavigationResetFallback();
      setPendingScan(null);
      router.push(`/scan/spool/${scan.matchedSpoolId}`);
      return;
    }
    setPendingScan(scan);
  }, [router, armNavigationResetFallback]);

  const relay = useSpoolmanTagRelay(handleRelayScan);

  if (!relay.supported) return null;

  const handleLink = async (spool: Spool, uid: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setLinking(true);
    setCreateError(null);
    let navigated = false;
    try {
      const result = await linkTag(spool.id, uid);
      if (!mountedRef.current) return;
      if (result.linked) {
        navigated = true;
        armNavigationResetFallback();
        toast.success(`Tag linked to spool #${spool.id}`);
        router.push(`/scan/spool/${spool.id}`);
        return;
      }
      toast.error(result.error || 'Could not link tag in Spoolman');
    } finally {
      if (!navigated) {
        busyRef.current = false;
        if (mountedRef.current) {
          setLinking(false);
        }
      }
    }
  };

  const handleCreateOpenPrintTag = async (scan: RelayTagScan) => {
    if (!scan.payloadB64 || busyRef.current) return;
    busyRef.current = true;
    setCreating(true);
    setCreateError(null);
    let navigated = false;
    try {
      const result = await scanOpenPrintTag(scan.uid, scan.payloadB64, true);
      if (!mountedRef.current) return;
      if (result.scan?.matched_spool_id) {
        navigated = true;
        armNavigationResetFallback();
        toast.success(
          result.scan.created === false
            ? `Matched spool #${result.scan.matched_spool_id}`
            : `Created spool #${result.scan.matched_spool_id} in Spoolman`
        );
        router.push(`/scan/spool/${result.scan.matched_spool_id}`);
        return;
      }
      const message = result.error || 'Spoolman could not create a spool from this OpenPrintTag';
      setCreateError(message);
      toast.error(message);
    } finally {
      if (!navigated) {
        busyRef.current = false;
        if (mountedRef.current) {
          setCreating(false);
        }
      }
    }
  };

  const handlePickFilamentSpool = (spool: Spool) => {
    if (busyRef.current) return;
    busyRef.current = true;
    armNavigationResetFallback();
    router.push(`/scan/spool/${spool.id}`);
  };

  const selectionInList = !relay.selection
    || relay.selection === 'any'
    || relay.readers.some(r => r.reader_id === relay.selection);

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <Radio className="h-4 w-4" />
            Spoolman Hardware Reader
          </CardTitle>
          {relay.selection && (
            <Badge
              variant={
                relay.status === 'connected'
                  ? 'default'
                  : relay.status === 'error'
                    ? 'destructive'
                    : 'secondary'
              }
              className="text-xs"
              title={relay.errorMessage || undefined}
            >
              {relay.status === 'connected'
                ? 'Listening'
                : relay.status === 'error'
                  ? 'Unavailable'
                  : 'Connecting...'}
            </Badge>
          )}
        </div>
        <CardDescription>
          Receive live NFC/RFID taps from an ESPHome or PN532 reader connected to Spoolman. Works on iOS, desktop, and tablets.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center gap-2">
          <select
            aria-label="Spoolman tag reader"
            value={relay.selection}
            onChange={(e) => {
              setPendingScan(null);
              setCreateError(null);
              relay.setSelection(e.target.value);
            }}
            className="flex h-9 flex-1 min-w-0 rounded-md border border-input bg-background px-3 py-1 text-sm"
          >
            <option value="">Off</option>
            <option value="any">Any Spoolman reader</option>
            {!selectionInList && (
              <option value={relay.selection}>{relay.selection}</option>
            )}
            {relay.readers.map((reader) => (
              <option key={reader.reader_id} value={reader.reader_id}>
                {reader.name ? `${reader.name} (${reader.reader_id})` : reader.reader_id}
              </option>
            ))}
          </select>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="h-9 w-9 shrink-0"
            onClick={() => void relay.refreshReaders()}
            disabled={relay.loadingReaders}
            title="Refresh readers seen by Spoolman"
          >
            <RefreshCw className={`h-4 w-4 ${relay.loadingReaders ? 'animate-spin' : ''}`} />
          </Button>
        </div>

        {relay.status === 'error' && relay.errorMessage && (
          <p className="text-xs text-destructive">{relay.errorMessage}</p>
        )}

        {pendingScan && pendingScan.matchedFilamentId !== null && (() => {
          const matchingSpools = spools.filter(s => s.filament.id === pendingScan.matchedFilamentId);
          return (
            <div className="space-y-3">
              <Alert>
                <Tag className="h-4 w-4" />
                <AlertTitle>
                  Tag linked to filament {pendingScan.filamentName ? `"${pendingScan.filamentName}"` : `#${pendingScan.matchedFilamentId}`}
                </AlertTitle>
                <AlertDescription>
                  {spoolsLoading
                    ? 'Loading active spools from Spoolman...'
                    : matchingSpools.length > 0
                      ? 'Pick one of its active spools to assign.'
                      : 'No active spools were found for this filament in Spoolman.'}
                </AlertDescription>
              </Alert>
              {spoolsLoading ? (
                <div className="flex items-center justify-center py-6">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              ) : matchingSpools.length > 0 && (
                <SpoolPickList
                  spools={matchingSpools}
                  onPick={handlePickFilamentSpool}
                />
              )}
              <Button variant="outline" onClick={() => setPendingScan(null)} className="w-full">
                Dismiss
              </Button>
            </div>
          );
        })()}

        {pendingScan && pendingScan.matchedFilamentId === null && (
          <div className="space-y-3">
            {pendingScan.decoded && pendingScan.payloadB64 && pendingScan.decoded.material_class === 'FFF' && (
              <div className="rounded-lg border p-3 space-y-2.5 bg-muted/40">
                <div className="flex items-center gap-2">
                  {pendingScan.decoded.color_hex && (
                    <span
                      className="h-4 w-4 rounded-full border shrink-0"
                      style={{ backgroundColor: pendingScan.decoded.color_hex.startsWith('#') ? pendingScan.decoded.color_hex : `#${pendingScan.decoded.color_hex}` }}
                    />
                  )}
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">OpenPrintTag detected</p>
                    <p className="text-xs text-muted-foreground truncate">
                      {formatDecodedTagSummary(pendingScan.decoded)}
                    </p>
                  </div>
                </div>
                {createError && (
                  <p className="text-xs text-destructive">{createError}</p>
                )}
                <Button
                  type="button"
                  className="w-full"
                  onClick={() => handleCreateOpenPrintTag(pendingScan)}
                  disabled={creating || linking}
                >
                  {creating ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <PlusCircle className="h-4 w-4 mr-2" />}
                  Create spool in Spoolman
                </Button>
              </div>
            )}
            <Alert>
              <Link2 className="h-4 w-4" />
              <AlertTitle>Unlinked tag from {pendingScan.readerName || pendingScan.readerId}</AlertTitle>
              <AlertDescription>
                Pick a spool to link this tag in Spoolman.
                <span className="block font-mono text-xs text-muted-foreground mt-1">{pendingScan.uid}</span>
              </AlertDescription>
            </Alert>
            {spoolsLoading ? (
              <div className="flex items-center justify-center py-6">
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
              </div>
            ) : (
              <SpoolPickList
                spools={spools}
                onPick={spool => handleLink(spool, pendingScan.uid)}
                disabled={linking || creating}
              />
            )}
            <Button
              variant="outline"
              onClick={() => {
                setPendingScan(null);
                setCreateError(null);
              }}
              className="w-full"
              disabled={linking || creating}
            >
              Dismiss
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
