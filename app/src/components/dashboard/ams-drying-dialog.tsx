'use client';

import { useState } from 'react';
import { AlertTriangle, Flame, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  DRYING_MAX_HOURS,
  DRYING_MIN_HOURS,
  DRYING_MIN_TEMP,
  actionableDryingBlockers,
  recommendDryingSettings,
} from '@/lib/ams-drying';

export interface DryingDialogTarget {
  deviceId: string;
  printerName: string;
  amsName: string;
  model?: string;
  maxHardwareTemp: number;
  dryingLabel?: string;
  dryingBlockedReasons?: string[];
  loadedSpools: Array<{ name: string; material: string }>;
}

interface AmsDryingDialogProps {
  target: DryingDialogTarget | null;
  onClose: () => void;
  onStarted: () => void;
}

function parseStrictInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

function AmsDryingForm({
  target,
  submitting,
  setSubmitting,
  onClose,
  onStarted,
}: {
  target: DryingDialogTarget;
  submitting: boolean;
  setSubmitting: (next: boolean) => void;
  onClose: () => void;
  onStarted: () => void;
}) {
  const recommendation = recommendDryingSettings(
    target.loadedSpools.map((s) => s.material),
    target.maxHardwareTemp
  );
  const blockers = actionableDryingBlockers(target.dryingBlockedReasons);
  const alreadyDrying =
    Boolean(target.dryingLabel) ||
    Boolean(target.dryingBlockedReasons?.some((r) => r.trim().toLowerCase() === 'drying_in_progress'));
  const [tempInput, setTempInput] = useState(String(recommendation.temp));
  const [durationInput, setDurationInput] = useState(String(recommendation.duration));
  const [rotateTray, setRotateTray] = useState(false);

  const parsedTemp = parseStrictInt(tempInput);
  const parsedDuration = parseStrictInt(durationInput);
  const tempValid =
    parsedTemp !== null &&
    parsedTemp >= DRYING_MIN_TEMP &&
    parsedTemp <= recommendation.maxHardwareTemp;
  const durationValid =
    parsedDuration !== null &&
    parsedDuration >= DRYING_MIN_HOURS &&
    parsedDuration <= DRYING_MAX_HOURS;
  const formValid = tempValid && durationValid;
  const aboveSafeLimit = parsedTemp !== null && tempValid && parsedTemp > recommendation.safeMaxTemp;

  const handleStart = async () => {
    if (submitting || !formValid || parsedTemp === null || parsedDuration === null) return;
    setSubmitting(true);
    try {
      const res = await fetch('/api/printers/drying', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'start',
          deviceId: target.deviceId,
          temp: parsedTemp,
          duration: parsedDuration,
          rotateTray,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Failed to start filament drying');
        return;
      }
      toast.success(`Started drying on ${target.amsName} (${parsedTemp}°C for ${parsedDuration}h)`);
      onStarted();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to start filament drying');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <DialogContent
      className="max-h-[90dvh] overflow-y-auto sm:max-w-md"
      showCloseButton={!submitting}
      onEscapeKeyDown={(e) => {
        if (submitting) e.preventDefault();
      }}
      onPointerDownOutside={(e) => {
        if (submitting) e.preventDefault();
      }}
    >
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <Flame className="h-4 w-4 text-orange-500" />
          Start Filament Drying
        </DialogTitle>
        <DialogDescription>
          {target.printerName}, {target.amsName}
          {target.model ? ` (${target.model})` : ''}
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        {alreadyDrying && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-300"
          >
            <AlertTriangle aria-hidden="true" className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            <div>
              <span className="font-medium">Drying is already in progress</span>
              {target.dryingLabel ? ` (${target.dryingLabel})` : ''}.
            </div>
          </div>
        )}

        {blockers.length > 0 && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-300"
          >
            <AlertTriangle aria-hidden="true" className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            <div>
              <span className="font-medium">Drying currently blocked by printer: </span>
              {blockers.join('; ')}.
            </div>
          </div>
        )}

        {target.loadedSpools.length > 0 && (
          <div className="rounded-lg border bg-muted/40 px-3 py-2 text-xs">
            <span className="font-medium">Loaded spools: </span>
            {target.loadedSpools.map((s) => `${s.name} (${s.material})`).join(', ')}
          </div>
        )}

        {recommendation.limitedByMaterial && (
          <div
            role="status"
            className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-300"
          >
            {parsedTemp === recommendation.temp
              ? `Default temperature lowered to ${recommendation.temp}°C because ${recommendation.limitedByMaterial} is loaded in this AMS.`
              : `Recommended temperature is ${recommendation.temp}°C because ${recommendation.limitedByMaterial} is loaded in this AMS.`}
          </div>
        )}

        {recommendation.hardwareLimited && (
          <div className="rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            Capped at {recommendation.maxHardwareTemp}°C ({target.model || 'AMS'} maximum).
          </div>
        )}

        <div className="grid grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <Label htmlFor="drying-temp">Temperature (°C)</Label>
            <Input
              id="drying-temp"
              type="number"
              min={DRYING_MIN_TEMP}
              max={recommendation.maxHardwareTemp}
              step={1}
              value={tempInput}
              disabled={submitting}
              onChange={(e) => setTempInput(e.target.value)}
            />
            <p className={`text-[11px] ${tempValid ? 'text-muted-foreground' : 'text-destructive'}`}>
              {tempValid
                ? `${DRYING_MIN_TEMP} to ${recommendation.maxHardwareTemp}°C`
                : `Enter a whole number from ${DRYING_MIN_TEMP} to ${recommendation.maxHardwareTemp}°C`}
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="drying-duration">Duration (hours)</Label>
            <Input
              id="drying-duration"
              type="number"
              min={DRYING_MIN_HOURS}
              max={DRYING_MAX_HOURS}
              step={1}
              value={durationInput}
              disabled={submitting}
              onChange={(e) => setDurationInput(e.target.value)}
            />
            <p className={`text-[11px] ${durationValid ? 'text-muted-foreground' : 'text-destructive'}`}>
              {durationValid
                ? `${DRYING_MIN_HOURS} to ${DRYING_MAX_HOURS} hours`
                : `Enter a whole number from ${DRYING_MIN_HOURS} to ${DRYING_MAX_HOURS} hours`}
            </p>
          </div>
        </div>

        {aboveSafeLimit && (
          <div
            role="alert"
            className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300"
          >
            {parsedTemp}°C exceeds the {recommendation.safeMaxTemp}°C safe limit for loaded filament and may soften spools.
          </div>
        )}

        <div className="flex items-center space-x-2">
          <Checkbox
            id="drying-rotate"
            checked={rotateTray}
            disabled={submitting}
            onCheckedChange={(checked) => setRotateTray(checked === true)}
          />
          <Label htmlFor="drying-rotate" className="cursor-pointer text-sm">
            Rotate spools while drying
          </Label>
        </div>
      </div>

      <DialogFooter className="gap-2 sm:gap-0">
        <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
          Cancel
        </Button>
        <Button type="button" onClick={handleStart} disabled={submitting || !formValid || alreadyDrying}>
          {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
          Start Drying
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export function AmsDryingDialog({ target, onClose, onStarted }: AmsDryingDialogProps) {
  const [submitting, setSubmitting] = useState(false);

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      {target && (
        <AmsDryingForm
          key={target.deviceId}
          target={target}
          submitting={submitting}
          setSubmitting={setSubmitting}
          onClose={onClose}
          onStarted={onStarted}
        />
      )}
    </Dialog>
  );
}
