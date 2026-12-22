'use client';

import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { ChevronDown, Droplets, Flame, Link2, Loader2, Nfc, PlusCircle, RefreshCw, Scale, Send, Tag } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { SpoolFilterBar } from '@/components/dashboard/spool-filter-bar';
import { SpoolColorSwatch } from '@/components/spool-color-swatch';
import type { HATray } from '@/lib/api/homeassistant';
import type { Spool } from '@/lib/api/spoolman';
import { buildSpoolSearchValue, parseExtraValue } from '@/lib/api/spoolman';
import { linkTag, scanOpenPrintTag } from '@/lib/scan-client';
import { formatDecodedTagSummary } from '@/lib/openprinttag';
import { useNfcBlocker } from '@/lib/use-nfc-blocker';
import { useTagTap } from '@/lib/use-tag-tap';
import { formatDriedAgo, parseLastDried, type SpoolMoistureWarning } from '@/lib/moisture-format';
import type { RunoutWarning } from '@/lib/runout-guard';
import type { BambuFilamentProfile } from '@/lib/bambu-profiles';

export interface SyncToPrinterOptions {
  profileOverride?: {
    id: string;
    type?: string;
    minTemp?: number;
    maxTemp?: number;
  };
  saveProfile?: boolean;
  clearProfile?: boolean;
}

const BAMBU_PROFILE_CACHE_TTL_MS = 5 * 60 * 1000;
const bambuProfileCache = new Map<string, { profiles: BambuFilamentProfile[]; fetchedAt: number }>();

type SortBy = 'id' | 'name' | 'material' | 'vendor';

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

interface FilterField {
  key: string;
  name: string;
  values: string[];
  builtIn: boolean;
}

interface TraySlotProps {
  tray: HATray;
  assignedSpool?: Spool;
  spools: Spool[];
  printerBrand?: 'bambu_lab' | 'creality' | 'virtual';
  printerDeviceId?: string;
  /** With `saveSerial`, the tray's Bambu serial is also saved to the spool now (#104). */
  onAssign: (spoolId: number, saveSerial?: boolean) => void;
  onUnassign?: (spoolId: number) => void;
  /** Manual Bambu AMS / Creality CFS write-back for eligible trays. */
  onSyncToPrinter?: (spoolId: number, options?: SyncToPrinterOptions) => Promise<boolean>;
  /** Ask a Bambu Lab AMS to re-read this tray's RFID tag (`bambu_lab.read_rfid`). */
  onReadRfid?: () => Promise<boolean>;
  /** Mark the currently assigned spool as dried in Spoolman (`extra.last_dried`). */
  onMarkDried?: (spoolId: number) => Promise<void>;
  /** Update the assigned spool's remaining weight from a gross scale reading. */
  onWeighSpool?: (spoolId: number, grossWeight: number) => Promise<boolean>;
  onApplyAmsEstimate?: (trayId: string, trayUuid: string, spoolId: number) => Promise<boolean>;
  mismatch?: MismatchInfo;
  runoutWarning?: RunoutWarning;
  moistureWarning?: SpoolMoistureWarning;
  showLocation?: boolean;
  neverAutoLearnSerial?: boolean;
  /** Spools that could be the Bambu spool in this tray, when that setting is on (#104). */
  suggestedSpoolIds?: number[];
}

/**
 * Get the value of a filter field from a spool
 */
function getSpoolFieldValue(spool: Spool, fieldKey: string): string | null {
  switch (fieldKey) {
    case 'material':
      return spool.filament.material || null;
    case 'vendor':
      return spool.filament.vendor?.name || null;
    case 'location':
      return spool.location || null;
    case 'lot_nr':
      return spool.lot_nr || null;
    default:
      // Extra field (key starts with extra_)
      if (fieldKey.startsWith('extra_')) {
        const extraKey = fieldKey.replace('extra_', '');
        return parseExtraValue(spool.extra?.[extraKey]) || null;
      }
      return null;
  }
}

function sortSpools(spools: Spool[], sortBy: SortBy): Spool[] {
  return [...spools].sort((a, b) => {
    switch (sortBy) {
      case 'id':
        return a.id - b.id;
      case 'name':
        return (a.filament.name || a.filament.material).localeCompare(b.filament.name || b.filament.material);
      case 'material':
        return (a.filament.material || '').localeCompare(b.filament.material || '');
      case 'vendor':
        return (a.filament.vendor?.name || '').localeCompare(b.filament.vendor?.name || '');
    }
  });
}

/** Stands in for a spool in an empty slot's invisible copy of a filled card. */
const PLACEHOLDER_SPOOL = {
  id: 0,
  remaining_weight: 0,
  location: null,
  filament: {
    name: 'Placeholder', material: 'PLA', vendor: null,
    color_hex: null, multi_color_hexes: null, multi_color_direction: null,
  },
} as unknown as Spool;

/** Link a tag Spoolman didn't know to the spool picked for it (#89). */
async function linkPickedTag(spoolId: number, uid: string) {
  const result = await linkTag(spoolId, uid);
  if (result.linked) toast.success(`Tag linked to spool #${spoolId}`);
  else if (!result.supported) toast.info('The tag was not linked: that needs Spoolman 0.27 or later');
  else toast.error(`The tag was not linked: ${result.error}`);
}

