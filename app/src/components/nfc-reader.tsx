'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Nfc, Loader2, Link2, PlusCircle, Tag } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { SpoolPickList } from '@/components/spool-pick-list';
import type { Spool } from '@/lib/api/spoolman';
import { formatDecodedTagSummary } from '@/lib/openprinttag';
import { scanTargetPath } from '@/lib/scan-codes';
import { linkTag, scanOpenPrintTag } from '@/lib/scan-client';
import { useTagTap } from '@/lib/use-tag-tap';

/**
 * Read an NFC tag with this phone and open what it points at (#89): a spool or
 * slot link written on the tag, the spool or filament Spoolman has the tag's
 * UID linked to, or an OpenPrintTag payload decoded by Spoolman 0.27.1+.
 * Only rendered where Web NFC works (see web-nfc.ts).
 */
export function NFCReader({ spools, spoolsLoading = false }: { spools: Spool[]; spoolsLoading?: boolean }) {
  const router = useRouter();
  const tap = useTagTap(target => router.push(scanTargetPath(target)));
  const { state } = tap;
  const [linking, setLinking] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const handleStart = () => {
    setCreateError(null);
    void tap.start();
  };

  const handleCancel = () => {
    setCreateError(null);
    tap.cancel();
  };

  const handleLink = async (spool: Spool, uid: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setLinking(true);
    setCreateError(null);
    let navigated = false;
    try {
      const result = await linkTag(spool.id, uid);
      if (result.linked) {
        navigated = true;
        toast.success(`Tag linked to spool #${spool.id}`);
        router.push(`/scan/spool/${spool.id}`);
        return;
      }
      tap.fail(result.supported
        ? result.error || 'Could not link the tag in Spoolman.'
        : 'Linking tags to spools needs Spoolman 0.27 or later.');
    } finally {
      if (!navigated) {
        busyRef.current = false;
        setLinking(false);
      }
    }
  };

  const handleCreateOpenPrintTag = async (uid: string, payloadB64: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setCreating(true);
    setCreateError(null);
    let navigated = false;
    try {
      const result = await scanOpenPrintTag(uid, payloadB64, true);
      if (result.scan?.matched_spool_id) {
        navigated = true;
        toast.success(
          result.scan.created === false
            ? `Matched spool #${result.scan.matched_spool_id}`
            : `Created spool #${result.scan.matched_spool_id} in Spoolman`
        );
        router.push(`/scan/spool/${result.scan.matched_spool_id}`);
        return;
      }
      setCreateError(result.error || 'Spoolman could not create a spool from this OpenPrintTag.');
    } finally {
      if (!navigated) {
        busyRef.current = false;
        setCreating(false);
      }
    }
  };

  return (
    <div className="space-y-4">
      {(state.step === 'idle' || state.step === 'error') && (
        <Button onClick={handleStart} className="w-full">
          <Nfc className="h-4 w-4 mr-2" />
          Read NFC Tag
        </Button>
      )}

      {(state.step === 'reading' || state.step === 'looking-up') && (
        <div className="flex gap-2">
          <Button disabled className="flex-1">
            <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            {state.step === 'reading' ? 'Hold a tag near your phone...' : 'Looking the tag up...'}
          </Button>
          <Button variant="outline" onClick={handleCancel}>Cancel</Button>
        </div>
      )}

      {state.step === 'reading' && state.hint && (
        <p className="text-sm text-muted-foreground">{state.hint}</p>
      )}

      {state.step === 'error' && (
        <Alert variant="destructive">
          <AlertDescription>{state.message}</AlertDescription>
        </Alert>
      )}

      {state.step === 'filament' && (() => {
        const matchingSpools = spools.filter(s => s.filament.id === state.filamentId);
        return (
          <div className="space-y-3">
            <Alert>
              <Tag className="h-4 w-4" />
              <AlertTitle>
                Tag linked to filament {state.filamentName ? `"${state.filamentName}"` : `#${state.filamentId}`}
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
                onPick={spool => router.push(`/scan/spool/${spool.id}`)}
              />
            )}
            <Button variant="outline" onClick={handleCancel} className="w-full">
              Cancel
            </Button>
          </div>
        );
      })()}

      {state.step === 'unlinked' && (
        <div className="space-y-3">
          {state.decoded && state.openPrintTagPayloadB64 && state.decoded.material_class === 'FFF' && (
            <div className="rounded-lg border p-3 space-y-2.5 bg-muted/40">
              <div className="flex items-center gap-2">
                {state.decoded.color_hex && (
                  <span
                    className="h-4 w-4 rounded-full border shrink-0"
                    style={{ backgroundColor: state.decoded.color_hex.startsWith('#') ? state.decoded.color_hex : `#${state.decoded.color_hex}` }}
                  />
                )}
                <div className="min-w-0">
                  <p className="text-sm font-medium truncate">
                    OpenPrintTag detected
                  </p>
                  <p className="text-xs text-muted-foreground truncate">
                    {formatDecodedTagSummary(state.decoded)}
                  </p>
                </div>
              </div>
              {createError && (
                <p className="text-xs text-destructive">{createError}</p>
              )}
              <Button
                type="button"
                className="w-full"
                onClick={() => handleCreateOpenPrintTag(state.uid, state.openPrintTagPayloadB64!)}
                disabled={creating || linking}
              >
                {creating ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <PlusCircle className="h-4 w-4 mr-2" />}
                Create spool in Spoolman
              </Button>
            </div>
          )}
          <Alert>
            <Link2 className="h-4 w-4" />
            <AlertTitle>This tag is not linked to a spool</AlertTitle>
            <AlertDescription>
              Pick an existing spool to link it, and Spoolman will recognize this tag from now on.
              <span className="block font-mono text-xs text-muted-foreground mt-1">{state.uid}</span>
            </AlertDescription>
          </Alert>
          {spoolsLoading ? (
            <div className="flex items-center justify-center py-6">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <SpoolPickList spools={spools} onPick={spool => handleLink(spool, state.uid)} disabled={linking || creating} />
          )}
          <Button variant="outline" onClick={handleCancel} className="w-full" disabled={linking || creating}>
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}
