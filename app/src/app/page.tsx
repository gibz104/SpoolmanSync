'use client';

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { Nav } from '@/components/nav';
import { PrinterCard } from '@/components/dashboard/printer-card';
import { AmsDryingDialog, type DryingDialogTarget } from '@/components/dashboard/ams-drying-dialog';
import type { SyncToPrinterOptions } from '@/components/dashboard/tray-slot';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { toast } from 'sonner';
import { Droplets, Flame, RefreshCw } from 'lucide-react';
import type { HAAMSEnvironment, HAPrinter } from '@/lib/api/homeassistant';
import type { Spool } from '@/lib/api/spoolman';
import type { ActiveAlert } from '@/lib/alerts';
import type { RunoutWarning } from '@/lib/runout-guard';
import type { ActiveHumidityAlert, UnitMoistureSummary } from '@/lib/moisture-format';
import { actionableDryingBlockers } from '@/lib/ams-drying';
import { movePrinter, sortPrinters } from '@/lib/printer-order';
import Link from 'next/link';

interface PrinterWithSpools extends HAPrinter {
  ams_units: Array<{
    entity_id: string;
    name: string;
    ams_number: number;
    device_id?: string;
    model?: string;
    can_dry?: boolean;
    max_drying_temp?: number;
    environment?: HAAMSEnvironment;
    moisture?: UnitMoistureSummary;
    is_dryer?: boolean;
    trays: Array<{
      entity_id: string;
      tray_number: number;
      name?: string; // Filament name from printer, "Empty" if no filament loaded
      material?: string;
      color?: string;
      assigned_spool?: Spool;
      [key: string]: unknown;
    }>;
  }>;
  external_spools: Array<{
    entity_id: string;
    tray_number: number;
    is_external?: boolean;
    name?: string;
    assigned_spool?: Spool;
    [key: string]: unknown;
  }>;
}

interface Settings {
  homeassistant: { url: string; connected: boolean; error?: string } | null;
  spoolman: { url: string; connected: boolean } | null;
  showSpoolLocation?: boolean;
  neverAutoLearnSerial?: boolean;
}

function resolveDryingTarget(
  target: DryingDialogTarget | null,
  printers: PrinterWithSpools[],
): DryingDialogTarget | null {
  if (!target) return null;
  for (const p of printers) {
    for (const u of p.ams_units) {
      if (u.device_id === target.deviceId) {
        return {
          deviceId: u.device_id,
          printerName: p.name,
          amsName: u.name,
          model: u.model,
          maxHardwareTemp: u.max_drying_temp ?? 65,
          dryingLabel: u.moisture?.dryingLabel,
          dryingBlockedReasons: u.environment?.drying_blocked_reasons,
          loadedSpools: u.trays.flatMap((t) => {
            if (t.assigned_spool) {
              return [{
                name: t.assigned_spool.filament.name || t.assigned_spool.filament.material || `Spool #${t.assigned_spool.id}`,
                material: t.assigned_spool.filament.material || 'Unknown',
              }];
            }
            const trayName = t.name?.trim() || '';
            if (trayName && trayName.toLowerCase() !== 'empty') {
              return [{
                name: trayName,
                material: t.material || 'Unknown',
              }];
            }
            return [];
          }),
        };
      }
    }
  }
  return target;
}

