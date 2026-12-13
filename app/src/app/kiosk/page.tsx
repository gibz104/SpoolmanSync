'use client';

import { useState, useEffect, useRef, useCallback, useSyncExternalStore } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Loader2, Nfc, MonitorSmartphone, PlusCircle, Radio, RefreshCw } from 'lucide-react';
import { SpoolColorSwatch } from '@/components/spool-color-swatch';
import type { Spool } from '@/lib/api/spoolman';
import { isKioskMode, enableKioskMode, disableKioskMode } from '@/lib/kiosk';
import { formatDecodedTagSummary } from '@/lib/openprinttag';
import { scanTargetPath } from '@/lib/scan-codes';
import { lookUpScanCode, scanOpenPrintTag } from '@/lib/scan-client';
import type { RelayTagScan } from '@/lib/spoolman-tag-relay';
import { useSpoolmanTagRelay } from '@/lib/use-spoolman-tag-relay';

const RELAY_DEDUPE_WINDOW_MS = 1500;
const noopSubscribe = () => () => {};

export default function KioskPage() {
  const router = useRouter();
  const pathname = usePathname();
  const hydrated = useSyncExternalStore(noopSubscribe, () => true, () => false);
  const [overrideEnabled, setOverrideEnabled] = useState<boolean | null>(null);
  const enabled = overrideEnabled ?? (hydrated ? isKioskMode() : false);
  const [scanInput, setScanInput] = useState('');
  const [notFound, setNotFound] = useState<string | null>(null);
  const [filamentPick, setFilamentPick] = useState<{ id: number; name?: string; spools: Spool[] } | null>(null);
  const [pendingOpenPrintTag, setPendingOpenPrintTag] = useState<RelayTagScan | null>(null);
  const [creatingFromTag, setCreatingFromTag] = useState(false);
  const [createTagError, setCreateTagError] = useState<string | null>(null);
  const [prevPathname, setPrevPathname] = useState(pathname);
  const inputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const creatingFromTagRef = useRef(false);
  const navResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRelayScanRef = useRef<{ uid: string; at: number } | null>(null);
  const filamentFetchAbortRef = useRef<AbortController | null>(null);
  const filamentFetchSeqRef = useRef(0);
  const scanSeqRef = useRef(0);

  if (prevPathname !== pathname) {
    setPrevPathname(pathname);
    setCreatingFromTag(false);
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
      creatingFromTagRef.current = false;
      setCreatingFromTag(false);
    }, 4000);
  }, [clearNavResetTimer]);

  useEffect(() => {
    creatingFromTagRef.current = false;
    clearNavResetTimer();
  }, [pathname, clearNavResetTimer]);

  useEffect(() => {
    mountedRef.current = true;
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        clearNavResetTimer();
        creatingFromTagRef.current = false;
        setCreatingFromTag(false);
      }
    };
    window.addEventListener('pageshow', handlePageShow);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('pageshow', handlePageShow);
      clearNavResetTimer();
      filamentFetchAbortRef.current?.abort();
      scanSeqRef.current += 1;
    };
  }, [clearNavResetTimer]);

  const cancelFilamentLoad = useCallback(() => {
    filamentFetchAbortRef.current?.abort();
    filamentFetchAbortRef.current = null;
    filamentFetchSeqRef.current += 1;
  }, []);

  const loadSpoolsForFilament = useCallback(async (filamentId: number, filamentName?: string) => {
    filamentFetchAbortRef.current?.abort();
    const controller = new AbortController();
    filamentFetchAbortRef.current = controller;
    const seq = ++filamentFetchSeqRef.current;

    try {
      const res = await fetch('/api/spools', { signal: controller.signal });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      if (!mountedRef.current || controller.signal.aborted || seq !== filamentFetchSeqRef.current) return;
      const list = ((data.spools || []) as Spool[]).filter(s => s.filament.id === filamentId);
      setFilamentPick({ id: filamentId, name: filamentName, spools: list });
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      if (!mountedRef.current || seq !== filamentFetchSeqRef.current) return;
      setNotFound('Could not load spools for that filament');
    }
  }, []);

  const handleRelayScan = useCallback((scan: RelayTagScan) => {
    if (!mountedRef.current || !enabled || creatingFromTagRef.current) return;

    const uid = scan.uid.trim().toLowerCase();
    const now = Date.now();
    if (
      uid &&
      lastRelayScanRef.current &&
      lastRelayScanRef.current.uid === uid &&
      now - lastRelayScanRef.current.at < RELAY_DEDUPE_WINDOW_MS
    ) {
      return;
    }
    if (uid) {
      lastRelayScanRef.current = { uid, at: now };
    }

    scanSeqRef.current += 1;
    cancelFilamentLoad();
    setNotFound(null);
    setFilamentPick(null);
    setPendingOpenPrintTag(null);
    setCreateTagError(null);

    if (scan.matchedSpoolId) {
      creatingFromTagRef.current = true;
      armNavigationResetFallback();
      router.push(`/scan/spool/${scan.matchedSpoolId}`);
      return;
    }
    if (scan.matchedFilamentId) {
      void loadSpoolsForFilament(scan.matchedFilamentId, scan.filamentName);
      return;
    }
    if (scan.decoded && scan.payloadB64 && scan.decoded.material_class === 'FFF') {
      setPendingOpenPrintTag(scan);
      return;
    }
    setNotFound(`Tag ${scan.uid} is not linked to a spool in Spoolman yet.`);
  }, [enabled, router, loadSpoolsForFilament, cancelFilamentLoad, armNavigationResetFallback]);

  const relay = useSpoolmanTagRelay(handleRelayScan);

  const focusScanInput = useCallback(() => {
    if (relay.selection) return;
    const input = inputRef.current;
    if (!input) return;
    const active = document.activeElement;
    if (active === input) return;
    if (active && ['SELECT', 'BUTTON', 'INPUT', 'A', 'TEXTAREA'].includes(active.tagName)) return;
    input.focus();
  }, [relay.selection]);

  // Event-driven focus management for USB keyboard readers: focus when idle
  // screen mounts or returns from a modal choice, and when the window regains
  // focus, without polling or stealing focus from controls or hardware relays.
  useEffect(() => {
    if (!enabled || filamentPick || pendingOpenPrintTag || relay.selection) return;
    focusScanInput();
    const handleWindowFocus = () => {
      if (document.visibilityState === 'hidden') return;
      focusScanInput();
    };
    window.addEventListener('focus', handleWindowFocus);
    document.addEventListener('visibilitychange', handleWindowFocus);
    return () => {
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleWindowFocus);
    };
  }, [enabled, filamentPick, pendingOpenPrintTag, relay.selection, focusScanInput]);

  const handleEnable = () => {
    enableKioskMode();
    setOverrideEnabled(true);
  };

  const handleExit = () => {
    scanSeqRef.current += 1;
    cancelFilamentLoad();
    disableKioskMode();
    setOverrideEnabled(false);
    router.push('/');
  };

  const handleCreateFromOpenPrintTag = async () => {
    if (!pendingOpenPrintTag?.payloadB64 || creatingFromTagRef.current) return;
    creatingFromTagRef.current = true;
    setCreatingFromTag(true);
    setCreateTagError(null);
    const scanSeq = ++scanSeqRef.current;
    let navigated = false;
    try {
      const result = await scanOpenPrintTag(pendingOpenPrintTag.uid, pendingOpenPrintTag.payloadB64, true);
      if (!mountedRef.current || scanSeq !== scanSeqRef.current) return;
      if (result.scan?.matched_spool_id) {
        navigated = true;
        scanSeqRef.current += 1;
        armNavigationResetFallback();
        router.push(`/scan/spool/${result.scan.matched_spool_id}`);
        return;
      }
      setCreateTagError(result.error || 'Could not create spool from OpenPrintTag');
    } finally {
      if (!navigated) {
        creatingFromTagRef.current = false;
        if (mountedRef.current) {
          setCreatingFromTag(false);
        }
      }
    }
  };

  // A reader types what the tag holds: a spool/filament/slot link, a spool id,
  // or the tag's UID, which Spoolman may have linked to a spool or filament.
  const handleScanSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (creatingFromTagRef.current) return;
      const code = scanInput.trim();
      setScanInput('');
      setNotFound(null);
      setFilamentPick(null);
      setPendingOpenPrintTag(null);
      setCreateTagError(null);
      cancelFilamentLoad();
      const scanSeq = ++scanSeqRef.current;
      if (!code) {
        if (!relay.selection) inputRef.current?.focus();
        return;
      }
      try {
        const target = await lookUpScanCode(code);
        if (!mountedRef.current || scanSeq !== scanSeqRef.current) return;
        if (!target) {
          setNotFound(`No spool found for ${code}`);
          if (!relay.selection) inputRef.current?.focus();
        } else if (target.kind === 'filament') {
          await loadSpoolsForFilament(target.id, target.name);
        } else {
          creatingFromTagRef.current = true;
          armNavigationResetFallback();
          router.push(scanTargetPath(target));
        }
      } catch {
        if (!mountedRef.current || scanSeq !== scanSeqRef.current) return;
        setNotFound('Could not look that up');
        if (!relay.selection) inputRef.current?.focus();
      }
    },
    [scanInput, router, loadSpoolsForFilament, cancelFilamentLoad, relay.selection, armNavigationResetFallback]
  );

  if (!hydrated) return null;

  const selectionInList = !relay.selection
    || relay.selection === 'any'
    || relay.readers.some(r => r.reader_id === relay.selection);

  const readerPicker = relay.supported ? (
    <div className="w-full space-y-1.5">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <Radio className="h-3.5 w-3.5" />
          Spoolman Tag Reader
        </span>
        {relay.selection && (
          <Badge
            variant={
              relay.status === 'connected'
                ? 'default'
                : relay.status === 'error'
                  ? 'destructive'
                  : 'secondary'
            }
            className="text-[10px] py-0"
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
      <div className="flex items-center gap-1.5">
        <select
          aria-label="Spoolman tag reader"
          value={relay.selection}
          onChange={(e) => relay.setSelection(e.target.value)}
          className="flex h-9 flex-1 min-w-0 rounded-md border border-input bg-background px-2.5 text-xs"
        >
          <option value="">USB keyboard / manual only</option>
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
          <RefreshCw className={`h-3.5 w-3.5 ${relay.loadingReaders ? 'animate-spin' : ''}`} />
        </Button>
      </div>
      {relay.status === 'error' && relay.errorMessage && (
        <p className="text-[11px] text-destructive">{relay.errorMessage}</p>
      )}
    </div>
  ) : null;

  // Setup screen: explain kiosk mode and let user opt in
  if (!enabled) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-4">
        <Card className="max-w-md w-full">
          <CardHeader className="text-center">
            <MonitorSmartphone className="h-12 w-12 mx-auto mb-2 text-muted-foreground" />
            <CardTitle>Kiosk Mode</CardTitle>
            <CardDescription>
              Optimized for small touchscreens with USB or Spoolman NFC/RFID readers.
              Provides a simplified interface for scanning spools and assigning them to
              printer trays.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="text-sm text-muted-foreground space-y-2">
              <p>When enabled on this device:</p>
              <ul className="list-disc pl-5 space-y-1">
                <li>Spool assignment pages use large, touch-friendly buttons</li>
                <li>Navigation is simplified for kiosk use</li>
                <li>Works with USB readers or ESPHome/PN532 readers paired through Spoolman</li>
                <li>Only affects this browser. Other devices are unchanged.</li>
              </ul>
            </div>
            {readerPicker}
            <Button onClick={handleEnable} className="w-full" size="lg">
              Enable Kiosk Mode
            </Button>
            <button
              onClick={() => router.push('/')}
              className="block w-full text-center text-sm text-muted-foreground hover:text-foreground"
            >
              Go back
            </button>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Filament-linked tag picker in kiosk mode
  if (filamentPick) {
    return (
      <div className="min-h-screen bg-background flex flex-col items-center justify-center p-[clamp(1rem,4vw,2rem)]">
        <div className="w-full max-w-md space-y-4">
          <div className="text-center">
            <h1 className="text-xl font-bold">
              {filamentPick.name || `Filament #${filamentPick.id}`}
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              {filamentPick.spools.length > 0
                ? 'Tap which spool you are loading'
                : 'No active spools were found for this filament'}
            </p>
          </div>
          <div className="space-y-2">
            {filamentPick.spools.map((spool) => (
              <Button
                key={spool.id}
                variant="outline"
                size="lg"
                className="w-full justify-start h-auto py-3 px-4"
                onClick={() => router.push(`/scan/spool/${spool.id}`)}
              >
                <SpoolColorSwatch filament={spool.filament} size="h-6 w-6" />
                <div className="text-left ml-2 min-w-0 flex-1">
                  <p className="font-medium truncate">
                    #{spool.id} {spool.filament.name || spool.filament.material}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {typeof spool.remaining_weight === 'number'
                      ? `${Math.round(spool.remaining_weight)}g remaining`
                      : 'Remaining weight unknown'}
                    {spool.location ? ` • ${spool.location}` : ''}
                  </p>
                </div>
              </Button>
            ))}
          </div>
          <Button
            variant="ghost"
            className="w-full"
            onClick={() => {
              cancelFilamentLoad();
              setFilamentPick(null);
            }}
          >
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  // Unmatched OpenPrintTag confirmation in kiosk mode
  if (pendingOpenPrintTag?.decoded) {
    return (
      <div className="min-h-screen bg-background flex flex-col items-center justify-center p-[clamp(1rem,4vw,2rem)]">
        <Card className="w-full max-w-md">
          <CardHeader className="text-center">
            <CardTitle>New OpenPrintTag Spool</CardTitle>
            <CardDescription>
              {formatDecodedTagSummary(pendingOpenPrintTag.decoded)}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {createTagError && (
              <p className="text-sm text-destructive text-center">{createTagError}</p>
            )}
            <Button
              size="lg"
              className="w-full"
              onClick={handleCreateFromOpenPrintTag}
              disabled={creatingFromTag}
            >
              {creatingFromTag
                ? <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                : <PlusCircle className="h-4 w-4 mr-2" />}
              Create Spool and Assign
            </Button>
            <Button
              variant="outline"
              className="w-full"
              onClick={() => {
                setPendingOpenPrintTag(null);
                setCreateTagError(null);
              }}
              disabled={creatingFromTag}
            >
              Cancel
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Idle screen: waiting for NFC scan
  return (
    <div className="min-h-screen bg-background flex flex-col items-center justify-center p-[clamp(1rem,4vw,2rem)]">
      <div className="flex-1 flex flex-col items-center justify-center w-full max-w-sm">
        <Nfc className="h-[clamp(3rem,15vw,6rem)] w-[clamp(3rem,15vw,6rem)] text-muted-foreground/50 mb-[clamp(0.5rem,3vw,1.5rem)]" />
        <h1 className="text-[clamp(1.25rem,5vw,2rem)] font-bold text-center mb-[clamp(0.25rem,1.5vw,0.5rem)]">
          Scan a Spool
        </h1>
        <p className="text-[clamp(0.75rem,3vw,1rem)] text-muted-foreground text-center mb-[clamp(1rem,4vw,2rem)]">
          Hold an NFC-tagged spool near the reader
        </p>
        <form onSubmit={handleScanSubmit} className="w-full">
          <Input
            ref={inputRef}
            value={scanInput}
            onChange={(e) => {
              setScanInput(e.target.value);
              setNotFound(null);
            }}
            placeholder="Waiting for scan..."
            className="text-center text-[clamp(0.875rem,3.5vw,1.125rem)] h-[clamp(2.5rem,8vw,3rem)]"
            autoFocus={!relay.selection}
          />
        </form>
        {notFound && (
          <p className="text-[clamp(0.75rem,3vw,1rem)] text-destructive mt-[clamp(0.5rem,2vw,1rem)] text-center">
            {notFound}
          </p>
        )}
        <p className="text-[clamp(0.625rem,2vw,0.75rem)] text-muted-foreground/50 mt-[clamp(0.5rem,2vw,1rem)] text-center">
          Or type a spool ID and press Enter
        </p>
        {readerPicker && (
          <div className="w-full mt-6 pt-4 border-t border-border/60">
            {readerPicker}
          </div>
        )}
      </div>
      <button
        onClick={handleExit}
        className="text-[clamp(0.625rem,2.5vw,0.75rem)] text-muted-foreground/40 hover:text-muted-foreground py-[clamp(0.5rem,2vw,1rem)]"
      >
        Exit Kiosk Mode
      </button>
    </div>
  );
}
