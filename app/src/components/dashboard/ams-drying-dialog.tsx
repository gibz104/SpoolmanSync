'use client';

import { useState } from 'react';
import { Flame, Loader2 } from 'lucide-react';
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
  recommendDryingSettings,
} from '@/lib/ams-drying';

export interface DryingDialogTarget {
  deviceId: string;
  printerName: string;
  amsName: string;
  model?: string;
  maxHardwareTemp: number;
  loadedSpools: Array<{ name: string; material: string }>;
}

interface AmsDryingDialogProps {
  target: DryingDialogTarget | null;
  onClose: () => void;
  onStarted: () => void;
}

function AmsDryingForm({
  target,
  onClose,
  onStarted,
}: {
  target: DryingDialogTarget;
  onClose: () => void;
  onStarted: () => void;
}) {
  const recommendation = recommendDryingSettings(
    target.loadedSpools.map((s) => s.material),
    target.maxHardwareTemp
  );
  const [temp, setTemp] = useState(recommendation.temp);
  const [duration, setDuration] = useState(recommendation.duration);
  const [rotateTray, setRotateTray] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const aboveSafeLimit = temp > recommendation.safeMaxTemp;

  const handleStart = async () => {
    setSubmitting(true);
    try {
      const res = await fetch('/api/printers/drying', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'start',
          deviceId: target.deviceId,
          temp,
          duration,
          rotateTray,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to start filament drying');
        return;
      }
      toast.success(`Started drying on ${target.amsName} (${temp}°C for ${duration}h)`);
      onStarted();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to start filament drying');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <DialogContent className="max-w-md">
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
        {target.loadedSpools.length > 0 && (
          <div className="rounded-lg border bg-muted/40 px-3 py-2 text-xs">
            <span className="font-medium">Loaded spools: </span>
            {target.loadedSpools.map((s) => `${s.name} (${s.material})`).join(', ')}
          </div>
        )}

        {recommendation.limitedByMaterial && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-300">
            Default temperature lowered to {recommendation.temp}°C because {recommendation.limitedByMaterial} is loaded in this AMS.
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
              value={temp}
              onChange={(e) => {
                const n = Number(e.target.value);
                setTemp(Number.isFinite(n) ? n : DRYING_MIN_TEMP);
              }}
            />
            <p className="text-[11px] text-muted-foreground">
              {DRYING_MIN_TEMP} to {recommendation.maxHardwareTemp}°C
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="drying-duration">Duration (hours)</Label>
            <Input
              id="drying-duration"
              type="number"
              min={DRYING_MIN_HOURS}
              max={DRYING_MAX_HOURS}
              value={duration}
              onChange={(e) => {
                const n = Number(e.target.value);
                setDuration(Number.isFinite(n) ? n : DRYING_MIN_HOURS);
              }}
            />
            <p className="text-[11px] text-muted-foreground">
              {DRYING_MIN_HOURS} to {DRYING_MAX_HOURS} hours
            </p>
          </div>
        </div>

        {aboveSafeLimit && (
          <div className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
            {temp}°C exceeds the {recommendation.safeMaxTemp}°C safe limit for loaded filament and may soften spools.
          </div>
        )}

        <div className="flex items-center space-x-2">
          <Checkbox
            id="drying-rotate"
            checked={rotateTray}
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
        <Button type="button" onClick={handleStart} disabled={submitting}>
          {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
          Start Drying
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export function AmsDryingDialog({ target, onClose, onStarted }: AmsDryingDialogProps) {
  return (
    <Dialog open={target !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      {target && (
        <AmsDryingForm
          key={target.deviceId}
          target={target}
          onClose={onClose}
          onStarted={onStarted}
        />
      )}
    </Dialog>
  );
}
