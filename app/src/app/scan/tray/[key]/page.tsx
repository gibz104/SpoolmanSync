'use client';

import { useState, useEffect, useRef, useSyncExternalStore, use } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { toast } from 'sonner';
import { ArrowLeft, CheckCircle2, Loader2 } from 'lucide-react';
import { Nav } from '@/components/nav';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { SpoolColorSwatch } from '@/components/spool-color-swatch';
import { SpoolPickList } from '@/components/spool-pick-list';
import type { Spool } from '@/lib/api/spoolman';
import { disableKioskMode, isKioskMode } from '@/lib/kiosk';
import { slotKeyFromSegment } from '@/lib/scan-codes';
import { assignSpool } from '@/lib/scan-client';
import { recentSpool, rememberSlot } from '@/lib/scan-memory';
import { slotLabel, slotOptions, type SlotOption } from '@/lib/slot-options';

const noopSubscribe = () => () => {};

function SpoolRow({ spool }: { spool: Spool }) {
  return (
    <div className="flex items-center gap-3">
      <SpoolColorSwatch filament={spool.filament} size="h-8 w-8" />
      <div className="min-w-0">
        <p className="font-medium truncate">
          {spool.filament.vendor?.name ? `${spool.filament.vendor.name} ` : ''}{spool.filament.name || spool.filament.material}
        </p>
        <p className="text-sm text-muted-foreground">{spool.filament.material} • #{spool.id}</p>
      </div>
    </div>
  );
}

/**
 * The page a slot's tag or QR code opens (#97): the AMS tray, external spool or
 * storage slot, what it holds, and a spool to put in it. Scanning a spool and
 * then its slot (or the other way round) assigns it in one tap.
 */
