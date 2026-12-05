'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SpoolmanTagReader } from '@/lib/api/spoolman';
import type { RelayTagScan } from '@/lib/spoolman-tag-relay';

const STORAGE_KEY = 'spoolmansync_tag_reader';

/** '' = disabled, 'any' = listen to all Spoolman readers, otherwise a specific reader_id. */
export type TagReaderSelection = '' | 'any' | string;

export type TagRelayStatus = 'idle' | 'connecting' | 'connected' | 'error';

const CONNECT_TIMEOUT_MS = 12_000;

function readSavedSelection(): TagReaderSelection {
  try {
    return window.localStorage.getItem(STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function useSpoolmanTagRelay(onScan: (scan: RelayTagScan) => void) {
  const [supported, setSupported] = useState(false);
  const [readers, setReaders] = useState<SpoolmanTagReader[]>([]);
  const [loadingReaders, setLoadingReaders] = useState(true);
  const [selection, setSelectionState] = useState<TagReaderSelection>('');
  const [streamState, setStreamState] = useState<{
    key: string;
    status: Exclude<TagRelayStatus, 'idle'>;
    errorMessage: string | null;
  } | null>(null);

  const onScanRef = useRef(onScan);
  useEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  const setSelection = useCallback((next: TagReaderSelection) => {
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
    setLoadingReaders(true);
    try {
      const res = await fetch('/api/spools/tag-readers');
      if (!res.ok) return;
      const data = await res.json();
      setSupported(data.supported === true);
      setReaders(Array.isArray(data.readers) ? data.readers : []);
    } catch {
      // Non-fatal: Spoolman may be unreachable or pre-0.27.
    } finally {
      setLoadingReaders(false);
    }
  }, []);

  // Load reader support and restore this browser's saved selection asynchronously.
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch('/api/spools/tag-readers');
        if (!active) return;
        const saved = readSavedSelection();
        if (saved) setSelectionState(saved);
        if (res.ok) {
          const data = await res.json();
          if (!active) return;
          setSupported(data.supported === true);
          setReaders(Array.isArray(data.readers) ? data.readers : []);
        }
      } catch {
        // Non-fatal: Spoolman may be unreachable or pre-0.27.
      } finally {
        if (active) setLoadingReaders(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const activeKey = supported && selection ? selection : '';

  // Subscribe to Spoolman's tag relay via our backend SSE bridge when enabled.
  useEffect(() => {
    if (!activeKey) {
      return;
    }

    let closed = false;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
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
            clearConnectTimer();
            eventSource.close();
            setStreamState({
              key: activeKey,
              status: 'error',
              errorMessage: data.error.trim(),
            });
          } else if (data.connected === true) {
            clearConnectTimer();
            setStreamState({
              key: activeKey,
              status: 'connected',
              errorMessage: null,
            });
          } else {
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
      if (eventSource.readyState === EventSource.CLOSED) {
        closed = true;
        clearConnectTimer();
        setStreamState({
          key: activeKey,
          status: 'error',
          errorMessage: 'Tag relay connection closed.',
        });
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
      clearConnectTimer();
      eventSource.close();
    };
  }, [activeKey]);

  const status: TagRelayStatus = !activeKey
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