export default function Dashboard() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [printers, setPrinters] = useState<PrinterWithSpools[]>([]);
  const [spools, setSpools] = useState<Spool[]>([]);
  const [lowFilamentAlerts, setLowFilamentAlerts] = useState<ActiveAlert[]>([]);
  const [runoutWarnings, setRunoutWarnings] = useState<RunoutWarning[]>([]);
  const [humidityAlerts, setHumidityAlerts] = useState<ActiveHumidityAlert[]>([]);
  const [automationsStale, setAutomationsStale] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [savingOrder, setSavingOrder] = useState(false);
  const [dryingTarget, setDryingTarget] = useState<DryingDialogTarget | null>(null);
  const resolvedDryingTarget = useMemo(
    () => resolveDryingTarget(dryingTarget, printers),
    [dryingTarget, printers],
  );

  const hasLoadedRef = useRef(false);
  const mountedRef = useRef(true);
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const pendingRefreshRef = useRef<{
    promise: Promise<boolean>;
    resolve: (ok: boolean) => void;
  } | null>(null);
  const followUpTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const savingOrderRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    const timers = followUpTimersRef.current;
    return () => {
      mountedRef.current = false;
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    };
  }, []);

  // Track trays that have filament loaded but no spool assigned
  // Returns list with tray label and AMS-reported filament info
  const unassignedTrays = useMemo(() => {
    const trays: { key: string; label: string; name?: string; material?: string; color?: string }[] = [];
    for (const printer of printers) {
      for (const ams of printer.ams_units) {
        for (const tray of ams.trays) {
          // Check if tray has filament (name is not empty/Empty)
          const trayName = tray.name?.toLowerCase().trim() || '';
          const hasFilament = trayName && trayName !== 'empty';

          // Only count if filament is loaded but no spool assigned
          if (hasFilament && !tray.assigned_spool) {
            // Format: "PrinterName > AMS 1 > Tray 3" for clarity across multiple printers/AMS units
            const printerPrefix = printers.length > 1 ? `${printer.name} > ` : '';
            const amsPrefix = printer.ams_units.length > 1 ? `${ams.name} > ` : '';
            trays.push({
              // Stable unique key: the tray entity_id, falling back to a
              // printer+ams+tray composite if it's somehow missing.
              key: tray.entity_id || `${printer.entity_id}:${ams.entity_id}:${tray.tray_number}`,
              label: `${printerPrefix}${amsPrefix}Tray ${tray.tray_number}`,
              name: tray.name,
              material: tray.material,
              color: tray.color,
            });
          }
        }
      }
      // Don't count external spool as "unassigned" by default since many don't use it
    }
    return trays;
  }, [printers]);

  /** Single pass loading everything the dashboard shows; false if any of it could not be loaded. */
  const runFetchOnce = useCallback(async (): Promise<boolean> => {
    try {
      // Fetch settings first
      const settingsRes = await fetch('/api/settings');
      if (!settingsRes.ok) {
        const errData = await settingsRes.json().catch(() => ({}));
        const msg = errData.error || `Could not load settings (HTTP ${settingsRes.status})`;
        if (!mountedRef.current) return false;
        if (!hasLoadedRef.current) {
          setError(msg);
        } else {
          setRefreshError(msg);
        }
        return false;
      }

      const settingsData = await settingsRes.json();
      if (!mountedRef.current) return false;
      setSettings(settingsData);

      // Only fetch printers and spools if both services are configured
      if (settingsData.homeassistant?.connected && settingsData.spoolman) {
        const [printersRes, spoolsRes, alertsRes] = await Promise.all([
          fetch('/api/printers'),
          fetch('/api/spools'),
          fetch('/api/alerts'),
        ]);
        if (!mountedRef.current) return false;

        const errors: string[] = [];

        if (printersRes.ok) {
          const printersData = await printersRes.json();
          if (!mountedRef.current) return false;
          setPrinters(printersData.printers || []);
          setAutomationsStale(printersData.automationsStale || false);
        } else {
          const errData = await printersRes.json().catch(() => ({}));
          errors.push(errData.error || `Could not load printers (HTTP ${printersRes.status})`);
        }

        if (spoolsRes.ok) {
          const spoolsData = await spoolsRes.json();
          if (!mountedRef.current) return false;
          setSpools(spoolsData.spools || []);
        } else {
          const errData = await spoolsRes.json().catch(() => ({}));
          errors.push(errData.error || `Could not load spools (HTTP ${spoolsRes.status})`);
        }

        if (alertsRes.ok) {
          const alertsData = await alertsRes.json();
          if (!mountedRef.current) return false;
          setLowFilamentAlerts(alertsData.alerts || []);
          setRunoutWarnings(alertsData.runoutWarnings || []);
          setHumidityAlerts(alertsData.humidityAlerts || []);
        }

        if (errors.length > 0) {
          const msg = errors.join('; ');
          if (!hasLoadedRef.current) {
            setError(msg);
          } else {
            setRefreshError(msg);
          }
        } else {
          hasLoadedRef.current = true;
          setError(null);
          setRefreshError(null);
        }

        return printersRes.ok && spoolsRes.ok && alertsRes.ok;
      }

      setError(null);
      setRefreshError(null);
      return true;
    } catch (err) {
      if (!mountedRef.current) return false;
      const msg = err instanceof Error ? err.message : 'Failed to load data';
      if (!hasLoadedRef.current) {
        setError(msg);
      } else {
        setRefreshError(msg);
      }
      return false;
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  /**
   * Coalesced dashboard reload. If a fetch is already in flight, callers share
   * a single follow-up pass so post-mutation refreshes, SSE events, and manual
   * Refresh clicks never get dropped behind a stale poll.
   */
  const fetchData = useCallback((): Promise<boolean> => {
    if (inFlightRef.current) {
      if (!pendingRefreshRef.current) {
        let resolvePending!: (ok: boolean) => void;
        const promise = new Promise<boolean>((resolve) => {
          resolvePending = resolve;
        });
        pendingRefreshRef.current = { promise, resolve: resolvePending };
      }
      return pendingRefreshRef.current.promise;
    }

    const execute = (): Promise<boolean> => {
      const p = runFetchOnce().then((ok) => {
        inFlightRef.current = null;
        const pending = pendingRefreshRef.current;
        if (pending) {
          pendingRefreshRef.current = null;
          if (!mountedRef.current) {
            pending.resolve(ok);
            return ok;
          }
          const next = execute();
          void next.then(pending.resolve);
        }
        return ok;
      });
      inFlightRef.current = p;
      return p;
    };

    return execute();
  }, [runFetchOnce]);

  const scheduleFollowUpRefresh = useCallback((delayMs = 2500) => {
    const timer = setTimeout(() => {
      followUpTimersRef.current.delete(timer);
      if (mountedRef.current) {
        void fetchData();
      }
    }, delayMs);
    followUpTimersRef.current.add(timer);
  }, [fetchData]);

  // The reload is often too quick to see, so the button spins and then says how it went.
  const refresh = async () => {
    setRefreshing(true);
    const ok = await fetchData();
    if (!mountedRef.current) return;
    setRefreshing(false);
    if (ok) toast.success('Dashboard refreshed');
    else toast.error('Could not refresh everything. Check the connections in Settings.');
  };

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  const haConnected = Boolean(settings?.homeassistant?.connected);
  const spoolmanConnected = Boolean(settings?.spoolman);

  // Real-time updates: try SSE first, fall back to visibility-aware polling if
  // SSE doesn't work or drops (HA's ingress proxy doesn't support SSE streaming).
  useEffect(() => {
    if (!haConnected || !spoolmanConnected) {
      return;
    }

    const POLL_INTERVAL_MS = 4500;
    let cancelled = false;
    let eventSource: EventSource | null = null;
    let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
    let sseCheckTimeout: ReturnType<typeof setTimeout> | null = null;
    let pollTimeout: ReturnType<typeof setTimeout> | null = null;
    let polling = false;
    let sseConnected = false;
    let everConnected = false;

    const clearPollTimer = () => {
      if (pollTimeout !== null) {
        clearTimeout(pollTimeout);
        pollTimeout = null;
      }
    };

    const scheduleNextPoll = () => {
      if (cancelled || !polling || document.hidden) return;
      clearPollTimer();
      pollTimeout = setTimeout(async () => {
        pollTimeout = null;
        if (cancelled || !polling || document.hidden) return;
        await fetchData();
        scheduleNextPoll();
      }, POLL_INTERVAL_MS);
    };

    const startPolling = () => {
      if (cancelled || polling) return;
      polling = true;
      scheduleNextPoll();
    };

    const stopPolling = () => {
      polling = false;
      clearPollTimer();
    };

    const handleVisibilityChange = () => {
      if (cancelled) return;
      if (document.hidden) {
        clearPollTimer();
      } else {
        void fetchData().then(() => {
          if (!cancelled && polling && !document.hidden) {
            scheduleNextPoll();
          }
        });
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const handleSSEMessage = (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);

        if (data.type === 'connected') {
          const wasDisconnected = everConnected && !sseConnected;
          sseConnected = true;
          everConnected = true;
          // SSE works — cancel the fallback check and stop any fallback polling
          if (sseCheckTimeout !== null) {
            clearTimeout(sseCheckTimeout);
            sseCheckTimeout = null;
          }
          stopPolling();
          if (wasDisconnected) {
            void fetchData();
          }
          return;
        }

        if (data.type === 'heartbeat') return;

        if (data.type === 'usage') {
          if (typeof data.deducted === 'number') {
            toast.info(`Filament used: ${data.deducted}g from ${data.spoolName || 'spool'}`);
          }
          void fetchData();
        } else if (data.type === 'assign') {
          toast.success(`Auto-assigned ${data.spoolName || 'spool'} to tray`);
          void fetchData();
        } else if (data.type === 'unassign') {
          toast.info(`Unassigned ${data.spoolName || 'spool'} from tray`);
          void fetchData();
        } else if (
          data.type === 'tray_change' ||
          data.type === 'measured' ||
          data.type === 'created' ||
          data.type === 'refresh'
        ) {
          void fetchData();
        } else if (data.type === 'alert_update') {
          setLowFilamentAlerts(data.alerts || []);
        } else if (data.type === 'runout_warning_update') {
          setRunoutWarnings(data.warnings || []);
        } else if (data.type === 'humidity_alert_update') {
          setHumidityAlerts(data.alerts || []);
        }
      } catch (err) {
        console.error('Error parsing SSE message:', err);
      }
    };

    const connect = () => {
      if (cancelled) return;
      if (reconnectTimeout !== null) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
      }
      eventSource = new EventSource('/api/events');
      eventSource.onmessage = handleSSEMessage;

      eventSource.onerror = () => {
        eventSource?.close();
        eventSource = null;
        sseConnected = false;
        if (!everConnected) {
          // SSE never connected — go straight to polling
          if (sseCheckTimeout !== null) {
            clearTimeout(sseCheckTimeout);
            sseCheckTimeout = null;
          }
          startPolling();
        } else {
          // Was working — fall back to polling while retrying SSE
          startPolling();
          if (!cancelled && reconnectTimeout === null) {
            reconnectTimeout = setTimeout(() => {
              reconnectTimeout = null;
              connect();
            }, 5000);
          }
        }
      };
    };

    connect();

    // If SSE doesn't deliver a "connected" message within 4 seconds, fall back to polling
    sseCheckTimeout = setTimeout(() => {
      sseCheckTimeout = null;
      if (!sseConnected) {
        eventSource?.close();
        eventSource = null;
        startPolling();
      }
    }, 4000);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      eventSource?.close();
      if (reconnectTimeout !== null) clearTimeout(reconnectTimeout);
      if (sseCheckTimeout !== null) clearTimeout(sseCheckTimeout);
      stopPolling();
    };
  }, [haConnected, spoolmanConnected, fetchData]);

  /** With `saveSerial`, the tray's Bambu serial is also saved to the spool, if the server agrees (#104). */
  const handleSpoolAssign = async (trayId: string, spoolId: number, saveSerial?: boolean) => {
    try {
      const res = await fetch('/api/spools', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trayId, spoolId, ...(saveSerial ? { saveSerial: true } : {}) }),
      });

      if (!res.ok) {
        throw new Error('Failed to assign spool');
      }

      const data = await res.json();
      const driedSuffix = data.markedDried ? ' (updated Last Dried date)' : '';
      if (saveSerial && !data.serialSaved) {
        const reason = data.serialError ? ` (${data.serialError})` : '';
        toast.warning(`Assigned spool${driedSuffix}, but its serial was not saved${reason}.`);
      } else if (data.writeback?.attempted && !data.writeback.ok) {
        toast.warning(`Spool assigned${driedSuffix}, but printer sync failed: ${data.writeback.error}`);
      } else if (data.writeback?.ok) {
        const targetLabel = data.writeback.brand === 'creality' ? 'Creality CFS' : 'Bambu tray';
        toast.success(`Spool assigned and synced to ${targetLabel}${driedSuffix}`);
      } else if (saveSerial && data.serialSaved) {
        toast.success(`Spool assigned, and its serial saved${driedSuffix}`);
      } else {
        toast.success(`Spool assigned successfully${driedSuffix}`);
      }
      fetchData(); // Refresh data
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to assign spool');
    }
  };

  const handleSyncToPrinter = async (
    trayId: string,
    spoolId: number,
    options?: SyncToPrinterOptions
  ): Promise<boolean> => {
    try {
      const res = await fetch('/api/printers/sync-filament', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trayId,
          spoolId,
          ...(options?.profileOverride ? { profileOverride: options.profileOverride } : {}),
          ...(options?.saveProfile ? { saveProfile: true } : {}),
          ...(options?.clearProfile ? { clearProfile: true } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        toast.warning(data.skippedReason || data.error || 'Could not sync filament to printer');
        return false;
      }
      const targetLabel = data.brand === 'creality' ? 'Creality CFS' : 'Bambu tray';
      const materialLabel = data.payload?.tray_type || data.payload?.type || 'filament';
      const savedNote = data.profileSaved
        ? ' and saved profile'
        : data.profileCleared
          ? ' and cleared saved profile'
          : '';
      toast.success(`Synced ${materialLabel} to ${targetLabel}${savedNote}`);
      await fetchData();
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to sync filament to printer');
      return false;
    }
  };

  const handleReadRfid = async (trayId: string): Promise<boolean> => {
    try {
      const res = await fetch('/api/printers/read-rfid', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trayId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.warning(data.error || 'Could not request RFID re-read');
        return false;
      }
      toast.success(`Requested RFID re-read${data.trayLabel ? ` on ${data.trayLabel}` : ''} — tray will update shortly`);
      void fetchData();
      scheduleFollowUpRefresh();
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to request RFID re-read');
      return false;
    }
  };

  const handleStopDrying = async (deviceId: string, printerName: string, amsName: string) => {
    try {
      const res = await fetch('/api/printers/drying', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'stop', deviceId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Failed to stop drying');
        return;
      }
      toast.success(`Stopped drying on ${printerName}, ${amsName}`);
      void fetchData();
      scheduleFollowUpRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to stop drying');
    }
  };

  const handleMarkDried = async (spoolId: number) => {
    try {
      const res = await fetch('/api/spools/dried', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ spoolId }),
      });
      if (!res.ok) throw new Error('Failed to update last dried date');
      toast.success(`Updated Last Dried date for spool #${spoolId}`);
      fetchData();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to mark spool dried');
    }
  };

  const updateSpoolWeight = async (
    spoolId: number,
    update: { weight: number } | { trayId: string; trayUuid: string },
  ): Promise<boolean> => {
    try {
      const endpoint = 'trayId' in update ? 'ams-estimate' : 'measure';
      const res = await fetch(`/api/spools/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ spoolId, ...update }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Failed to update spool weight');
        return false;
      }
      const remaining = typeof data.spool?.remaining_weight === 'number'
        ? Math.round(data.spool.remaining_weight)
        : null;
      toast.success(
        remaining !== null
          ? `Updated spool #${spoolId} to ${remaining}g remaining`
          : `Updated weight for spool #${spoolId}`
      );
      await fetchData();
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update spool weight');
      return false;
    }
  };

  /** Move a printer one place up or down, and remember the order (#105). */
  const handlePrinterMove = async (prefix: string, offset: -1 | 1) => {
    if (savingOrderRef.current) return;
    const order = movePrinter(printers.map(p => p.prefix), prefix, offset);
    savingOrderRef.current = true;
    setSavingOrder(true);
    setPrinters(current => sortPrinters(current, order));
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'printer_order', order }),
      });
      if (!res.ok) throw new Error('Failed to save the printer order');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save the printer order');
      void fetchData();
    } finally {
      savingOrderRef.current = false;
      if (mountedRef.current) {
        setSavingOrder(false);
      }
    }
  };

  const handleSpoolUnassign = async (spoolId: number) => {
    try {
      const res = await fetch('/api/spools', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ spoolId }),
      });

      if (!res.ok) {
        throw new Error('Failed to unassign spool');
      }

      const data = await res.json();
      toast.success(data.markedDried ? 'Spool unassigned. Updated Last Dried date.' : 'Spool unassigned');
      await fetchData(); // Refresh data - await to ensure UI updates
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to unassign spool');
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-background">
        <Nav />
        <main className="w-full max-w-7xl mx-auto py-6 px-3 sm:px-4 md:px-6">
          <div className="flex items-center justify-center h-64">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          </div>
        </main>
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-screen bg-background">
        <Nav />
        <main className="w-full max-w-7xl mx-auto py-6 px-3 sm:px-4 md:px-6">
          <Card className="border-destructive">
            <CardHeader>
              <CardTitle className="text-destructive">Error</CardTitle>
            </CardHeader>
            <CardContent>
              <p>{error}</p>
              <div className="mt-4 flex flex-wrap gap-2">
                <Button
                  onClick={() => {
                    setError(null);
                    setRefreshError(null);
                    setLoading(true);
                    void fetchData();
                  }}
                >
                  Retry
                </Button>
                <Link href="/settings">
                  <Button variant="outline">Settings</Button>
                </Link>
              </div>
            </CardContent>
          </Card>
        </main>
      </div>
    );
  }

  // Show setup prompt if services aren't configured
  if (!haConnected || !spoolmanConnected) {
    return (
      <div className="min-h-screen bg-background">
        <Nav />
        <main className="w-full max-w-7xl mx-auto py-6 px-3 sm:px-4 md:px-6">
          <Card>
            <CardHeader>
              <CardTitle>Welcome to SpoolmanSync</CardTitle>
              <CardDescription>
                Connect your Home Assistant and Spoolman to get started.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex items-center gap-4">
                <div className={`h-3 w-3 rounded-full ${
                  haConnected ? 'bg-green-500'
                    : settings?.homeassistant?.error ? 'bg-orange-500'
                    : 'bg-gray-300'
                }`} />
                <span>
                  Home Assistant: {haConnected ? 'Connected' : settings?.homeassistant ? 'Disconnected' : 'Not configured'}
                </span>
              </div>
              <div className="flex items-center gap-4">
                <div className={`h-3 w-3 rounded-full ${spoolmanConnected ? 'bg-green-500' : 'bg-gray-300'}`} />
                <span>Spoolman: {spoolmanConnected ? 'Connected' : 'Not configured'}</span>
              </div>
              <Link href="/settings">
                <Button>Configure Settings</Button>
              </Link>
            </CardContent>
          </Card>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <Nav />
      <main className="w-full max-w-7xl mx-auto py-6 px-3 sm:px-4 md:px-6">
        <div className="mb-4 sm:mb-6 flex items-center justify-between gap-2">
          <h1 className="text-xl sm:text-2xl font-bold">Dashboard</h1>
          <Button variant="outline" size="sm" onClick={refresh} disabled={refreshing}>
            <RefreshCw className={refreshing ? 'animate-spin' : undefined} />
            Refresh
          </Button>
        </div>

        {refreshError && (
          <Alert variant="destructive" className="mb-4">
            <AlertTitle>Unable to refresh dashboard</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{refreshError}. Showing last loaded data.</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={refresh}
                disabled={refreshing}
                className="bg-background text-foreground"
              >
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        )}

        {printers.length === 0 ? (
          <Card>
            <CardHeader>
              <CardTitle>No Printers Found</CardTitle>
              <CardDescription>
                Make sure your Bambu Lab printer is connected to Home Assistant via the ha-bambulab integration and added in SpoolmanSync Settings.
              </CardDescription>
            </CardHeader>
          </Card>
        ) : (
          <div className="space-y-6">
            {/* Warn when HA entity IDs changed since automations were configured */}
            {automationsStale && (
              <Alert variant="destructive">
                <svg
                  className="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4.5c-.77-.833-2.694-.833-3.464 0L3.34 16.5c-.77.833.192 2.5 1.732 2.5z"
                  />
                </svg>
                <AlertTitle>Automations Out of Date</AlertTitle>
                <AlertDescription>
                  Entity IDs in Home Assistant have changed since automations were last configured.
                  Tray change detection may not work until you reconfigure.{' '}
                  <Link href="/automations" className="underline hover:no-underline font-medium">
                    Reconfigure Automations
                  </Link>
                </AlertDescription>
              </Alert>
            )}

            {/* Show instruction banner when there are unassigned trays */}
            {unassignedTrays.length > 0 && (
              <Alert>
                <svg
                  className="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                  />
                </svg>
                <AlertTitle>Assign Spools to Trays</AlertTitle>
                <AlertDescription>
                  <div className="space-y-1">
                    {unassignedTrays.map((tray) => {
                      const details = [tray.material, tray.name].filter(Boolean).join(' - ');
                      return (
                        <div key={tray.key}>
                          <strong>{tray.label}</strong> has filament but no assigned spool.
                          {details && (
                            <span>
                              {' '}AMS reports: {details}
                              {tray.color && (
                                <span
                                  className="inline-block w-3 h-3 rounded-full ml-1 align-middle border border-border"
                                  style={{ backgroundColor: tray.color.startsWith('#') ? tray.color.substring(0, 7) : `#${tray.color.substring(0, 6)}` }}
                                />
                              )}
                            </span>
                          )}
                        </div>
                      );
                    })}
                    <div className="mt-1">
                      Click on the tray card below to select which Spoolman spool is loaded.
                      This ensures accurate filament tracking when prints complete.
                    </div>
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {/* Pre-print filament runout warning banner */}
            {runoutWarnings.length > 0 && (
              <Alert variant="destructive">
                <svg
                  className="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4.5c-.77-.833-2.694-.833-3.464 0L3.34 16.5c-.77.833.192 2.5 1.732 2.5z"
                  />
                </svg>
                <AlertTitle>Low Filament for Print</AlertTitle>
                <AlertDescription>
                  <div className="space-y-1">
                    {runoutWarnings.map((w) => (
                      <div key={`${w.printerPrefix}:${w.trayKey}`}>
                        <strong>{w.printerName}, {w.trayLabel}</strong> ({w.spoolName} #{w.spoolId}):{' '}
                        {w.reason === 'insufficient_for_print'
                          ? `${w.remainingGrams}g left${w.backupGrams > 0 ? ` (+${w.backupGrams}g backup)` : ''}, needs ${w.neededGrams}g.${w.backupGrams === 0 ? ' No matching backup spool.' : ''}`
                          : `${w.remainingGrams}g left${w.backupGrams > 0 ? ` (+${w.backupGrams}g backup)` : ''} (minimum ${w.neededGrams}g).${w.backupGrams === 0 ? ' No matching backup spool.' : ''}`}
                      </div>
                    ))}
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {/* High humidity alert banner */}
            {humidityAlerts.length > 0 && (
              <Alert className="border-amber-500/50 bg-amber-50/50 text-amber-900 dark:bg-amber-950/20 dark:text-amber-200 [&>svg]:text-amber-600 dark:[&>svg]:text-amber-400">
                <Droplets className="h-4 w-4" />
                <AlertTitle>High Humidity</AlertTitle>
                <AlertDescription>
                  <div className="space-y-1.5">
                    {humidityAlerts.map((a) => {
                      let dryableTarget: DryingDialogTarget | null = null;
                      for (const p of printers) {
                        for (const u of p.ams_units) {
                          if (`${p.prefix}:${u.entity_id}` === a.unitKey && u.can_dry && u.device_id && !u.moisture?.dryingLabel) {
                            dryableTarget = {
                              deviceId: u.device_id,
                              printerName: p.name,
                              amsName: u.name,
                              model: u.model,
                              maxHardwareTemp: u.max_drying_temp ?? 65,
                              dryingBlockedReasons: u.environment?.drying_blocked_reasons,
                              loadedSpools: u.trays.flatMap((t) => {
                                if (t.assigned_spool) {
                                  return [{
                                    name: t.assigned_spool.filament.name || t.assigned_spool.filament.material || `Spool #${t.assigned_spool.id}`,
                                    material: t.assigned_spool.filament.material || 'Unknown',
                                  }];
                                }
                                const trayName = t.name?.trim() || '';
                                if (trayName && trayName.toLowerCase() !== 'empty') {
                                  return [{
                                    name: trayName,
                                    material: t.material || 'Unknown',
                                  }];
                                }
                                return [];
                              }),
                            };
                          }
                        }
                      }
                      const dryBlockers = dryableTarget
                        ? actionableDryingBlockers(dryableTarget.dryingBlockedReasons)
                        : [];
                      return (
                        <div key={a.unitKey} className="flex flex-wrap items-center justify-between gap-2">
                          <span>
                            <strong>{a.printerName === a.unitName ? a.unitName : `${a.printerName}, ${a.unitName}`}</strong>{' '}
                            is at {a.humidityLabel}. Check desiccant for{' '}
                            {a.affectedSpools.map((s) => `${s.spoolName} (max ${s.maxHumidityPercent}%)`).join(', ')}.
                          </span>
                          {dryableTarget && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-6 px-2 text-xs gap-1 shrink-0 bg-background"
                              onClick={() => setDryingTarget(dryableTarget)}
                              title={
                                dryBlockers.length > 0
                                  ? `Drying currently blocked: ${dryBlockers.join('; ')}`
                                  : `Start filament drying on ${dryableTarget.amsName}`
                              }
                            >
                              <Flame className="h-3 w-3 text-orange-500" />
                              Start drying
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {/* Low filament stock alert banner */}
            {lowFilamentAlerts.length > 0 && (
              <Alert variant="destructive">
                <svg
                  className="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4.5c-.77-.833-2.694-.833-3.464 0L3.34 16.5c-.77.833.192 2.5 1.732 2.5z"
                  />
                </svg>
                <AlertTitle>Low Filament Stock</AlertTitle>
                <AlertDescription>
                  <div className="space-y-1">
                    {lowFilamentAlerts.map((alert) => (
                      <div key={alert.groupKey} className="flex items-center gap-2">
                        {alert.color_hex && (
                          <span
                            className="inline-block w-3 h-3 rounded-full border border-border shrink-0"
                            style={{ backgroundColor: alert.color_hex.startsWith('#') ? alert.color_hex : `#${alert.color_hex}` }}
                          />
                        )}
                        <span>
                          <strong>{alert.groupLabel}</strong>:{' '}
                          {alert.spoolCount === 1
                            ? `${alert.lowestRemaining}g remaining`
                            : `${alert.spoolCount} spools, lowest: ${alert.lowestRemaining}g`
                          }
                          {alert.lowestPercentage > 0 && ` (${alert.lowestPercentage}%)`}
                        </span>
                      </div>
                    ))}
                    <div className="mt-1">
                      <Link href="/settings" className="underline hover:no-underline">
                        Configure alerts in Settings
                      </Link>
                    </div>
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {printers.map((printer, index) => (
              <PrinterCard
                key={printer.entity_id}
                printer={printer as Parameters<typeof PrinterCard>[0]['printer']}
                spools={spools}
                onSpoolAssign={handleSpoolAssign}
                onSpoolUnassign={handleSpoolUnassign}
                onSyncToPrinter={handleSyncToPrinter}
                onReadRfid={handleReadRfid}
                onMarkDried={handleMarkDried}
                onWeighSpool={(spoolId, weight) => updateSpoolWeight(spoolId, { weight })}
                onApplyAmsEstimate={(trayId, trayUuid, spoolId) => updateSpoolWeight(spoolId, { trayId, trayUuid })}
                onStartDrying={setDryingTarget}
                onStopDrying={handleStopDrying}
                runoutWarnings={runoutWarnings.filter((w) => w.printerPrefix === printer.prefix)}
                showSpoolLocation={settings?.showSpoolLocation}
                neverAutoLearnSerial={Boolean(settings?.neverAutoLearnSerial)}
                reorder={printers.length > 1 ? {
                  onMoveUp: !savingOrder && index > 0 ? () => handlePrinterMove(printer.prefix, -1) : undefined,
                  onMoveDown: !savingOrder && index < printers.length - 1 ? () => handlePrinterMove(printer.prefix, 1) : undefined,
                } : undefined}
              />
            ))}
          </div>
        )}
      </main>
      <AmsDryingDialog
        target={resolvedDryingTarget}
        onClose={() => setDryingTarget(null)}
        onStarted={() => {
          void fetchData();
          scheduleFollowUpRefresh();
        }}
      />
    </div>
  );
}
