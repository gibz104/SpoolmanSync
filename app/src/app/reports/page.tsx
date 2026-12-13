'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { Nav } from '@/components/nav';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { PeriodSelector } from '@/components/reports/period-selector';
import { SummaryCards } from '@/components/reports/summary-cards';
import { UsageBySpool } from '@/components/reports/usage-by-spool';
import { UsageOverTime } from '@/components/reports/usage-over-time';
import type { SpoolData } from '@/components/reports/usage-by-spool';
import { RecentPrints, type RecentPrint, type TrackerStatus } from '@/components/reports/recent-prints';

const REPORT_REFRESH_LOG_TYPES = new Set([
  'spool_usage',
  'print_started',
  'print_ended',
  'usage_attention',
]);

interface TimeBucket {
  date: string;
  totalWeight: number;
  bySpoolId: Record<number, number>;
}

interface ReportData {
  summary: {
    totalWeight: number;
    totalPrints: number;
    uniqueSpools: number;
  };
  bySpool: SpoolData[];
  overTime: TimeBucket[];
}

export default function ReportsPage() {
  const [selectedDays, setSelectedDays] = useState<number | null>(30);
  const [data, setData] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [usage, setUsage] = useState<{ tracker: TrackerStatus | null; prints: RecentPrint[] } | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const fetchSeqRef = useRef(0);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const fetchReportRef = useRef<() => Promise<void>>(async () => {});

  const bucket = selectedDays !== null && selectedDays > 90 ? 'week' : 'day';

  const fetchReport = useCallback(async () => {
    fetchAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;
    const seq = ++fetchSeqRef.current;

    try {
      const params = new URLSearchParams();
      if (selectedDays !== null) {
        const from = new Date();
        from.setDate(from.getDate() - selectedDays);
        params.set('from', from.toISOString());
      }
      params.set('bucket', bucket);
      params.set('tz', String(new Date().getTimezoneOffset()));

      const [res, usageRes] = await Promise.all([
        fetch(`/api/reports/usage?${params}`, { signal: controller.signal }),
        fetch('/api/usage', { signal: controller.signal }).catch(() => null),
      ]);
      if (controller.signal.aborted || seq !== fetchSeqRef.current) return;

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Failed to fetch report (HTTP ${res.status})`);
      }

      const json: ReportData = await res.json();
      if (controller.signal.aborted || seq !== fetchSeqRef.current) return;

      setData(json);
      setError(null);

      if (usageRes && usageRes.ok) {
        const usageJson = await usageRes.json();
        if (!controller.signal.aborted && seq === fetchSeqRef.current) {
          setUsage(usageJson);
        }
      }
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      if (seq !== fetchSeqRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to load report');
    } finally {
      if (fetchAbortRef.current === controller) {
        fetchAbortRef.current = null;
      }
      if (!controller.signal.aborted && seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [selectedDays, bucket]);

  const handlePeriodChange = (days: number | null) => {
    if (days === selectedDays) return;
    setSelectedDays(days);
    setLoading(true);
  };

  const handleRetry = () => {
    setLoading(true);
    void fetchReport();
  };

  useEffect(() => {
    fetchReportRef.current = fetchReport;
  }, [fetchReport]);

  // Fetch on mount and when period changes
  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchReport();
    }, 0);
    return () => {
      clearTimeout(timer);
      fetchSeqRef.current += 1;
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
    };
  }, [fetchReport]);

  // Real-time: SSE with polling fallback (keeps a single connection across period switches)
  useEffect(() => {
    let eventSource: EventSource | null = null;
    let sseConnected = false;
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    let sseCheckTimeout: ReturnType<typeof setTimeout> | null = null;

    const startPolling = () => {
      if (pollInterval !== null) return;
      pollInterval = setInterval(() => {
        if (!document.hidden) {
          void fetchReportRef.current();
        }
      }, 5000);
    };

    eventSource = new EventSource('/api/events');
    eventSourceRef.current = eventSource;

    eventSource.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data);
        if (parsed.type === 'connected') {
          sseConnected = true;
          if (sseCheckTimeout !== null) {
            clearTimeout(sseCheckTimeout);
            sseCheckTimeout = null;
          }
          return;
        }
        if (parsed.type === 'heartbeat') return;

        // Refresh reports and recent prints when print lifecycle or usage events arrive
        if (parsed.eventType === 'activity_log' && REPORT_REFRESH_LOG_TYPES.has(parsed.type)) {
          void fetchReportRef.current();
        }
      } catch {
        // Ignore parse errors
      }
    };

    eventSource.onerror = () => {
      eventSource?.close();
      eventSource = null;
      eventSourceRef.current = null;
      // Always fall back to polling — whether SSE never connected or it
      // connected then dropped. startPolling() is idempotent (it returns
      // early if already polling).
      if (sseCheckTimeout !== null) {
        clearTimeout(sseCheckTimeout);
        sseCheckTimeout = null;
      }
      startPolling();
    };

    sseCheckTimeout = setTimeout(() => {
      sseCheckTimeout = null;
      if (!sseConnected) {
        eventSource?.close();
        eventSource = null;
        eventSourceRef.current = null;
        startPolling();
      }
    }, 4000);

    return () => {
      eventSource?.close();
      if (sseCheckTimeout !== null) clearTimeout(sseCheckTimeout);
      if (pollInterval !== null) clearInterval(pollInterval);
    };
  }, []);

  return (
    <div className="min-h-screen bg-background">
      <Nav />
      <main className="w-full max-w-7xl mx-auto py-6 px-3 sm:px-4 md:px-6">
        <div className="mb-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <h1 className="text-xl sm:text-2xl font-bold">Filament Usage Reports</h1>
          <PeriodSelector selectedDays={selectedDays} onChange={handlePeriodChange} />
        </div>

        {error && data && (
          <Alert variant="destructive" className="mb-6">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{error}. Showing last loaded report.</span>
              <Button variant="outline" size="sm" onClick={handleRetry} disabled={loading}>
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        )}

        {loading && !data ? (
          <div className="flex items-center justify-center h-64">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          </div>
        ) : error && !data ? (
          <div className="text-center py-12 space-y-4">
            <p className="text-destructive">{error}</p>
            <Button variant="outline" onClick={handleRetry}>
              Retry
            </Button>
          </div>
        ) : data && data.summary.totalPrints === 0 ? (
          <div className="text-center py-12">
            <p className="text-muted-foreground text-lg mb-2">No filament usage data yet</p>
            <p className="text-muted-foreground text-sm">
              Usage is recorded automatically when print jobs complete. Assign spools to trays
              and start printing to see reports here.
            </p>
          </div>
        ) : data ? (
          <div className="space-y-6">
            <SummaryCards
              totalWeight={data.summary.totalWeight}
              totalPrints={data.summary.totalPrints}
              uniqueSpools={data.summary.uniqueSpools}
            />
            <div className="grid gap-6 grid-cols-1 lg:grid-cols-2">
              <UsageBySpool data={data.bySpool} />
              <UsageOverTime data={data.overTime} spools={data.bySpool} bucket={bucket} />
            </div>
          </div>
        ) : null}
        {usage && <div className="mt-6"><RecentPrints prints={usage.prints} tracker={usage.tracker} /></div>}
      </main>
    </div>
  );
}
