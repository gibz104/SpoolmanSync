'use client';

import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { SpoolmanDecodedTag } from '@/lib/api/spoolman';
import { linkTag, lookUpScanCode, scanOpenPrintTag } from '@/lib/scan-client';
import { parseScanLink, type ScanTarget } from '@/lib/scan-codes';
import { nfcErrorMessage, readNfcTag } from '@/lib/web-nfc';

export type NavigableScanTarget = Extract<ScanTarget, { kind: 'spool' | 'slot' }>;

export type TagTapState =
  | { step: 'idle' }
  /** `hint`: why the last tag held to the phone did nothing. */
  | { step: 'reading'; hint?: string }
  | { step: 'looking-up' }
  /** A tag linked directly to a filament in Spoolman (0.27+); pick one of its spools. */
  | { step: 'filament'; filamentId: number; filamentName?: string; uid?: string }
  /** A tag with no link on it that Spoolman doesn't know, so it can be linked or created via OpenPrintTag. */
  | { step: 'unlinked'; uid: string; openPrintTagPayloadB64?: string; decoded?: SpoolmanDecodedTag | null }
  | { step: 'error'; message: string };

/**
 * Read one NFC tag with this phone and find what it points at (#89): a spool or
 * slot link written on it, or else the spool or filament Spoolman has the tag's
 * UID linked to, or an OpenPrintTag payload decoded by Spoolman 0.27.1+.
 * Reading stops on cancel() and when the page unmounts.
 */
export function useTagTap(onTarget: (target: NavigableScanTarget) => string | void) {
  const [state, setState] = useState<TagTapState>({ step: 'idle' });
  const scan = useRef<AbortController | null>(null);
  const onTargetRef = useRef(onTarget);

  useEffect(() => {
    onTargetRef.current = onTarget;
  }, [onTarget]);

  useEffect(() => () => scan.current?.abort(), []);

  const found = (target: NavigableScanTarget) => {
    const message = onTargetRef.current(target);
    setState(message ? { step: 'error', message } : { step: 'idle' });
  };

  const start = async () => {
    scan.current?.abort();
    const controller = new AbortController();
    scan.current = controller;
    setState({ step: 'reading' });
    let tag;
    try {
      tag = await readNfcTag(controller.signal, () => setState({
        step: 'reading',
        hint: 'That tag could not be read. Hold it still against the phone, or try another tag.',
      }));
    } catch (err) {
      if (!controller.signal.aborted) {
        setState({ step: 'error', message: nfcErrorMessage(err, 'Could not start reading NFC tags.') });
      }
      return;
    }

    for (const text of tag.texts) {
      const target = parseScanLink(text);
      if (!target) continue;
      if (target.kind === 'filament') {
        setState({ step: 'filament', filamentId: target.id, filamentName: target.name, uid: tag.uid || undefined });
        return;
      }
      // A sticker written before tags were linked in Spoolman says which spool
      // it is on, so Spoolman learns its UID now, without rewriting it. Never
      // taken from a spool Spoolman already has it linked to.
      if (target.kind === 'spool' && tag.uid) void linkReadTag(target.id, tag.uid);
      return found(target);
    }
    if (!tag.uid) {
      setState({ step: 'error', message: 'This tag holds no spool link and reports no ID to look up.' });
      return;
    }

    setState({ step: 'looking-up' });
    try {
      const target = await lookUpScanCode(tag.uid);
      if (controller.signal.aborted) return;
      if (target) {
        if (target.kind === 'filament') {
          setState({ step: 'filament', filamentId: target.id, filamentName: target.name, uid: tag.uid });
        } else {
          found(target);
        }
        return;
      }

      // Unknown UID: if the tag carried an OpenPrintTag MIME record, ask Spoolman 0.27.1+ to decode it.
      if (tag.openPrintTagPayloadB64) {
        const opt = await scanOpenPrintTag(tag.uid, tag.openPrintTagPayloadB64, false);
        if (controller.signal.aborted) return;
        if (opt.scan?.matched_spool_id) {
          found({ kind: 'spool', id: opt.scan.matched_spool_id });
          return;
        }
        if (opt.scan?.matched_filament_id) {
          setState({
            step: 'filament',
            filamentId: opt.scan.matched_filament_id,
            filamentName: opt.scan.filament?.name || opt.scan.filament?.material || undefined,
            uid: tag.uid,
          });
          return;
        }
        setState({
          step: 'unlinked',
          uid: tag.uid,
          openPrintTagPayloadB64: tag.openPrintTagPayloadB64,
          decoded: opt.scan?.decoded ?? null,
        });
        return;
      }

      setState({ step: 'unlinked', uid: tag.uid });
    } catch {
      if (!controller.signal.aborted) setState({ step: 'error', message: 'Could not look the tag up in Spoolman.' });
    }
  };

  const cancel = () => {
    scan.current?.abort();
    setState({ step: 'idle' });
  };

  const fail = (message: string) => setState({ step: 'error', message });

  return { state, start, cancel, fail };
}

async function linkReadTag(spoolId: number, uid: string) {
  const result = await linkTag(spoolId, uid, { move: false });
  if (result.linked) toast.success(`Spoolman now knows this tag as spool #${spoolId}`);
}
