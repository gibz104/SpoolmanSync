'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import { Button } from '@/components/ui/button';

interface QRScannerProps {
  onScan: (result: string) => void;
  onError?: (error: string) => void;
}

type LoadCamerasResult =
  | { cameraId: string; error?: undefined }
  | { cameraId: null; error: string };

export function QRScanner({ onScan, onError }: QRScannerProps) {
  const [isScanning, setIsScanning] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [cameras, setCameras] = useState<{ id: string; label: string }[]>([]);
  const [selectedCamera, setSelectedCamera] = useState<string>('');
  const [camerasLoaded, setCamerasLoaded] = useState(false);
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const isMountedRef = useRef(true);
  const startingRef = useRef(false);
  const scannedRef = useRef(false);

  const stopScanning = useCallback(async () => {
    // Always attempt to stop the scanner regardless of the isScanning flag.
    // Html5Qrcode.stop() throws harmlessly when not running, so guarding on
    // isScanning could leak a stream that started after the flag was read.
    const scanner = scannerRef.current;
    scannerRef.current = null;
    if (scanner) {
      try {
        await scanner.stop();
        scanner.clear();
      } catch (err) {
        console.error('Error stopping scanner:', err);
      }
    }
    if (isMountedRef.current) {
      setIsScanning(false);
    }
  }, []);

  // Track mounted state and clean up on unmount. A fast navigate-away during
  // async camera startup could otherwise leak the camera stream.
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      void stopScanning();
    };
  }, [stopScanning]);

  // Load cameras only when user initiates scanning (to avoid camera light on page load)
  const loadCameras = async (): Promise<LoadCamerasResult> => {
    if (camerasLoaded && selectedCamera) {
      return { cameraId: selectedCamera };
    }

    try {
      const devices = await Html5Qrcode.getCameras();
      if (!isMountedRef.current) {
        return { cameraId: null, error: '' };
      }
      if (devices && devices.length) {
        setCameras(devices);
        // Prefer back camera on mobile
        const backCamera = devices.find(
          (d) => d.label.toLowerCase().includes('back') || d.label.toLowerCase().includes('rear')
        );
        const cameraId = backCamera?.id || devices[0].id;
        setSelectedCamera(cameraId);
        setCamerasLoaded(true);
        return { cameraId };
      }
      setCameras([]);
      setCamerasLoaded(true);
      return { cameraId: null, error: 'No cameras found. Please ensure camera permissions are granted.' };
    } catch (err) {
      console.error('Error getting cameras:', err);
      return { cameraId: null, error: 'Unable to access camera. Please check permissions.' };
    }
  };

  const startScanning = async () => {
    if (!containerRef.current || startingRef.current || scannerRef.current) return;
    startingRef.current = true;
    scannedRef.current = false;
    setIsStarting(true);

    let scanner: Html5Qrcode | null = null;
    try {
      // Load cameras on first scan attempt (this is when camera permission is requested)
      const cameraResult = await loadCameras();
      if (!isMountedRef.current) return;
      if (!cameraResult.cameraId) {
        if (cameraResult.error) {
          onError?.(cameraResult.error);
        }
        return;
      }

      scanner = new Html5Qrcode('qr-reader');
      scannerRef.current = scanner;

      await scanner.start(
        cameraResult.cameraId,
        {
          fps: 10,
          qrbox: { width: 250, height: 250 },
        },
        (decodedText) => {
          // Synchronous guard prevents duplicate callbacks while stopScanning() finishes asynchronously.
          if (scannedRef.current || !isMountedRef.current) return;
          scannedRef.current = true;
          onScan(decodedText);
          void stopScanning();
        },
        () => {
          // Scan error (ignore - this fires continuously when no QR is detected)
        }
      );

      // If the component unmounted while start() was awaiting (fast
      // navigate-away), unmount cleanup may have already nulled
      // scannerRef.current while start() was still pending. Stop and clear
      // the local scanner instance directly so the MediaStream isn't leaked.
      if (!isMountedRef.current) {
        if (scannerRef.current === scanner) {
          scannerRef.current = null;
        }
        try {
          await scanner.stop();
        } catch {
          // Ignore stop errors during unmount teardown
        }
        try {
          scanner.clear();
        } catch {
          // Ignore clear errors during unmount teardown
        }
        return;
      }

      setIsScanning(true);
    } catch (err) {
      console.error('Error starting scanner:', err);
      const target = scanner ?? scannerRef.current;
      if (scannerRef.current === target) {
        scannerRef.current = null;
      }
      if (target) {
        try {
          await target.stop();
        } catch {
          // Ignore stop errors after a failed start
        }
        try {
          target.clear();
        } catch {
          // Ignore clear errors after a failed start
        }
      }
      if (isMountedRef.current) {
        onError?.('Failed to start camera. Please check permissions.');
      }
    } finally {
      startingRef.current = false;
      if (isMountedRef.current) {
        setIsStarting(false);
      }
    }
  };

  return (
    <div className="space-y-4">
      {camerasLoaded && cameras.length > 1 && (
        <div className="flex items-center gap-2">
          <label htmlFor="camera-select" className="text-sm font-medium shrink-0">
            Camera:
          </label>
          <select
            id="camera-select"
            value={selectedCamera}
            onChange={(e) => setSelectedCamera(e.target.value)}
            disabled={isScanning || isStarting}
            className="flex h-10 flex-1 min-w-0 rounded-md border border-input bg-background px-3 py-2 text-sm"
          >
            {cameras.map((camera) => (
              <option key={camera.id} value={camera.id}>
                {camera.label || `Camera ${camera.id}`}
              </option>
            ))}
          </select>
        </div>
      )}

      <div
        id="qr-reader"
        ref={containerRef}
        className="w-full max-w-md mx-auto overflow-hidden rounded-lg bg-black"
        style={{ minHeight: isScanning ? '300px' : '0' }}
      />

      <div className="flex justify-center gap-2">
        {!isScanning ? (
          <Button onClick={startScanning} disabled={isStarting}>
            {isStarting ? 'Starting Camera...' : 'Start Scanning'}
          </Button>
        ) : (
          <Button variant="destructive" onClick={stopScanning}>
            Stop Scanning
          </Button>
        )}
      </div>

      {camerasLoaded && cameras.length === 0 && (
        <p className="text-center text-muted-foreground">
          No cameras found. Please ensure camera permissions are granted.
        </p>
      )}
    </div>
  );
}
