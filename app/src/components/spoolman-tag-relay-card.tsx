'use client';

import { useCallback, useState } from 'react';
import { useRouter } from 'next/navigation';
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
}

/**
 * Pair this browser with an ESPHome / Home Assistant / PN532 NFC reader
 * reporting scans to Spoolman 0.27+'s tag scan relay. Works on any browser
 * (including iOS, desktop, and the Home Assistant sidebar).
 */
export function SpoolmanTagRelayCard({ spools }: SpoolmanTagRelayCardProps) {
  const router = useRouter();
  const [pendingScan, setPendingScan] = useState<RelayTagScan | null>(null);
  const [linking, setLinking] = useState(false);
  const [creating, setCreating] = useState(false);

  const handleRelayScan = useCallback((scan: RelayTagScan) => {
    if (scan.matchedSpoolId) {
      setPendingScan(null);
      router.push(`/scan/spool/${scan.matchedSpoolId}`);
      return;
    }
    setPendingScan(scan);
  }, [router]);

  const relay = useSpoolmanTagRelay(handleRelayScan);

  if (!relay.supported) return null;

  const handleLink = async (spool: Spool, uid: string) => {
    setLinking(true);
    const result = await linkTag(spool.id, uid);
    if (result.linked) {
      toast.success(`Tag linked to spool #${spool.id}`);
      router.push(`/scan/spool/${spool.id}`);
      return;
    }
    setLinking(false);
    toast.error(result.error || 'Could not link tag in Spoolman');
  };

  const handleCreateOpenPrintTag = async (scan: RelayTagScan) => {
    if (!scan.payloadB64) return;
    setCreating(true);
    const result = await scanOpenPrintTag(scan.uid, scan.payloadB64, true);
    if (result.scan?.matched_spool_id) {
      toast.success(`Created spool #${result.scan.matched_spool_id} in Spoolman`);
      router.push(`/scan/spool/${result.scan.matched_spool_id}`);
      return;
    }
    setCreating(false);
    toast.error(result.error || 'Spoolman could not create a spool from this OpenPrintTag');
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
            <Badge variant={relay.connected ? 'default' : 'secondary'} className="text-xs">
              {relay.connected ? 'Listening' : 'Connecting...'}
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
              relay.setSelection(e.target.value);
            }}
            className="flex h-9 flex-1 rounded-md border border-input bg-background px-3 py-1 text-sm"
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
                  {matchingSpools.length > 0
                    ? 'Pick one of its active spools to assign.'
                    : 'No active spools were found for this filament in Spoolman.'}
                </AlertDescription>
              </Alert>
              {matchingSpools.length > 0 && (
                <SpoolPickList
                  spools={matchingSpools}
                  onPick={spool => router.push(`/scan/spool/${spool.id}`)}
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
            <SpoolPickList
              spools={spools}
              onPick={spool => handleLink(spool, pendingScan.uid)}
              disabled={linking || creating}
            />
            <Button variant="outline" onClick={() => setPendingScan(null)} className="w-full" disabled={linking || creating}>
              Dismiss
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
