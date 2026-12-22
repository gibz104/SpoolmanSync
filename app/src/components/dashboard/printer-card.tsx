'use client';

import { useState } from 'react';
import { ChevronDown, ChevronUp, Droplets, Flame, Loader2, Square, Thermometer } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { TraySlot, type SyncToPrinterOptions } from './tray-slot';
import type { DryingDialogTarget } from './ams-drying-dialog';
import type { HAAMSEnvironment, HATray } from '@/lib/api/homeassistant';
import type { Spool } from '@/lib/api/spoolman';
import { actionableDryingBlockers } from '@/lib/ams-drying';
import type { SpoolMoistureWarning, UnitMoistureSummary } from '@/lib/moisture-format';
import type { RunoutWarning } from '@/lib/runout-guard';

interface MismatchInfo {
  type: 'material' | 'color' | 'both';
  printerReports: {
    material?: string;
    color?: string;
  };
  spoolmanHas: {
    material: string;
    color: string;
  };
  message: string;
}

interface TrayWithSpool extends HATray {
  assigned_spool?: Spool;
  mismatch?: MismatchInfo;
  suggested_spool_ids?: number[];
  can_sync_to_printer?: boolean;
}

interface AMSWithSpools {
  entity_id: string;
  name: string;
  device_id?: string;
  model?: string;
  can_dry?: boolean;
  max_drying_temp?: number;
  environment?: HAAMSEnvironment;
  trays: TrayWithSpool[];
  moisture?: UnitMoistureSummary;
  is_dryer?: boolean;
}

interface PrinterWithSpools {
  brand?: 'bambu_lab' | 'creality' | 'virtual';
  device_id?: string;
  entity_id: string;
  name: string;
  state: string;
  ams_units: AMSWithSpools[];
  external_spools: TrayWithSpool[];
}

interface PrinterCardProps {
  printer: PrinterWithSpools;
  spools: Spool[];
  onSpoolAssign: (trayId: string, spoolId: number, saveSerial?: boolean) => void;
  onSpoolUnassign: (spoolId: number) => void;
  onSyncToPrinter?: (trayId: string, spoolId: number, options?: SyncToPrinterOptions) => Promise<boolean>;
  onReadRfid?: (trayId: string) => Promise<boolean>;
  onMarkDried?: (spoolId: number) => Promise<void>;
  onWeighSpool?: (spoolId: number, grossWeight: number) => Promise<boolean>;
  onApplyAmsEstimate?: (trayId: string, trayUuid: string, spoolId: number) => Promise<boolean>;
  onStartDrying?: (target: DryingDialogTarget) => void;
  onStopDrying?: (deviceId: string, printerName: string, amsName: string) => Promise<void>;
  runoutWarnings?: RunoutWarning[];
  showSpoolLocation?: boolean;
  neverAutoLearnSerial?: boolean;
  /** Buttons to move the printer up or down the dashboard; a missing handler disables its button. */
  reorder?: { onMoveUp?: () => void; onMoveDown?: () => void };
}

function moisturePillClasses(level: UnitMoistureSummary['level']): string {
  if (level === 'wet') {
    return 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-700';
  }
  if (level === 'moderate') {
    return 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800';
  }
  return 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800';
}