export function TraySlot({
  tray,
  assignedSpool,
  spools,
  printerBrand,
  printerDeviceId,
  onAssign,
  onUnassign,
  onSyncToPrinter,
  onReadRfid,
  onMarkDried,
  onWeighSpool,
  onApplyAmsEstimate,
  mismatch,
  runoutWarning,
  moistureWarning,
  showLocation,
  neverAutoLearnSerial,
  suggestedSpoolIds,
}: TraySlotProps) {
  const [open, setOpen] = useState(false);
  const [syncingPrinter, setSyncingPrinter] = useState(false);
  const [readingRfid, setReadingRfid] = useState(false);
  const [markingDried, setMarkingDried] = useState(false);
  const [weighOpen, setWeighOpen] = useState(false);
  const [weighInput, setWeighInput] = useState('');
  const [weighing, setWeighing] = useState(false);
  const [applyingEstimate, setApplyingEstimate] = useState(false);
  const [creatingFromTag, setCreatingFromTag] = useState(false);
  const creatingFromTagRef = useRef(false);
  const [profilePickerOpen, setProfilePickerOpen] = useState(false);
  const [loadingProfiles, setLoadingProfiles] = useState(false);
  const [bambuProfiles, setBambuProfiles] = useState<BambuFilamentProfile[]>([]);
  const [selectedProfile, setSelectedProfile] = useState<BambuFilamentProfile | null>(null);
  const [clearingSavedProfile, setClearingSavedProfile] = useState(false);
  const [saveSelectedProfile, setSaveSelectedProfile] = useState(true);
  // A suggested spool that was picked, waiting for the user to say whether to save the serial to it
  const [confirming, setConfirming] = useState<Spool | null>(null);
  const [filters, setFilters] = useState<Record<string, string | null>>({});
  const [enabledFields, setEnabledFields] = useState<FilterField[]>([]);
  const [sortBy, setSortBy] = useState<SortBy>('id');

  // Reset per-spool dialog state when the assigned spool changes, and clear cached
  // profile choices when the target printer device changes (avoiding setState in useEffect).
  const [prevAssignedSpoolId, setPrevAssignedSpoolId] = useState<number | undefined>(assignedSpool?.id);
  if (prevAssignedSpoolId !== assignedSpool?.id) {
    setPrevAssignedSpoolId(assignedSpool?.id);
    setWeighOpen(false);
    setWeighInput('');
    setProfilePickerOpen(false);
    setSelectedProfile(null);
    setClearingSavedProfile(false);
    setSaveSelectedProfile(true);
    setConfirming(null);
  }

  const [prevPrinterDeviceId, setPrevPrinterDeviceId] = useState<string | undefined>(printerDeviceId);
  if (prevPrinterDeviceId !== printerDeviceId) {
    setPrevPrinterDeviceId(printerDeviceId);
    setBambuProfiles([]);
    setLoadingProfiles(false);
    setProfilePickerOpen(false);
    setSelectedProfile(null);
    setClearingSavedProfile(false);
  }

  const isMountedRef = useRef(true);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const profileFetchSeqRef = useRef(0);
  const profileFetchAbortRef = useRef<AbortController | null>(null);
  const printerDeviceIdRef = useRef(printerDeviceId);
  useEffect(() => {
    printerDeviceIdRef.current = printerDeviceId;
    profileFetchSeqRef.current += 1;
    profileFetchAbortRef.current?.abort();
    profileFetchAbortRef.current = null;
  }, [printerDeviceId]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      profileFetchSeqRef.current += 1;
      profileFetchAbortRef.current?.abort();
      profileFetchAbortRef.current = null;
    };
  }, []);

  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
    if (!open) {
      profileFetchSeqRef.current += 1;
      profileFetchAbortRef.current?.abort();
      profileFetchAbortRef.current = null;
    }
  }, [open]);

  // On a phone that reads NFC, a spool's tag can pick it (#89).
  const canTap = useNfcBlocker() === null;
  const closeRef = useRef<() => void>(() => {});
  const tap = useTagTap(target => {
    if (target.kind === 'slot') return 'That is a slot\'s tag. Read the tag on a spool.';
    if (!spools.some(s => s.id === target.id)) return `Spool #${target.id} is archived or not in Spoolman.`;
    onAssign(target.id);
    closeRef.current();
  });
  const reading = tap.state.step === 'reading' || tap.state.step === 'looking-up';

  // Closing the dialog stops listening for a tag and resets transient dialog state.
  const close = () => {
    tap.cancel();
    setLoadingProfiles(false);
    setConfirming(null);
    setWeighOpen(false);
    setWeighInput('');
    setProfilePickerOpen(false);
    setSelectedProfile(null);
    setClearingSavedProfile(false);
    setSaveSelectedProfile(true);
    setFilters({});
    setOpen(false);
  };
  useEffect(() => {
    closeRef.current = close;
  });

  // A tag read first that Spoolman didn't know is linked to the spool picked
  // for it, so that reading the tag finds the spool from then on.
  const pick = (spoolId: number, saveSerial?: boolean) => {
    if (tap.state.step === 'unlinked') void linkPickedTag(spoolId, tap.state.uid);
    onAssign(spoolId, saveSerial);
    close();
  };

  // Fetch filter fields when dialog opens
  useEffect(() => {
    if (open) {
      fetch('/api/spools/extra-fields')
        .then((res) => res.json())
        .then((data) => {
          if (data.fields && data.filterConfig) {
            // Only show fields that are enabled in filter config
            const enabled = data.fields.filter(
              (f: FilterField) => data.filterConfig.includes(f.key)
            );
            setEnabledFields(enabled);
          }
        })
        .catch((err) => console.error('Failed to fetch filter fields:', err));
    }
  }, [open]);

  // Handle filter changes
  const handleFilterChange = useCallback((key: string, value: string | null) => {
    setFilters((prev) => ({
      ...prev,
      [key]: value,
    }));
  }, []);

  // Clear all filters
  const handleClearAll = useCallback(() => {
    setFilters({});
  }, []);

  // Filter and sort spools (narrowed to a filament if a filament-linked NFC tag was tapped)
  const filamentFilterId = tap.state.step === 'filament' ? tap.state.filamentId : null;
  const filteredSpools = useMemo(() => {
    const filtered = spools.filter((spool) => {
      if (filamentFilterId !== null && spool.filament.id !== filamentFilterId) {
        return false;
      }
      for (const [key, value] of Object.entries(filters)) {
        if (value) {
          const spoolValue = getSpoolFieldValue(spool, key);
          if (spoolValue !== value) {
            return false;
          }
        }
      }
      return true;
    });
    return sortSpools(filtered, sortBy);
  }, [spools, filters, sortBy, filamentFilterId]);

  // Likely matches for a Bambu spool not seen before go first, the rest below (#104)
  const suggested = useMemo(() => new Set(suggestedSpoolIds ?? []), [suggestedSpoolIds]);
  const suggestedSpools = filteredSpools.filter(spool => suggested.has(spool.id));
  const otherSpools = filteredSpools.filter(spool => !suggested.has(spool.id));

  // A spool's details. Each row is one height whatever the spool, so every
  // filled card is as tall as the next.
  const spoolDetails = (spool: Spool) => {
    const weight = spool.remaining_weight;
    return (
      <>
        {/* Main content: color circle + filament name, with room for two lines either way */}
        <div className="flex min-h-9 items-center gap-2 mb-2">
          <SpoolColorSwatch filament={spool.filament} />
          <p className="text-sm font-semibold leading-tight line-clamp-2 [hyphens:none]" title={spool.filament.name || spool.filament.material}>
            {spool.filament.name || spool.filament.material}
          </p>
        </div>

        {/* Info: material and vendor stacked, each on one line */}
        <div className="space-y-1 mb-2 flex-1">
          <div className="flex items-baseline gap-1">
            <span className="shrink-0 text-[9px] font-medium text-muted-foreground uppercase">Material:</span>
            <span className="min-w-0 text-xs font-medium truncate">{spool.filament.material}</span>
          </div>
          <div className="flex items-baseline gap-1">
            <span className="shrink-0 text-[9px] font-medium text-muted-foreground uppercase">Vendor:</span>
            <span className="min-w-0 text-xs font-medium truncate">{spool.filament.vendor?.name || 'Unknown'}</span>
          </div>
          {showLocation && (
            <div className="flex items-baseline gap-1">
              <span className="shrink-0 text-[9px] font-medium text-muted-foreground uppercase">Location:</span>
              <span className="min-w-0 text-xs font-medium truncate">{spool.location || '-'}</span>
            </div>
          )}
        </div>

        {/* Footer: spool ID and weight (only a valid, non-negative weight) */}
        <div className="flex h-5 items-center justify-between mt-auto pt-1">
          <span className="text-[10px] text-muted-foreground">
            #{spool.id}
          </span>
          {typeof weight === 'number' && weight >= 0 && (
            <Badge variant="secondary" className="text-[10px] px-1.5 py-0 whitespace-nowrap">
              {Math.round(weight)}g<span className="hidden min-[320px]:inline"> Remaining</span>
            </Badge>
          )}
        </div>
      </>
    );
  };

  // A row in the spool list
  const spoolItem = (spool: Spool, onSelect: () => void) => (
    <CommandItem
      key={spool.id}
      value={buildSpoolSearchValue(spool)}
      onSelect={onSelect}
      className="flex items-center gap-3 py-2"
    >
      <SpoolColorSwatch filament={spool.filament} size="h-6 w-6" />
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium truncate">
          {spool.filament.name || spool.filament.material}
        </p>
        <p className="text-xs text-muted-foreground">
          {spool.filament.vendor?.name ? `${spool.filament.vendor.name} • ` : ''}{spool.filament.material}
          {typeof spool.remaining_weight === 'number' ? ` • ${Math.round(spool.remaining_weight)}g` : ''}
        </p>
      </div>
      <span className="text-xs text-muted-foreground">
        #{spool.id}
      </span>
      {assignedSpool?.id === spool.id && (
        <Badge variant="outline" className="ml-1">Current</Badge>
      )}
    </CommandItem>
  );

  const handleUnassign = (e: React.MouseEvent | React.KeyboardEvent) => {
    e.stopPropagation(); // Prevent opening the dialog
    if (assignedSpool && onUnassign) {
      onUnassign(assignedSpool.id);
    }
  };

  const handleUnassignKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleUnassign(e);
    }
  };

  const externalLabel = tray.slot_name?.trim() || 'External';
  const trayLabel = tray.is_external ? externalLabel : `Tray ${tray.tray_number}`;
  const lastDriedLabel = assignedSpool ? formatDriedAgo(parseLastDried(assignedSpool)) : null;
  const savedBambuProfileId = assignedSpool
    ? parseExtraValue(assignedSpool.filament.extra?.['bambu_profile_id']).trim()
    : '';
  const showBambuProfilePicker = Boolean(assignedSpool && onSyncToPrinter && printerBrand === 'bambu_lab');

  const loadBambuProfiles = async (forceRefresh = false) => {
    const targetDeviceId = printerDeviceId;
    const cacheKey = targetDeviceId || '_default';
    if (!forceRefresh) {
      const cached = bambuProfileCache.get(cacheKey);
      if (cached && Date.now() - cached.fetchedAt < BAMBU_PROFILE_CACHE_TTL_MS) {
        setBambuProfiles(cached.profiles);
        return;
      }
    }

    profileFetchAbortRef.current?.abort();
    const controller = new AbortController();
    profileFetchAbortRef.current = controller;
    const seq = ++profileFetchSeqRef.current;

    setLoadingProfiles(true);
    try {
      const qs = targetDeviceId ? `?deviceId=${encodeURIComponent(targetDeviceId)}` : '';
      const res = await fetch(`/api/printers/bambu-profiles${qs}`, { signal: controller.signal });
      if (
        !isMountedRef.current ||
        seq !== profileFetchSeqRef.current ||
        printerDeviceIdRef.current !== targetDeviceId
      ) {
        return;
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        if (!isMountedRef.current || seq !== profileFetchSeqRef.current) return;
        toast.error(errData.error || 'Could not load Bambu filament profiles');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (
        !isMountedRef.current ||
        seq !== profileFetchSeqRef.current ||
        printerDeviceIdRef.current !== targetDeviceId
      ) {
        return;
      }
      const list = (data.profiles || []) as BambuFilamentProfile[];
      if (data.source === 'printer') {
        bambuProfileCache.set(cacheKey, { profiles: list, fetchedAt: Date.now() });
      }
      setBambuProfiles(list);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      if (!isMountedRef.current || seq !== profileFetchSeqRef.current) return;
      toast.error('Could not load Bambu filament profiles');
    } finally {
      if (profileFetchAbortRef.current === controller) {
        profileFetchAbortRef.current = null;
      }
      if (isMountedRef.current && seq === profileFetchSeqRef.current) {
        setLoadingProfiles(false);
      }
    }
  };

  const toggleProfilePicker = () => {
    if (profilePickerOpen) {
      profileFetchSeqRef.current += 1;
      profileFetchAbortRef.current?.abort();
      profileFetchAbortRef.current = null;
      setLoadingProfiles(false);
      setProfilePickerOpen(false);
      return;
    }
    setProfilePickerOpen(true);
    void loadBambuProfiles(false);
  };

  const handleSyncToPrinter = async () => {
    if (!assignedSpool || !onSyncToPrinter) return;
    setSyncingPrinter(true);
    try {
      const options: SyncToPrinterOptions | undefined = selectedProfile
        ? {
            profileOverride: {
              id: selectedProfile.id,
              type: selectedProfile.type || undefined,
              minTemp: selectedProfile.minTemp,
              maxTemp: selectedProfile.maxTemp,
            },
            saveProfile: saveSelectedProfile,
          }
        : clearingSavedProfile
          ? { clearProfile: true }
          : undefined;
      const ok = await onSyncToPrinter(assignedSpool.id, options);
      if (ok) {
        if (selectedProfile && saveSelectedProfile) {
          setSelectedProfile(null);
          setProfilePickerOpen(false);
        } else if (clearingSavedProfile) {
          setClearingSavedProfile(false);
          setProfilePickerOpen(false);
        }
      }
    } finally {
      setSyncingPrinter(false);
    }
  };

  const handleMarkDried = async () => {
    if (!assignedSpool || !onMarkDried) return;
    setMarkingDried(true);
    try {
      await onMarkDried(assignedSpool.id);
    } finally {
      setMarkingDried(false);
    }
  };

  const handleWeighSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assignedSpool || !onWeighSpool) return;
    const gross = Number(weighInput.replace(',', '.'));
    if (!Number.isFinite(gross) || gross < 0) {
      toast.error('Enter a valid scale weight in grams');
      return;
    }
    setWeighing(true);
    try {
      const ok = await onWeighSpool(assignedSpool.id, gross);
      if (ok) {
        setWeighOpen(false);
        setWeighInput('');
      }
    } finally {
      setWeighing(false);
    }
  };

  const handleApplyEstimate = async () => {
    if (!assignedSpool || !onApplyAmsEstimate || !tray.tray_uuid) return;
    setApplyingEstimate(true);
    try {
      await onApplyAmsEstimate(tray.unique_id || tray.entity_id, tray.tray_uuid, assignedSpool.id);
    } finally {
      setApplyingEstimate(false);
    }
  };

  const canApplyAmsEstimate = Boolean(
    assignedSpool &&
    !assignedSpool.archived &&
    tray.remaining_weight_g !== undefined &&
    tray.tray_uuid &&
    onApplyAmsEstimate
  );

  // Check if any enabled filters have values to show
  const hasFilterOptions = enabledFields.some(f => f.values.length > 0);

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (next) setOpen(true);
        else if (!creatingFromTag && !creatingFromTagRef.current) close();
      }}
    >
      {/* h-full on both: the grid stretches this wrapper to the row's tallest
          card, and the button fills it, so every card in a row is one height. */}
      <div className="relative h-full">
      <DialogTrigger asChild>
        <button
          className={`@container relative flex h-full w-full flex-col rounded-lg border-2 p-3 transition-colors hover:border-primary hover:bg-accent text-left ${
            runoutWarning
              ? 'border-destructive/70 bg-destructive/5'
              : 'border-border'
          }`}
        >
          {/* Header row: tray label, with any status badge beside it rather
              than in a row of its own, which would make this card taller than
              the rest. The unassign control overlays the right end. */}
          <div className="flex h-5 w-full min-w-0 items-center gap-1.5 mb-2 pr-6">
            <span className="shrink-0 text-[10px] font-medium text-muted-foreground uppercase tracking-wide">
              {trayLabel}
            </span>
            {runoutWarning && assignedSpool ? (
              <span
                className="flex min-w-0 items-center gap-1 px-1.5 py-px rounded bg-red-100 dark:bg-red-900/30 border border-red-300 dark:border-red-700"
                title={
                  runoutWarning.reason === 'insufficient_for_print'
                    ? `Low for print: ${runoutWarning.remainingGrams}g left${runoutWarning.backupGrams > 0 ? ` (+${runoutWarning.backupGrams}g backup)` : ''}, needs ${runoutWarning.neededGrams}g`
                    : `Low filament: ${runoutWarning.remainingGrams}g left${runoutWarning.backupGrams > 0 ? ` (+${runoutWarning.backupGrams}g backup)` : ''} (minimum ${runoutWarning.neededGrams}g)`
                }
              >
                <span aria-hidden className="text-red-600 dark:text-red-400 text-[10px]">!</span>
                <span className="sr-only">Low filament for print</span>
                <span aria-hidden className="hidden @[11rem]:inline text-[10px] font-medium text-red-700 dark:text-red-300 truncate">
                  Low for print
                </span>
              </span>
            ) : mismatch && assignedSpool ? (
              <span
                className="flex min-w-0 items-center gap-1 px-1.5 py-px rounded bg-amber-100 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-700"
                title={`RFID: ${mismatch.printerReports.color} (${mismatch.printerReports.material}) | Assigned: ${mismatch.spoolmanHas.color} (${mismatch.spoolmanHas.material})`}
              >
                <span aria-hidden className="text-amber-600 dark:text-amber-400 text-[10px]">⚠️</span>
                <span className="sr-only">Possible wrong spool</span>
                {/* Only on a card wide enough for it beside the tray label; a narrow one shows the icon alone */}
                <span aria-hidden className="hidden @[11rem]:inline text-[10px] font-medium text-amber-700 dark:text-amber-300 truncate">
                  Wrong spool?
                </span>
              </span>
            ) : moistureWarning && assignedSpool ? (
              <span
                className="flex min-w-0 items-center gap-1 px-1.5 py-px rounded bg-amber-100 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-700"
                title={`High humidity for ${moistureWarning.material} (max ${moistureWarning.maxHumidityPercent}%)`}
              >
                <Droplets className="h-2.5 w-2.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <span className="sr-only">High humidity for {moistureWarning.material}</span>
                <span aria-hidden className="hidden @[11rem]:inline text-[10px] font-medium text-amber-700 dark:text-amber-300 truncate">
                  Humid
                </span>
              </span>
            ) : null}
          </div>

          {assignedSpool ? (
            spoolDetails(assignedSpool)
          ) : (
            /* Empty tray: an invisible filled card underneath sets the height, so
               an empty slot is exactly as tall as a filled one. */
            <div className="grid flex-1">
              <div aria-hidden className="invisible flex flex-col [grid-area:1/1]">
                {spoolDetails(PLACEHOLDER_SPOOL)}
              </div>
              <div className="flex flex-col items-center justify-center [grid-area:1/1]">
                <div
                  className="h-8 w-8 rounded-full border-2 border-dashed border-muted-foreground/30 mb-2"
                />
                <p className="text-xs text-muted-foreground">
                  No spool assigned
                </p>
                <p className="text-[10px] text-blue-500 dark:text-blue-400 mt-1">
                  Click to assign
                </p>
              </div>
            </div>
          )}
        </button>
      </DialogTrigger>
      {/* Unassign control — a separately-focusable overlay rendered as a
          sibling of the trigger button (not nested inside it, which would be
          invalid DOM). Keyboard-accessible via role/tabIndex/onKeyDown. */}
      {assignedSpool && onUnassign && (
        <span
          role="button"
          tabIndex={0}
          aria-label="Unassign spool"
          onClick={handleUnassign}
          onKeyDown={handleUnassignKeyDown}
          className="absolute top-3 right-3 z-10 h-5 w-5 flex items-center justify-center rounded-full text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring transition-colors cursor-pointer text-xs"
          title="Unassign spool"
        >
          ✕
        </span>
      )}
      </div>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        showCloseButton={!creatingFromTag}
        onOpenAutoFocus={(e) => {
          if (confirming || !searchInputRef.current) return;
          e.preventDefault();
          searchInputRef.current.focus();
        }}
        onEscapeKeyDown={(e) => {
          if (creatingFromTag || creatingFromTagRef.current) e.preventDefault();
        }}
        onPointerDownOutside={(e) => {
          if (creatingFromTag || creatingFromTagRef.current) e.preventDefault();
        }}
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <DialogTitle>
              Assign Spool to {tray.is_external ? (tray.slot_name?.trim() || 'External Slot') : `Tray ${tray.tray_number}`}
            </DialogTitle>
            {onReadRfid && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs shrink-0"
                disabled={readingRfid}
                onClick={async () => {
                  if (readingRfid) return;
                  setReadingRfid(true);
                  try {
                    await onReadRfid();
                  } finally {
                    if (isMountedRef.current) setReadingRfid(false);
                  }
                }}
                title="Tell the Bambu AMS to re-scan the RFID tag on this tray"
              >
                {readingRfid ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                Re-read RFID
              </Button>
            )}
          </div>
          <DialogDescription>
            {suggested.size > 0
              ? 'SpoolmanSync doesn\'t know the Bambu spool in this tray yet. The spools that match it are listed first.'
              : 'Search and select a spool from your Spoolman inventory.'}
          </DialogDescription>
        </DialogHeader>

        {/* Currently assigned spool actions (Weigh, AMS estimate, Mark dried, Sync to printer, Bambu profile picker) */}
        {assignedSpool && (onSyncToPrinter || onMarkDried || onWeighSpool || canApplyAmsEstimate) && (
          <div className="min-w-0 space-y-2 rounded-lg border bg-muted/40 px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <SpoolColorSwatch filament={assignedSpool.filament} size="h-4 w-4" />
                <span className="font-medium truncate">
                  #{assignedSpool.id} {assignedSpool.filament.name || assignedSpool.filament.material}
                </span>
                {lastDriedLabel && (
                  <Badge variant="outline" className="text-[10px] font-normal py-0 shrink-0">
                    {lastDriedLabel}
                  </Badge>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                {onWeighSpool && (
                  <Button
                    type="button"
                    variant={weighOpen ? 'secondary' : 'outline'}
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => setWeighOpen((prev) => !prev)}
                    title="Update remaining weight from a gross scale reading"
                  >
                    <Scale className="h-3 w-3" />
                    Weigh
                  </Button>
                )}
                {canApplyAmsEstimate && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={handleApplyEstimate}
                    disabled={applyingEstimate}
                    title="Set this spool's remaining weight in Spoolman to the Bambu AMS estimate"
                    aria-label={`Use AMS estimate (${Math.round(tray.remaining_weight_g!)}g) for spool #${assignedSpool.id}`}
                  >
                    {applyingEstimate ? <Loader2 className="h-3 w-3 animate-spin" /> : <Scale className="h-3 w-3" />}
                    Use AMS est. ({Math.round(tray.remaining_weight_g!)}g)
                  </Button>
                )}
                {onMarkDried && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={handleMarkDried}
                    disabled={markingDried}
                  >
                    {markingDried ? <Loader2 className="h-3 w-3 animate-spin" /> : <Flame className="h-3 w-3" />}
                    Mark dried
                  </Button>
                )}
                {onSyncToPrinter && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={handleSyncToPrinter}
                    disabled={syncingPrinter}
                    title={
                      printerBrand === 'creality'
                        ? 'Push material, name, vendor, color, and nozzle temps to this CFS slot'
                        : 'Push material, color, and nozzle temps to this Bambu tray'
                    }
                  >
                    {syncingPrinter ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />}
                    Sync to printer
                  </Button>
                )}
              </div>
            </div>

            {weighOpen && onWeighSpool && (
              <form onSubmit={handleWeighSubmit} className="pt-1.5 border-t border-border/60 space-y-1.5">
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    min={0}
                    max={50000}
                    step="0.1"
                    value={weighInput}
                    onChange={(e) => setWeighInput(e.target.value)}
                    placeholder="Gross weight (g)"
                    className="h-7 min-w-0 flex-1 text-xs"
                    autoFocus
                  />
                  <Button type="submit" size="sm" className="h-7 px-2.5 text-xs" disabled={weighing || !weighInput.trim()}>
                    {weighing ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Save'}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => {
                      setWeighOpen(false);
                      setWeighInput('');
                    }}
                  >
                    Cancel
                  </Button>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {typeof (assignedSpool.spool_weight ?? assignedSpool.filament.spool_weight) === 'number'
                    ? `Spoolman subtracts the ${assignedSpool.spool_weight ?? assignedSpool.filament.spool_weight}g empty spool weight automatically.`
                    : 'Enter total weight (spool + filament). Spoolman subtracts the empty spool weight configured for this spool.'}
                </p>
              </form>
            )}

            {showBambuProfilePicker && (
              <div className="pt-1.5 border-t border-border/60 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 break-words text-muted-foreground">
                    Bambu profile:{' '}
                    <span className="font-medium text-foreground">
                      {selectedProfile
                        ? `${selectedProfile.name} (${selectedProfile.id})`
                        : clearingSavedProfile
                          ? `Auto (Generic ${assignedSpool.filament.material || 'PLA'})`
                          : savedBambuProfileId
                            ? savedBambuProfileId
                            : `Auto (Generic ${assignedSpool.filament.material || 'PLA'})`}
                    </span>
                  </span>
                  <div className="flex items-center gap-1">
                    {profilePickerOpen && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-1.5 text-xs"
                        onClick={() => void loadBambuProfiles(true)}
                        disabled={loadingProfiles}
                        title="Refresh profiles from printer"
                        aria-label="Refresh Bambu filament profiles"
                      >
                        <RefreshCw className={`h-3 w-3 ${loadingProfiles ? 'animate-spin' : ''}`} />
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      onClick={toggleProfilePicker}
                    >
                      {profilePickerOpen ? 'Hide profiles' : 'Choose profile'}
                      <ChevronDown className={`h-3 w-3 transition-transform ${profilePickerOpen ? 'rotate-180' : ''}`} />
                    </Button>
                  </div>
                </div>

                {clearingSavedProfile && (
                  <p className="text-[11px] text-muted-foreground">
                    Saved profile will be cleared when you click Sync to printer.
                  </p>
                )}

                {selectedProfile && (
                  <div className="flex items-center space-x-2">
                    <Checkbox
                      id={`save-bambu-profile-${assignedSpool.id}`}
                      checked={saveSelectedProfile}
                      onCheckedChange={(checked) => setSaveSelectedProfile(checked === true)}
                    />
                    <Label htmlFor={`save-bambu-profile-${assignedSpool.id}`} className="cursor-pointer text-xs text-muted-foreground">
                      Save profile to filament in Spoolman for future assigns
                    </Label>
                  </div>
                )}

                {profilePickerOpen && (
                  <div className="rounded-md border bg-background">
                    {loadingProfiles ? (
                      <div className="flex items-center justify-center gap-2 py-4 text-muted-foreground">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Loading profiles from printer...
                      </div>
                    ) : (
                      <Command>
                        <CommandInput placeholder="Search Bambu profiles by name, brand, or ID..." className="h-8 text-xs" />
                        <CommandList className="max-h-40">
                          <CommandEmpty>No matching profiles.</CommandEmpty>
                          <CommandGroup>
                            <CommandItem
                              value="auto generic default"
                              onSelect={() => {
                                setSelectedProfile(null);
                                setClearingSavedProfile(Boolean(savedBambuProfileId));
                                setProfilePickerOpen(false);
                              }}
                              className="text-xs"
                            >
                              Auto (Generic {assignedSpool.filament.material || 'PLA'})
                            </CommandItem>
                            {bambuProfiles.map((p) => (
                              <CommandItem
                                key={p.id}
                                value={`${p.name} ${p.vendor} ${p.type} ${p.id}`}
                                onSelect={() => {
                                  setSelectedProfile(p);
                                  setClearingSavedProfile(false);
                                  setProfilePickerOpen(false);
                                }}
                                className="flex items-center justify-between gap-2 text-xs"
                              >
                                <span className="truncate">
                                  {p.name}
                                  {p.minTemp && p.maxTemp ? ` (${p.minTemp}-${p.maxTemp}°C)` : ''}
                                </span>
                                <span className="text-[10px] font-mono text-muted-foreground shrink-0">{p.id}</span>
                              </CommandItem>
                            ))}
                          </CommandGroup>
                        </CommandList>
                      </Command>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Runout warning in dialog */}
        {runoutWarning && (
          <div className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 p-3 text-xs text-red-700 dark:text-red-300">
            <strong>Low filament for print:</strong>{' '}
            {runoutWarning.reason === 'insufficient_for_print'
              ? `${runoutWarning.remainingGrams}g left${runoutWarning.backupGrams > 0 ? ` (+${runoutWarning.backupGrams}g backup)` : ''}, needs ${runoutWarning.neededGrams}g.${runoutWarning.backupGrams === 0 ? ' No matching backup spool loaded.' : ''}`
              : `${runoutWarning.remainingGrams}g left${runoutWarning.backupGrams > 0 ? ` (+${runoutWarning.backupGrams}g backup)` : ''} (minimum ${runoutWarning.neededGrams}g).${runoutWarning.backupGrams === 0 ? ' No matching backup spool loaded.' : ''}`}
          </div>
        )}

        {/* Mismatch warning in dialog */}
        {mismatch && (
          <div className="rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 p-3 text-sm">
            <div className="flex items-start gap-2">
              <span className="text-amber-500 mt-0.5">⚠️</span>
              <div className="space-y-1.5">
                <p className="font-medium text-amber-700 dark:text-amber-300">
                  Possible wrong spool assigned
                </p>
                <div className="text-xs text-amber-600 dark:text-amber-400 space-y-0.5">
                  <p>
                    <span className="opacity-70">RFID reports:</span>{' '}
                    {mismatch.printerReports.material || 'unknown material'}
                    {mismatch.printerReports.color && (
                      <span className="inline-flex items-center gap-1 ml-1">
                        <span
                          className="inline-block w-3 h-3 rounded-full border border-amber-400"
                          style={{ backgroundColor: mismatch.printerReports.color }}
                        />
                        <span className="opacity-70">{mismatch.printerReports.color}</span>
                      </span>
                    )}
                  </p>
                  <p>
                    <span className="opacity-70">Assigned spool:</span>{' '}
                    {mismatch.spoolmanHas.material}
                    <span className="inline-flex items-center gap-1 ml-1">
                      <span
                        className="inline-block w-3 h-3 rounded-full border border-amber-400"
                        style={{ backgroundColor: mismatch.spoolmanHas.color }}
                      />
                      <span className="opacity-70">{mismatch.spoolmanHas.color}</span>
                    </span>
                  </p>
                </div>
                <p className="text-xs text-muted-foreground">
                  Select the correct spool below.
                </p>
              </div>
            </div>
          </div>
        )}

        {confirming ? (
          <div className="space-y-4 rounded-lg border p-4">
            <div className="flex items-center gap-3">
              <SpoolColorSwatch filament={confirming.filament} size="h-6 w-6" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium truncate">
                  {confirming.filament.name || confirming.filament.material}
                </p>
                <p className="text-xs text-muted-foreground">
                  {confirming.filament.vendor?.name ? `${confirming.filament.vendor.name} • ` : ''}{confirming.filament.material} • #{confirming.id}
                </p>
              </div>
            </div>
            <p className="text-sm">
              Save this tray&apos;s RFID serial to spool #{confirming.id} now? It is then assigned automatically
              whenever it&apos;s loaded.
              {!neverAutoLearnSerial && " Otherwise the serial is saved after the spool's first print."}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={() => setConfirming(null)}>
                Back
              </Button>
              <Button variant="outline" onClick={() => pick(confirming.id)}>
                Assign only
              </Button>
              <Button onClick={() => pick(confirming.id, true)}>
                Assign and save serial
              </Button>
            </div>
          </div>
        ) : (
          <Command className="min-w-0 rounded-lg border shadow-md">
            {/* Filter bar with sort */}
            {hasFilterOptions ? (
              <SpoolFilterBar
                filters={filters}
                onFilterChange={handleFilterChange}
                onClearAll={handleClearAll}
                fields={enabledFields}
                extra={
                  <Select value={sortBy} onValueChange={(v) => setSortBy(v as SortBy)}>
                    <SelectTrigger className="h-8 w-[140px] text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="id">Sort: ID</SelectItem>
                      <SelectItem value="name">Sort: Name</SelectItem>
                      <SelectItem value="material">Sort: Material</SelectItem>
                      <SelectItem value="vendor">Sort: Vendor</SelectItem>
                    </SelectContent>
                  </Select>
                }
              />
            ) : (
              <div className="flex items-center justify-end border-b p-2">
                <Select value={sortBy} onValueChange={(v) => setSortBy(v as SortBy)}>
                  <SelectTrigger className="h-8 w-[140px] text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="id">Sort: ID</SelectItem>
                    <SelectItem value="name">Sort: Name</SelectItem>
                    <SelectItem value="material">Sort: Material</SelectItem>
                    <SelectItem value="vendor">Sort: Vendor</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
            <CommandInput ref={searchInputRef} placeholder="Search spools by name, vendor, material, ID, or any field..." />
            <CommandList className="max-h-[300px]">
              <CommandEmpty>No spools found matching your filters.</CommandEmpty>
              {suggestedSpools.length > 0 && (
                <CommandGroup heading={`Likely matches (${suggestedSpools.length})`}>
                  {suggestedSpools.map(spool => spoolItem(spool, () => setConfirming(spool)))}
                </CommandGroup>
              )}
              <CommandGroup heading={`${suggestedSpools.length > 0 ? 'Other Spools' : 'Available Spools'} (${otherSpools.length})`}>
                {otherSpools.map(spool => spoolItem(spool, () => pick(spool.id)))}
              </CommandGroup>
            </CommandList>
          </Command>
        )}
        {tap.state.step === 'filament' && (
          <div className="flex items-start gap-2 rounded-lg border p-3 text-sm">
            <Tag className="h-4 w-4 mt-0.5 shrink-0 text-muted-foreground" />
            <p className="flex-1">
              Tag linked to filament {tap.state.filamentName ? `"${tap.state.filamentName}"` : `#${tap.state.filamentId}`}. Pick one of its spools above.
            </p>
            <button
              type="button"
              onClick={tap.cancel}
              className="shrink-0 text-xs text-muted-foreground hover:text-foreground hover:underline"
            >
              Show all
            </button>
          </div>
        )}
        {tap.state.step === 'unlinked' && (
          <div className="space-y-2 rounded-lg border p-3 text-sm">
            {tap.state.decoded && tap.state.openPrintTagPayloadB64 && tap.state.decoded.material_class === 'FFF' && (
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b">
                <div className="min-w-0">
                  <p className="font-medium text-xs">OpenPrintTag detected</p>
                  <p className="text-xs text-muted-foreground truncate">
                    {formatDecodedTagSummary(tap.state.decoded)}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-xs shrink-0"
                  disabled={creatingFromTag}
                  onClick={async () => {
                    if (creatingFromTagRef.current) return;
                    if (tap.state.step !== 'unlinked' || !tap.state.openPrintTagPayloadB64) return;
                    creatingFromTagRef.current = true;
                    setCreatingFromTag(true);
                    try {
                      const result = await scanOpenPrintTag(tap.state.uid, tap.state.openPrintTagPayloadB64, true);
                      if (result.scan?.matched_spool_id) {
                        toast.success(
                          result.scan.created === false
                            ? `Matched spool #${result.scan.matched_spool_id}`
                            : `Created spool #${result.scan.matched_spool_id} in Spoolman`
                        );
                        if (openRef.current) {
                          onAssign(result.scan.matched_spool_id);
                          close();
                        }
                      } else {
                        toast.error(result.error || 'Could not create spool from OpenPrintTag');
                      }
                    } finally {
                      creatingFromTagRef.current = false;
                      setCreatingFromTag(false);
                    }
                  }}
                >
                  {creatingFromTag ? <Loader2 className="h-3 w-3 animate-spin" /> : <PlusCircle className="h-3 w-3" />}
                  Create and assign
                </Button>
              </div>
            )}
            <div className="flex items-start gap-2">
              <Link2 className="h-4 w-4 mt-0.5 shrink-0 text-muted-foreground" />
              <p className="flex-1">
                Spoolman does not know this tag yet. Pick its spool above to link it.
              </p>
              <button
                type="button"
                onClick={tap.cancel}
                disabled={creatingFromTag}
                className="shrink-0 text-xs text-muted-foreground hover:text-foreground hover:underline disabled:opacity-50"
              >
                Don&apos;t link
              </button>
            </div>
          </div>
        )}
        {tap.state.step === 'error' && (
          <p className="text-sm text-destructive">{tap.state.message}</p>
        )}
        {tap.state.step === 'reading' && tap.state.hint && (
          <p className="text-sm text-muted-foreground">{tap.state.hint}</p>
        )}
        <div className="flex items-center gap-2">
          {canTap && (
            <Button variant="ghost" size="sm" onClick={tap.start} disabled={reading || creatingFromTag} className="text-muted-foreground">
              {reading ? <Loader2 className="animate-spin" /> : <Nfc />}
              {tap.state.step === 'reading' ? 'Waiting for a tag...'
                : tap.state.step === 'looking-up' ? 'Looking it up...'
                : 'Read NFC tag'}
            </Button>
          )}
          <Button variant="ghost" onClick={close} disabled={creatingFromTag} className="ml-auto">
            Cancel
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
