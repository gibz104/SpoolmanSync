'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SpoolmanTagReader } from '@/lib/api/spoolman';
import type { RelayTagScan } from '@/lib/spoolman-tag-relay';

const STORAGE_KEY = 'spoolmansync_tag_reader';

/** '' = disabled, 'any' = listen to all Spoolman readers, otherwise a specific reader_id. */
export type TagReaderSelection = '' | 'any' | string;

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
  const [connected, setConnected] = useState(false);

  const onScanRef = useRef(onScan);
  useEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  const setSelection = useCallback((next: TagReaderSelection) => {
    setSelectionState(next);
    if (!next) setConnected(false);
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

  // Subscribe to Spoolman's tag relay via our backend SSE bridge when enabled.
  useEffect(() => {
    if (!supported || !selection) {
      return;
    }

    const qs = selection === 'any' ? '' : `?readerId=${encodeURIComponent(selection)}`;
    const eventSource = new EventSource(`/api/spools/tag-relay${qs}`);

    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'status') {
          setConnected(data.connected === true);
        } else if (data.type === 'scan' && data.scan) {
          onScanRef.current(data.scan as RelayTagScan);
        }
      } catch {
        // Ignore malformed SSE frames.
      }
    };

    eventSource.onerror = () => {
      setConnected(false);
    };

    return () => {
      eventSource.close();
      setConnected(false);
    };
  }, [supported, selection]);

  return {
    supported,
    readers,
    loadingReaders,
    selection,
    setSelection,
    connected,
    refreshReaders,
  };
}