export function PrinterCard({
  printer,
  spools,
  onSpoolAssign,
  onSpoolUnassign,
  onSyncToPrinter,
  onReadRfid,
  onMarkDried,
  onWeighSpool,
  onApplyAmsEstimate,
  onStartDrying,
  onStopDrying,
  runoutWarnings = [],
  showSpoolLocation,
  neverAutoLearnSerial,
  reorder,
}: PrinterCardProps) {
  const [stoppingDeviceId, setStoppingDeviceId] = useState<string | null>(null);
  const runoutByTray = new Map(runoutWarnings.map((w) => [w.trayKey, w]));

  const handleStopDrying = async (deviceId: string, amsName: string) => {
    if (!onStopDrying || stoppingDeviceId === deviceId) return;
    setStoppingDeviceId(deviceId);
    try {
      await onStopDrying(deviceId, printer.name, amsName);
    } finally {
      setStoppingDeviceId((current) => (current === deviceId ? null : current));
    }
  };

  return (
    <Card className="w-full">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 self-center">
          <span className="h-3 w-3 rounded-full bg-green-500" />
          {printer.name}
        </CardTitle>
        {reorder && (
          <CardAction className="row-span-1 -my-2 flex gap-1 self-center">
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              onClick={reorder.onMoveUp}
              disabled={!reorder.onMoveUp}
              aria-label={`Move ${printer.name} up`}
              title="Move up"
            >
              <ChevronUp />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              onClick={reorder.onMoveDown}
              disabled={!reorder.onMoveDown}
              aria-label={`Move ${printer.name} down`}
              title="Move down"
            >
              <ChevronDown />
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="space-y-6">
        {printer.ams_units.map((ams) => {
          const moistureByTray = new Map<string, SpoolMoistureWarning>(
            (ams.moisture?.warnings ?? []).map((w) => [w.trayKey, w])
          );
          return (
            <div key={ams.entity_id} className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="text-sm font-medium text-muted-foreground">
                  {ams.name}
                </h4>
                {ams.is_dryer && (
                  <Badge variant="outline" className="text-[11px] font-normal gap-1 py-0">
                    <Flame className="h-3 w-3 text-orange-500" />
                    Dryer
                  </Badge>
                )}
                {ams.moisture && (ams.moisture.humidityLabel || ams.moisture.temperatureLabel) && (
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${moisturePillClasses(ams.moisture.level)}`}
                    title={ams.moisture.warningSummary || 'AMS / dry-box environment'}
                  >
                    {ams.moisture.humidityLabel && (
                      <span className="inline-flex items-center gap-0.5">
                        <Droplets className="h-3 w-3" />
                        {ams.moisture.humidityLabel}
                      </span>
                    )}
                    {ams.moisture.humidityLabel && ams.moisture.temperatureLabel && (
                      <span aria-hidden className="opacity-50">·</span>
                    )}
                    {ams.moisture.temperatureLabel && (
                      <span className="inline-flex items-center gap-0.5">
                        <Thermometer className="h-3 w-3" />
                        {ams.moisture.temperatureLabel}
                      </span>
                    )}
                    {ams.moisture.warnings.length > 0 && (
                      <span className="ml-0.5 font-semibold">• Check desiccant</span>
                    )}
                  </span>
                )}
                {ams.moisture?.dryingLabel && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-orange-300 bg-orange-100 px-2 py-0.5 text-[11px] font-medium text-orange-800 dark:border-orange-700 dark:bg-orange-900/30 dark:text-orange-300">
                    <Flame className="h-3 w-3" />
                    {ams.moisture.dryingLabel}
                  </span>
                )}
                {ams.can_dry && ams.device_id && (
                  ams.moisture?.dryingLabel ? (
                    onStopDrying && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-[11px] gap-1"
                        disabled={stoppingDeviceId === ams.device_id}
                        onClick={() => handleStopDrying(ams.device_id!, ams.name)}
                        title={`Stop drying on ${ams.name}`}
                      >
                        {stoppingDeviceId === ams.device_id ? (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        ) : (
                          <Square className="h-2.5 w-2.5 fill-current" />
                        )}
                        Stop drying
                      </Button>
                    )
                  ) : (
                    onStartDrying && (() => {
                      const dryingBlockers = actionableDryingBlockers(ams.environment?.drying_blocked_reasons);
                      return (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-6 px-2 text-[11px] gap-1"
                          onClick={() =>
                            onStartDrying({
                              deviceId: ams.device_id!,
                              printerName: printer.name,
                              amsName: ams.name,
                              model: ams.model,
                              maxHardwareTemp: ams.max_drying_temp ?? 65,
                              dryingBlockedReasons: ams.environment?.drying_blocked_reasons,
                              loadedSpools: ams.trays.flatMap((t) => {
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
                            })
                          }
                          title={
                            dryingBlockers.length > 0
                              ? `Drying currently blocked: ${dryingBlockers.join('; ')}`
                              : `Start filament drying on ${ams.name}`
                          }
                        >
                          <Flame className="h-3 w-3 text-orange-500" />
                          Dry
                        </Button>
                      );
                    })()
                  )
                )}
              </div>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                {ams.trays.map((tray) => {
                  const trayKey = tray.unique_id || tray.entity_id;
                  return (
                    <TraySlot
                      key={tray.entity_id}
                      tray={tray}
                      assignedSpool={tray.assigned_spool}
                      spools={spools}
                      printerBrand={printer.brand}
                      printerDeviceId={printer.device_id}
                      onAssign={(spoolId, saveSerial) => onSpoolAssign(trayKey, spoolId, saveSerial)}
                      onUnassign={onSpoolUnassign}
                      onSyncToPrinter={tray.can_sync_to_printer && onSyncToPrinter ? (spoolId, opts) => onSyncToPrinter(trayKey, spoolId, opts) : undefined}
                      onReadRfid={printer.brand === 'bambu_lab' && !tray.is_external && tray.entity_id.startsWith('sensor.') && onReadRfid ? () => onReadRfid(trayKey) : undefined}
                      onMarkDried={onMarkDried}
                      onWeighSpool={onWeighSpool}
                      onApplyAmsEstimate={onApplyAmsEstimate}
                      mismatch={tray.mismatch}
                      runoutWarning={runoutByTray.get(trayKey)}
                      moistureWarning={moistureByTray.get(trayKey)}
                      showLocation={showSpoolLocation}
                      neverAutoLearnSerial={neverAutoLearnSerial}
                      suggestedSpoolIds={tray.suggested_spool_ids}
                    />
                  );
                })}
              </div>
            </div>
          );
        })}

        {/* External spool slots - only show if discovered in HA */}
        {printer.external_spools.length > 0 && (
          <div className="space-y-3">
            <h4 className="text-sm font-medium text-muted-foreground">
              {printer.external_spools.length > 1 ? 'External Spools' : 'External Spool'}
            </h4>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {printer.external_spools.map((extSpool) => {
                const trayKey = extSpool.unique_id || extSpool.entity_id;
                return (
                  <TraySlot
                    key={extSpool.entity_id}
                    tray={extSpool}
                    assignedSpool={extSpool.assigned_spool}
                    spools={spools}
                    printerBrand={printer.brand}
                    printerDeviceId={printer.device_id}
                    onAssign={(spoolId, saveSerial) => onSpoolAssign(trayKey, spoolId, saveSerial)}
                    onUnassign={onSpoolUnassign}
                    onSyncToPrinter={extSpool.can_sync_to_printer && onSyncToPrinter ? (spoolId, opts) => onSyncToPrinter(trayKey, spoolId, opts) : undefined}
                    onMarkDried={onMarkDried}
                    onWeighSpool={onWeighSpool}
                    runoutWarning={runoutByTray.get(trayKey)}
                    showLocation={showSpoolLocation}
                    neverAutoLearnSerial={neverAutoLearnSerial}
                    suggestedSpoolIds={extSpool.suggested_spool_ids}
                  />
                );
              })}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
