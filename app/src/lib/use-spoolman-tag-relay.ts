'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SpoolmanTagReader } from '@/lib/api/spoolman';
import type { RelayTagScan } from '@/lib/spoolman-tag-relay';

const STORAGE_KEY = 'spoolmansync_tag_reader';

/** '' = disabled, 'any' = listen to all Spoolman readers, otherwise a specific reader_id. */
export type TagReaderSelection = '' | 'any' | string;

export type TagRelayStatus = 'idle' | 'connecting' | 'connected' | 'error';

const CONNECT_TIMEOUT_MS = 12_000;
const PROBE_RETRY_BASE_MS = 2_000;
const PROBE_RETRY_MAX_MS = 30_000;

type SupportStatus = 'unknown' | 'supported' | 'unsupported' | 'transient_error';

function readSavedSelection(): TagReaderSelection {
  try {
    return window.localStorage.getItem(STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function probeBackoffMs(attempt: number): number {
  return Math.min(PROBE_RETRY_MAX_MS, PROBE_RETRY_BASE_MS * 2 ** Math.min(attempt, 4));
}

export function useSpoolmanTagRelay(onScan: (scan: RelayTagScan) => void) {
  const [supportStatus, setSupportStatus] = useState<SupportStatus>('unknown');
  const [everSupported, setEverSupported] = useState(false);
  const [readers, setReaders] = useState<SpoolmanTagReader[]>([]);
  const [loadingReaders, setLoadingReaders] = useState(true);
  const [selection, setSelectionState] = useState<TagReaderSelection>('');
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [streamState, setStreamState] = useState<{
    key: string;
    status: Exclude<TagRelayStatus, 'idle'>;
    errorMessage: string | null;
  } | null>(null);

  const onScanRef = useRef(onScan);
  useEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  const mountedRef = useRef(true);
  const isConnectedRef = useRef(false);
  const probeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);
  const probeSeqRef = useRef(0);
  const reprobeAttemptsRef = useRef(0);

  const clearProbeTimer = useCallback(() => {
    if (probeTimerRef.current !== null) {
      clearTimeout(probeTimerRef.current);
      probeTimerRef.current = null;
    }
  }, []);

  const probeReadersRef = useRef<
    (attempt: number, options?: { showLoading?: boolean; bumpReconnect?: boolean }) => Promise<void>
  >(async () => {});

  const probeReaders = useCallback(
    async (attempt: number, options: { showLoading?: boolean; bumpReconnect?: boolean } = {}) => {
      const { showLoading = false, bumpReconnect = false } = options;
      clearProbeTimer();
      probeAbortRef.current?.abort();
      const controller = new AbortController();
      probeAbortRef.current = controller;
      const seq = ++probeSeqRef.current;

      if (showLoading) {
        setLoadingReaders(true);
      }

      const scheduleRetry = () => {
        if (!mountedRef.current || seq !== probeSeqRef.current) return;
        isConnectedRef.current = false;
        setSupportStatus('transient_error');
        setStreamState(null);
        const delay = probeBackoffMs(attempt);
        probeTimerRef.current = setTimeout(() => {
          probeTimerRef.current = null;
          if (mountedRef.current) {
            void probeReadersRef.current(attempt + 1);
          }
        }, delay);
      };

      try {
        const res = await fetch('/api/spools/tag-readers', { signal: controller.signal });
        if (!mountedRef.current || seq !== probeSeqRef.current) return;

        if (res.ok) {
          const data = await res.json();
          if (!mountedRef.current || seq !== probeSeqRef.current) return;
          if (data.supported === true) {
            setSupportStatus('supported');
            setEverSupported(true);
            setReaders(Array.isArray(data.readers) ? data.readers : []);
            if (bumpReconnect && !isConnectedRef.current) {
              setStreamState(null);
              setReconnectNonce((n) => n + 1);
            }
          } else {
            // Spoolman <0.27 or unconfigured: stay hidden permanently with zero retries.
            isConnectedRef.current = false;
            setSupportStatus('unsupported');
            setReaders([]);
            setStreamState(null);
          }
          return;
        }

        if (res.status === 503 || res.status >= 500) {
          scheduleRetry();
        }
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        scheduleRetry();
      } finally {
        if (probeAbortRef.current === controller) {
          probeAbortRef.current = null;
        }
        if (mountedRef.current && seq === probeSeqRef.current) {
          setLoadingReaders(false);
        }
      }
    },
    [clearProbeTimer]
  );

  useEffect(() => {
    probeReadersRef.current = probeReaders;
  }, [probeReaders]);

  const scheduleReprobe = useCallback(() => {
    if (!mountedRef.current) return;
    clearProbeTimer();
    const attempt = reprobeAttemptsRef.current;
    reprobeAttemptsRef.current = Math.min(attempt + 1, 4);
    setSupportStatus('transient_error');
    const delay = probeBackoffMs(attempt);
    probeTimerRef.current = setTimeout(() => {
      probeTimerRef.current = null;
      if (mountedRef.current) {
        void probeReadersRef.current(attempt + 1);
      }
    }, delay);
  }, [clearProbeTimer]);

  const setSelection = useCallback((next: TagReaderSelection) => {
    reprobeAttemptsRef.current = 0;
    isConnectedRef.current = false;
    setSelectionState(next);
    setStreamState(null);
    try {
      if (next) window.localStorage.setItem(STORAGE_KEY, next);
      else window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage write errors.
    }
  }, []);

  const refreshReaders = useCallback(async () => {
    reprobeAttemptsRef.current = 0;
    await probeReadersRef.current(0, { showLoading: true, bumpReconnect: true });
  }, []);

  // Load reader support and restore this browser's saved selection asynchronously.
  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    (async () => {
      await Promise.resolve();
      if (!active) return;
      const saved = readSavedSelection();
      if (saved) setSelectionState(saved);
      await probeReadersRef.current(0);
    })();
    return () => {
      active = false;
      mountedRef.current = false;
      clearProbeTimer();
      probeAbortRef.current?.abort();
      probeAbortRef.current = null;
    };
  }, [clearProbeTimer]);

  const supported =
    supportStatus === 'supported' ||
    (supportStatus === 'transient_error' && (everSupported || Boolean(selection)));

  const activeKey = supportStatus === 'supported' && selection ? selection : '';

  // Subscribe to Spoolman's tag relay via our backend SSE bridge when enabled.
  useEffect(() => {
    if (!activeKey) {
      isConnectedRef.current = false;
      return;
    }

    let closed = false;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    isConnectedRef.current = false;
    const qs = activeKey === 'any' ? '' : `?readerId=${encodeURIComponent(activeKey)}`;
    const eventSource = new EventSource(`/api/spools/tag-relay${qs}`);

    const clearConnectTimer = () => {
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };

    const armConnectTimer = () => {
      if (closed || connectTimer !== null) return;
      connectTimer = setTimeout(() => {
        connectTimer = null;
        if (closed) return;
        isConnectedRef.current = false;
        setStreamState({
          key: activeKey,
          status: 'error',
          errorMessage: 'Timed out connecting to Spoolman tag relay.',
        });
      }, CONNECT_TIMEOUT_MS);
    };

    armConnectTimer();

    eventSource.onmessage = (event) => {
      if (closed) return;
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'status') {
          if (typeof data.error === 'string' && data.error.trim()) {
            closed = true;
            isConnectedRef.current = false;
            clearConnectTimer();
            eventSource.close();
            setStreamState({
              key: activeKey,
              status: 'error',
              errorMessage: data.error.trim(),
            });
          } else if (data.connected === true) {
            reprobeAttemptsRef.current = 0;
            isConnectedRef.current = true;
            clearConnectTimer();
            setStreamState({
              key: activeKey,
              status: 'connected',
              errorMessage: null,
            });
          } else {
            isConnectedRef.current = false;
            armConnectTimer();
            setStreamState((prev) => {
              if (prev?.key === activeKey && prev.status === 'error') return prev;
              return { key: activeKey, status: 'connecting', errorMessage: null };
            });
          }
        } else if (data.type === 'scan' && data.scan) {
          onScanRef.current(data.scan as RelayTagScan);
        }
      } catch {
        // Ignore malformed SSE frames.
      }
    };

    eventSource.onerror = () => {
      if (closed) return;
      isConnectedRef.current = false;
      if (eventSource.readyState === EventSource.CLOSED) {
        closed = true;
        clearConnectTimer();
        eventSource.close();
        setStreamState({
          key: activeKey,
          status: 'connecting',
          errorMessage: null,
        });
        scheduleReprobe();
      } else {
        armConnectTimer();
        setStreamState((prev) => {
          if (prev?.key === activeKey && prev.status === 'error') return prev;
          return { key: activeKey, status: 'connecting', errorMessage: null };
        });
      }
    };

    return () => {
      closed = true;
      isConnectedRef.current = false;
      clearConnectTimer();
      eventSource.close();
    };
  }, [activeKey, reconnectNonce, scheduleReprobe]);

  const status: TagRelayStatus = !selection
    ? 'idle'
    : supportStatus === 'transient_error'
      ? 'connecting'
      : !activeKey
        ? 'idle'
        : streamState?.key === activeKey
          ? streamState.status
          : 'connecting';
  const errorMessage = activeKey && streamState?.key === activeKey ? streamState.errorMessage : null;
  const connected = status === 'connected';

  return {
    supported,
    readers,
    loadingReaders,
    selection,
    setSelection,
    connected,
    status,
    errorMessage,
    refreshReaders,
  };
}