export default function SlotPage({ params }: { params: Promise<{ key: string }> }) {
  // Next.js hands the segment over still percent-encoded (a storage box's name can hold anything).
  const { key: segment } = use(params);
  const key = slotKeyFromSegment(segment);
  const router = useRouter();
  const [slot, setSlot] = useState<SlotOption | null>(null);
  const [spools, setSpools] = useState<Spool[]>([]);
  const [scanned, setScanned] = useState<Spool | null>(null);
  const [picking, setPicking] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [assigning, setAssigning] = useState(false);
  const kioskMode = useSyncExternalStore(noopSubscribe, isKioskMode, () => false);
  const [kioskDone, setKioskDone] = useState<string | null>(null);
  const [kioskWarning, setKioskWarning] = useState<string | null>(null);
  const redirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const assigningRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (redirectTimerRef.current !== null) {
        clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const [printersRes, spoolsRes] = await Promise.all([
          fetch('/api/printers', { signal: controller.signal }),
          fetch('/api/spools', { signal: controller.signal }),
        ]);
        if (!printersRes.ok || !spoolsRes.ok) {
          setError('Could not load printers and spools. Check the connections in Settings.');
          return;
        }
        const found = slotOptions((await printersRes.json()).printers ?? []).find(s => s.key === key);
        const allSpools: Spool[] = (await spoolsRes.json()).spools ?? [];
        if (!found || key === null) {
          setError('This slot no longer exists: it was removed, or its storage box renamed. Write its tag again from the Scan page.');
          return;
        }
        setSlot(found);
        setSpools(allSpools);
        rememberSlot(key);
        const recent = recentSpool();
        const candidate = recent !== null ? allSpools.find(s => s.id === recent) : undefined;
        if (candidate && candidate.id !== found.spool?.id) setScanned(candidate);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'An error occurred');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [key]);

  const assign = async (spool: Spool) => {
    if (!slot || assigningRef.current) return;
    assigningRef.current = true;
    setAssigning(true);
    try {
      const result = await assignSpool(spool.id, slot.key);
      if (!mountedRef.current) return;
      const driedSuffix = result.markedDried ? ' (updated Last Dried date)' : '';
      const writebackFailed = Boolean(result.writeback?.attempted && !result.writeback.ok);
      const writebackError = result.writeback?.error || 'printer sync failed';

      if (isKioskMode()) {
        setKioskDone(`${spool.filament.name || spool.filament.material} → ${slot.printer} ${slotLabel(slot)}`);
        setKioskWarning(writebackFailed ? `Printer sync failed: ${writebackError}` : null);
        if (writebackFailed) {
          toast.warning(`Spool assigned${driedSuffix}, but printer sync failed: ${writebackError}`);
        }
        if (redirectTimerRef.current !== null) {
          clearTimeout(redirectTimerRef.current);
        }
        redirectTimerRef.current = setTimeout(() => {
          redirectTimerRef.current = null;
          if (!mountedRef.current || !isKioskMode()) return;
          router.push('/kiosk');
        }, 1500);
      } else {
        if (writebackFailed) {
          toast.warning(`Spool #${spool.id} assigned${driedSuffix}, but printer sync failed: ${writebackError}`);
        } else if (result.writeback?.ok) {
          const targetLabel = result.writeback.brand === 'creality' ? 'Creality CFS' : 'Bambu tray';
          toast.success(`Spool #${spool.id} assigned and synced to ${targetLabel}${driedSuffix}`);
        } else {
          toast.success(`Spool #${spool.id} is now in ${slot.printer} ${slotLabel(slot)}${driedSuffix}`);
        }
        router.push('/');
      }
    } catch (err) {
      assigningRef.current = false;
      if (!mountedRef.current) return;
      toast.error(err instanceof Error ? err.message : 'Failed to assign');
      setAssigning(false);
    }
  };

  // Kiosk mode: the same success screen the spool page shows.
  if (kioskDone) {
    return (
      <div className="min-h-screen bg-background flex flex-col items-center justify-center p-[clamp(1rem,4vw,2rem)]">
        <CheckCircle2 className="h-[clamp(3rem,15vw,5rem)] w-[clamp(3rem,15vw,5rem)] text-green-500 mb-[clamp(0.5rem,2vw,1rem)]" />
        <h1 className="text-[clamp(1.25rem,5vw,2rem)] font-bold text-center text-green-500">Assigned!</h1>
        <p className="text-[clamp(0.75rem,3vw,1rem)] text-muted-foreground text-center mt-[clamp(0.25rem,1vw,0.5rem)]">
          {kioskDone}
        </p>
        {kioskWarning && (
          <p className="text-[clamp(0.7rem,2.75vw,0.9rem)] text-amber-600 dark:text-amber-400 text-center mt-2 max-w-md">
            {kioskWarning}
          </p>
        )}
      </div>
    );
  }

  // Kiosk mode: clean touch-friendly layout without desktop navigation.
  if (kioskMode) {
    return (
      <div className="min-h-screen bg-background flex flex-col p-[clamp(0.75rem,3vw,1.5rem)]">
        {loading && (
          <div className="flex-1 flex items-center justify-center">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          </div>
        )}

        {!loading && error && (
          <div className="flex-1 flex flex-col items-center justify-center gap-4 text-center">
            <p className="text-[clamp(0.875rem,3.5vw,1.125rem)] text-destructive">{error}</p>
            <Link
              href="/kiosk"
              className="text-[clamp(0.75rem,3vw,0.875rem)] text-primary hover:underline"
            >
              Back to scanner
            </Link>
          </div>
        )}

        {!loading && !error && slot && (
          <div className="flex-1 flex flex-col space-y-4">
            <div className="rounded-lg border bg-muted/50 p-[clamp(0.75rem,3vw,1rem)]">
              <p className="text-[clamp(1rem,4vw,1.25rem)] font-semibold">{slot.printer}</p>
              <p className="text-[clamp(0.75rem,3vw,0.95rem)] text-muted-foreground">{slotLabel(slot)}</p>
              {slot.spool ? (
                <div className="mt-3 pt-3 border-t space-y-1.5">
                  <p className="text-xs text-muted-foreground">Currently holds</p>
                  <SpoolRow spool={slot.spool} />
                </div>
              ) : (
                <p className="text-xs text-muted-foreground mt-2">No spool assigned</p>
              )}
            </div>

            {scanned && !picking ? (
              <div className="rounded-xl border-2 border-primary bg-primary/5 p-[clamp(0.75rem,3vw,1rem)] space-y-4">
                <div>
                  <p className="text-[clamp(0.875rem,3.5vw,1.125rem)] font-semibold">
                    Put the spool you just scanned here?
                  </p>
                  {slot.spool && (
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Spool #{slot.spool.id} will be unassigned from this slot.
                    </p>
                  )}
                </div>
                <SpoolRow spool={scanned} />
                <div className="flex flex-col sm:flex-row gap-2">
                  <Button size="lg" className="flex-1" onClick={() => assign(scanned)} disabled={assigning}>
                    {assigning && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                    Put it here
                  </Button>
                  <Button size="lg" variant="outline" onClick={() => setPicking(true)} disabled={assigning}>
                    Pick another
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-2 flex-1">
                <h2 className="text-[clamp(0.75rem,3vw,1rem)] font-medium text-muted-foreground">
                  Pick a spool for this slot:
                </h2>
                <SpoolPickList spools={spools} onPick={assign} disabled={assigning} excludeId={slot.spool?.id} />
              </div>
            )}
          </div>
        )}

        <div className="flex items-center justify-between pt-[clamp(0.5rem,2vw,0.75rem)] mt-auto">
          <Link
            href="/kiosk"
            className="text-[clamp(0.625rem,2.5vw,0.75rem)] text-muted-foreground/60 hover:text-muted-foreground"
          >
            &larr; Back
          </Link>
          <button
            onClick={() => {
              if (redirectTimerRef.current !== null) {
                clearTimeout(redirectTimerRef.current);
                redirectTimerRef.current = null;
              }
              disableKioskMode();
              router.push('/');
            }}
            className="text-[clamp(0.625rem,2.5vw,0.75rem)] text-muted-foreground/40 hover:text-muted-foreground"
          >
            Exit Kiosk Mode
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <Nav />
      <main className="w-full max-w-2xl mx-auto py-6 px-3 sm:px-4 md:px-6">
        <div className="flex items-center gap-2 mb-6">
          <Link href="/scan">
            <Button variant="ghost" size="sm">
              <ArrowLeft className="h-4 w-4 mr-1" />
              Back
            </Button>
          </Link>
          <h1 className="text-xl sm:text-2xl font-bold">Slot</h1>
        </div>

        {loading && (
          <div className="flex items-center justify-center h-64">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          </div>
        )}

        {!loading && error && (
          <Card className="border-destructive">
            <CardContent className="pt-6">
              <p className="text-destructive mb-4">{error}</p>
              <Link href="/scan">
                <Button variant="outline">Go to Scan Page</Button>
              </Link>
            </CardContent>
          </Card>
        )}

        {!loading && !error && slot && (
          <div className="space-y-6">
            <Card>
              <CardHeader>
                <CardTitle>{slot.printer}</CardTitle>
                <CardDescription>{slotLabel(slot)}</CardDescription>
              </CardHeader>
              <CardContent>
                {slot.spool ? (
                  <div className="space-y-2">
                    <p className="text-sm text-muted-foreground">Holds</p>
                    <SpoolRow spool={slot.spool} />
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">No spool assigned</p>
                )}
              </CardContent>
            </Card>

            {scanned && !picking ? (
              <Card className="border-primary">
                <CardHeader>
                  <CardTitle>Put the spool you just scanned here?</CardTitle>
                  {slot.spool && (
                    <CardDescription>Spool #{slot.spool.id} will be unassigned from this slot.</CardDescription>
                  )}
                </CardHeader>
                <CardContent className="space-y-4">
                  <SpoolRow spool={scanned} />
                  <div className="flex gap-2">
                    <Button className="flex-1" onClick={() => assign(scanned)} disabled={assigning}>
                      {assigning && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                      Put it here
                    </Button>
                    <Button variant="outline" onClick={() => setPicking(true)} disabled={assigning}>
                      Pick another
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ) : (
              <Card>
                <CardHeader>
                  <CardTitle>Pick a spool for this slot</CardTitle>
                  <CardDescription>
                    Or scan a spool&apos;s tag or QR code next, and it will offer this slot.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <SpoolPickList spools={spools} onPick={assign} disabled={assigning} excludeId={slot.spool?.id} />
                </CardContent>
              </Card>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
