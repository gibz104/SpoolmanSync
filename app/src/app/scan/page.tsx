'use client';

import { Suspense, useState, useEffect, useCallback } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { Nav } from '@/components/nav';
import { QRScanner } from '@/components/qr-scanner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Input } from '@/components/ui/input';
import { Tag } from 'lucide-react';
import { toast } from 'sonner';
import type { Spool } from '@/lib/api/spoolman';
import { QRCodeGenerator } from '@/components/qr-code-generator';
import { NFCWriter } from '@/components/nfc-writer';
import { NFCReader } from '@/components/nfc-reader';
import { SpoolmanTagRelayCard } from '@/components/spoolman-tag-relay-card';
import { SpoolPickList } from '@/components/spool-pick-list';
import { SlotTags } from '@/components/slot-tags';
import { scanTargetPath } from '@/lib/scan-codes';
import { lookUpScanCode } from '@/lib/scan-client';
import { useNfcBlocker } from '@/lib/use-nfc-blocker';

function ScanPageContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const [allSpools, setAllSpools] = useState<Spool[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [matchedFilament, setMatchedFilament] = useState<{ id: number; name?: string } | null>(null);
  const [manualBarcode, setManualBarcode] = useState('');
  const [spoolsLoading, setSpoolsLoading] = useState(true);
  const [directAccessPort, setDirectAccessPort] = useState<number | undefined>(undefined);
  const [qrBaseUrl, setQrBaseUrl] = useState<string | undefined>(undefined);
  const canReadNfc = useNfcBlocker() === null;

  const handleScan = useCallback(async (scannedData: string) => {
    setLoading(true);
    setError(null);
    setMatchedFilament(null);

    try {
      // A spool or slot link opens straight away; a filament link/tag shows its
      // active spools to pick from; anything else is looked up on the server.
      const target = await lookUpScanCode(scannedData);
      if (target) {
        if (target.kind === 'filament') {
          setMatchedFilament({ id: target.id, name: target.name });
        } else {
          router.push(scanTargetPath(target));
        }
      } else {
        setError(`No spool found for: ${scannedData}`);
        toast.error('No matching spool found');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to look up spool');
      toast.error('Failed to look up spool');
    } finally {
      setLoading(false);
    }
  }, [router]);

  // Check for barcode in URL params
  useEffect(() => {
    const barcode = searchParams.get('barcode');
    if (barcode) {
      handleScan(barcode);
    }
  }, [searchParams, handleScan]);

  // Fetch direct access port for addon mode QR/NFC URLs
  useEffect(() => {
    fetch('/api/settings')
      .then((res) => res.json())
      .then((data) => {
        if (data.directAccessPort) {
          setDirectAccessPort(data.directAccessPort);
        }
        if (data.qrBaseUrl) {
          setQrBaseUrl(data.qrBaseUrl);
        }
      })
      .catch(() => {});
  }, []);

  // Fetch all spools for QR code generator
  useEffect(() => {
    const fetchAllSpools = async () => {
      try {
        const res = await fetch('/api/spools');
        if (res.ok) {
          const data = await res.json();
          setAllSpools(data.spools || []);
        }
      } catch (err) {
        console.error('Failed to fetch spools:', err);
      } finally {
        setSpoolsLoading(false);
      }
    };
    fetchAllSpools();
  }, []);

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (manualBarcode.trim()) {
      handleScan(manualBarcode.trim());
    }
  };

  return (
    <div className="space-y-6">
      {/* QR Scanner */}
      <Card>
        <CardHeader>
          <CardTitle>Scan QR Code</CardTitle>
          <CardDescription>
            Point your camera at a Spoolman QR code or Spoolman barcode
          </CardDescription>
        </CardHeader>
        <CardContent>
          <QRScanner
            onScan={handleScan}
            onError={(err) => toast.error(err)}
          />
        </CardContent>
      </Card>

      {/* NFC Tag Reader: only where this page can use Web NFC */}
      {canReadNfc && (
        <Card>
          <CardHeader>
            <CardTitle>Read NFC Tag</CardTitle>
            <CardDescription>
              Tap a spool&apos;s or slot&apos;s tag: one SpoolmanSync wrote, or one linked to a spool in Spoolman
            </CardDescription>
          </CardHeader>
          <CardContent>
            <NFCReader spools={allSpools} spoolsLoading={spoolsLoading} />
          </CardContent>
        </Card>
      )}

      {/* Spoolman 0.27+ Hardware Tag Reader Relay (ESPHome / PN532) */}
      <SpoolmanTagRelayCard spools={allSpools} spoolsLoading={spoolsLoading} />

      {/* Filament match picker (when a scanned link or tag points to a filament) */}
      {matchedFilament && (() => {
        const matchingSpools = allSpools.filter(s => s.filament.id === matchedFilament.id);
        return (
          <Card>
            <CardContent className="pt-6 space-y-3">
              <Alert>
                <Tag className="h-4 w-4" />
                <AlertTitle>
                  Matched filament {matchedFilament.name ? `"${matchedFilament.name}"` : `#${matchedFilament.id}`}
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
                  <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary" />
                </div>
              ) : matchingSpools.length > 0 && (
                <SpoolPickList
                  spools={matchingSpools}
                  onPick={spool => router.push(`/scan/spool/${spool.id}`)}
                />
              )}
              <Button variant="outline" onClick={() => setMatchedFilament(null)} className="w-full">
                Dismiss
              </Button>
            </CardContent>
          </Card>
        );
      })()}

      {/* Manual Entry */}
      <Card>
        <CardHeader>
          <CardTitle>Manual Entry</CardTitle>
          <CardDescription>
            Enter a Spoolman barcode or spool ID manually
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleManualSubmit} className="flex gap-2">
            <Input
              placeholder="Enter spool ID, Spoolman barcode, tag UID, or web+spoolman:s-123"
              value={manualBarcode}
              onChange={(e) => setManualBarcode(e.target.value)}
            />
            <Button type="submit" disabled={loading || !manualBarcode.trim()}>
              {loading ? 'Looking up...' : 'Look up'}
            </Button>
          </form>
        </CardContent>
      </Card>

      {/* QR Code Generator */}
      <Card>
        <CardHeader>
          <CardTitle>Print QR Labels</CardTitle>
          <CardDescription>
            Print QR code labels for any paper or label size. Select multiple spools and customize the layout.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {spoolsLoading ? (
            <div className="flex items-center justify-center py-8">
              <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary" />
            </div>
          ) : allSpools.length > 0 ? (
            <QRCodeGenerator spools={allSpools} directAccessPort={directAccessPort} qrBaseUrl={qrBaseUrl} />
          ) : (
            <p className="text-sm text-muted-foreground text-center py-4">
              No spools found. Add spools to Spoolman to generate QR labels.
            </p>
          )}
        </CardContent>
      </Card>

      {/* NFC Tag Writer */}
      <Card>
        <CardHeader>
          <CardTitle>Write NFC Tag</CardTitle>
          <CardDescription>
            Write a spool link to an NFC sticker tag. Tap the tag with your phone to quickly assign to an AMS tray.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {spoolsLoading ? (
            <div className="flex items-center justify-center py-8">
              <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary" />
            </div>
          ) : allSpools.length > 0 ? (
            <NFCWriter spools={allSpools} directAccessPort={directAccessPort} qrBaseUrl={qrBaseUrl} />
          ) : (
            <p className="text-sm text-muted-foreground text-center py-4">
              No spools found. Add spools to Spoolman to write NFC tags.
            </p>
          )}
        </CardContent>
      </Card>

      {/* Slot Tags */}
      <Card>
        <CardHeader>
          <CardTitle>Slot Tags</CardTitle>
          <CardDescription>
            Put a tag or QR code on each tray or storage slot. Scan a spool and then its slot, in either order, to assign it there.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <SlotTags directAccessPort={directAccessPort} qrBaseUrl={qrBaseUrl} />
        </CardContent>
      </Card>

      {/* Error Display */}
      {error && (
        <Card className="border-destructive">
          <CardContent className="pt-6">
            <p className="text-destructive">{error}</p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

export default function ScanPage() {
  return (
    <div className="min-h-screen bg-background">
      <Nav />
      <main className="w-full max-w-2xl mx-auto py-6 px-3 sm:px-4 md:px-6">
        <h1 className="text-xl sm:text-2xl font-bold mb-6">Scan Spool</h1>
        <Suspense fallback={
          <div className="flex items-center justify-center h-64">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          </div>
        }>
          <ScanPageContent />
        </Suspense>
      </main>
    </div>
  );
}
