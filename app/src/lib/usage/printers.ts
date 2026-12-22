/**
 * Which Home Assistant entities the usage tracker reads for each printer, built
 * from the same discovery the dashboard uses.
 */
import {
  AMS_3H_NAME,
  AMS_3H_NUMBER,
  AMS_3P_NAME,
  AMS_3P_NUMBER,
  AMS_LITE_MIXED_NUMBER,
  AMS_LITE_NAME,
  type HAPrinter,
} from '@/lib/api/homeassistant';

export type Brand = 'bambu_lab' | 'creality';

export interface TrayWatch {
  /** The assignment key spools carry in `extra.active_tray` (the tray's unique_id). */
  key: string;
  /** Null for the slot discovery synthesizes for a printer with none of its own (#68). */
  entityId: string | null;
  label: string;
  /** An external spool: Bambu's slicer split never names one. */
  external: boolean;
}

export interface AmsDryingWatch {
  amsName: string;
  entityId: string;
  trayKeys: string[];
}

export interface PrinterWatch {
  prefix: string;
  name: string;
  brand: Brand;
  /** The printer's HA device, to ask ha_creality_ws about this printer alone. */
  deviceId?: string;
  /** print_status: Bambu's gcode_state, or Creality's derived status with the job's counter as attributes. */
  status: string;
  progress?: string;
  /** Bambu: the slicer's plate weight, with per-tray grams as attributes. */
  weight?: string;
  /** Bambu: subtask_name and gcode_file, which together name the job. */
  jobName?: string;
  gcodeFile?: string;
  /** Bambu: how many objects were skipped mid-print. */
  skipped?: string;
  /** Bambu: current_stage, which tells heating, levelling and calibrating from printing. */
  stage?: string;
  /** Creality: used_material_length (cm), for integration versions whose status lacks the counter. */
  usedLength?: string;
  /** Bambu AMS 2 Pro / AMS HT drying-time sensors for auto-stamping `last_dried` on finish. */
  amsDrying?: AmsDryingWatch[];
  trays: TrayWatch[];
  /**
   * ha-bambulab's names for trays in print_weight's attributes ("AMS 1 Tray 2"),
   * to tray keys. A name two trays claim (a duplicate AMS device left in HA's
   * registry) maps to '', so the slicer's split is not trusted.
   */
  slicerNames: Record<string, string>;
}

export function watchFor(printer: HAPrinter): PrinterWatch | null {
  if (printer.brand !== 'bambu_lab' && printer.brand !== 'creality') return null;
  const trays: TrayWatch[] = [];
  const amsDrying: AmsDryingWatch[] = [];
  const slicerNames: Record<string, string> = {};
  const name = (slicer: string, key: string) => {
    slicerNames[slicer] = slicer in slicerNames && slicerNames[slicer] !== key ? '' : key;
  };

  for (const ams of printer.ams_units) {
    const amsTrayKeys: string[] = [];
    for (const tray of ams.trays) {
      const key = tray.unique_id || tray.entity_id;
      amsTrayKeys.push(key);
      trays.push({ key, entityId: tray.entity_id, label: `${ams.name} ${printer.brand === 'creality' ? 'Slot' : 'Tray'} ${tray.tray_number}`, external: false });
      // ha-bambulab names the trays of AMS 1-4 and each AMS HT in print_weight's
      // attributes, and newer versions (seen with 3.0.0) a rack AMS's too
      // ("AMS 3H Tray 7", from its flat slot range; a printer has one). Older
      // versions name no rack AMS tray: with no split to settle to, a print
      // from one is billed by which tray fed when.
      if (ams.ams_number >= 128) name(`AMS HT ${ams.ams_number - 127}`, key);
      else if (ams.ams_number <= 4) name(`AMS ${ams.ams_number} Tray ${tray.tray_number}`, key);
      else if (ams.ams_number === AMS_LITE_MIXED_NUMBER) name(`${AMS_LITE_NAME} Tray ${tray.tray_number}`, key);
      else if (ams.ams_number === AMS_3H_NUMBER) name(`${AMS_3H_NAME} Tray ${tray.tray_number}`, key);
      else if (ams.ams_number === AMS_3P_NUMBER) name(`${AMS_3P_NAME} Tray ${tray.tray_number}`, key);
    }
    const dryingIds = [
      ...new Set([
        ...(ams.environment?.drying_entity_ids ?? []),
        ...(ams.environment?.drying_entity_id ? [ams.environment.drying_entity_id] : []),
      ].filter(Boolean)),
    ];
    if (dryingIds.length > 0 && amsTrayKeys.length > 0) {
      for (const entityId of dryingIds) {
        amsDrying.push({
          amsName: ams.name,
          entityId,
          trayKeys: amsTrayKeys,
        });
      }
    }
  }
  for (const ext of printer.external_spools) {
    const key = ext.unique_id || ext.entity_id;
    const synthetic = !ext.entity_id.includes('.');
    trays.push({ key, entityId: synthetic ? null : ext.entity_id, label: ext.slot_name || 'External', external: true });
    // On a dual-nozzle printer ha-bambulab's ExternalSpool entity is the left
    // nozzle's spool (its index 1) and ExternalSpool2 the right's (index 0),
    // while print_weight names them by index: "External Spool" is index 0.
    const second = /_ExternalSpool2_/i.test(key);
    name(printer.external_spools.length > 1 && !second ? 'External Spool 2' : 'External Spool', key);
  }

  return {
    prefix: printer.prefix,
    name: printer.name,
    brand: printer.brand,
    deviceId: printer.device_id,
    status: printer.entity_id,
    progress: printer.print_progress_entity,
    weight: printer.print_weight_entity,
    jobName: printer.job_name_entity,
    gcodeFile: printer.gcode_file_entity,
    skipped: printer.skipped_objects_entity,
    stage: printer.current_stage_entity,
    usedLength: printer.used_material_entity,
    ...(amsDrying.length > 0 ? { amsDrying } : {}),
    trays,
    slicerNames,
  };
}

/** Every entity the tracker needs to see for these printers. */
export function watchedEntities(watches: PrinterWatch[]): string[] {
  return [...new Set(watches.flatMap(w => [
    w.status, w.progress, w.weight, w.jobName, w.gcodeFile, w.skipped, w.stage, w.usedLength,
    ...w.trays.map(t => t.entityId),
    ...(w.amsDrying ?? []).map(d => d.entityId),
  ].filter((id): id is string => !!id)))];
}
