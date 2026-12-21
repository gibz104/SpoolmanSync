'use client';

import { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { Nav } from '@/components/nav';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge } from '@/components/ui/badge';
import { toast } from 'sonner';
import { AddPrinterDialog } from '@/components/add-printer-dialog';
import { LabelWithHint } from '@/components/label-with-hint';
import type { AlertConfig, ActiveAlert, AvailableGroup } from '@/lib/alerts';
import type { NotificationConfig, WebhookFormat } from '@/lib/notifications';
import type { RunoutGuardConfig } from '@/lib/runout-guard';
import type { MoistureAlertConfig, ActiveHumidityAlert } from '@/lib/moisture';
import type { HASensorOption } from '@/lib/api/homeassistant';
import { copyText } from '@/lib/clipboard';

interface FilterField {
  key: string;
  name: string;
  values: string[];
  builtIn: boolean;
}

interface AdminCredentials {
  username: string;
  hasPassword: boolean;
}

interface Settings {
  embeddedMode: boolean;
  addonMode?: boolean;
  directAccessPort?: number;
  homeassistant: {
    url: string;
    connected: boolean;
    adminCredentials?: AdminCredentials | null;
    error?: string;
  } | null;
  spoolman: { url: string; connected: boolean } | null;
  qrBaseUrl?: string;
  showSpoolLocation?: boolean;
  neverAutoClearTray?: boolean;
  neverAutoClearPrinters?: string[];
  emptyTrayDebounceSeconds?: number;
  ignoreColorMismatch?: boolean;
  suggestSpoolsForSerial?: boolean;
  autoCreateRfidSpools?: boolean;
  neverAutoLearnSerial?: boolean;
  bambuFilamentWriteback?: boolean;
  crealityFilamentWriteback?: boolean;
  syncSpoolmanLocation?: boolean;
  unassignedSpoolLocation?: string;
  locationGranularity?: 'tray' | 'ams';
  publishHaTraySensors?: boolean;
  publishedHaTraySensors?: string[];
  webhookConfigured?: boolean;
  hasWebhookSecret?: boolean;
  webhookTokenRotated?: boolean;
}

interface ConfigEntry {
  entry_id: string;
  domain: string;
  title: string;
  state: string;
}

interface VirtualPrinterSlot {
  id: string;
  number: number;
}

interface VirtualPrinter {
  id: string;
  name: string;
  slots: VirtualPrinterSlot[];
  humidityEntityId?: string;
  temperatureEntityId?: string;
  isDryer?: boolean;
}

interface MaskedNotificationConfigResponse {
  haPersistent?: boolean;
  haNotifyTargets?: string[];
  webhookFormat?: WebhookFormat;
  webhookUrl?: string;
  webhookUrlMasked?: string;
  hasWebhookUrl?: boolean;
}

function coerceClampedInt(raw: string, min: number, max: number, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function SettingsContent() {
  const searchParams = useSearchParams();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loading, setLoading] = useState(true);

  // Form states
  const [haUrl, setHaUrl] = useState('');
  const [spoolmanUrl, setSpoolmanUrl] = useState('');
  const [saving, setSaving] = useState<'ha' | 'spoolman' | null>(null);
  const [connecting, setConnecting] = useState(false);

  // Printer states
  const [printers, setPrinters] = useState<ConfigEntry[]>([]);
  const [hiddenPrinters, setHiddenPrinters] = useState<ConfigEntry[]>([]);
  const [printersLoaded, setPrintersLoaded] = useState(false);
  const [printersPartial, setPrintersPartial] = useState(false);
  const [printersError, setPrintersError] = useState<string | null>(null);
  const [retryingPrinters, setRetryingPrinters] = useState(false);
  const printersFetchSeqRef = useRef(0);
  const printerMutatingRef = useRef(false);
  const sensorRefreshTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const mountedRef = useRef(true);
  const [addPrinterOpen, setAddPrinterOpen] = useState(false);
  const [removingPrinter, setRemovingPrinter] = useState<string | null>(null);
  const [readdingPrinter, setReaddingPrinter] = useState<string | null>(null);
  const [regeneratingToken, setRegeneratingToken] = useState(false);

  // Admin credentials state (embedded mode)
  // Password is no longer returned on load; it is fetched on demand via the reveal endpoint.
  const [revealedPassword, setRevealedPassword] = useState<string | null>(null);
  const [revealingPassword, setRevealingPassword] = useState(false);

  // Reconnect form state (embedded mode, broken connection)
  const [reconnectUsername, setReconnectUsername] = useState('admin');
  const [reconnectPassword, setReconnectPassword] = useState('');
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectError, setReconnectError] = useState('');

  // Filter configuration states
  const [filterFields, setFilterFields] = useState<FilterField[]>([]);
  const [enabledFilters, setEnabledFilters] = useState<string[]>([]);
  const [savingFilters, setSavingFilters] = useState(false);

  // Dashboard display settings
  const [showSpoolLocation, setShowSpoolLocation] = useState(false);

  // Sync behavior settings
  const [neverAutoClearTray, setNeverAutoClearTray] = useState(false);
  const [neverAutoClearPrinters, setNeverAutoClearPrinters] = useState<string[]>([]);
  const [savingAutoClearPrinters, setSavingAutoClearPrinters] = useState(false);
  const [emptyTrayDebounceSeconds, setEmptyTrayDebounceSeconds] = useState(0);
  const [savingEmptyTrayDebounce, setSavingEmptyTrayDebounce] = useState(false);
  const settingsFetchSeqRef = useRef(0);
  const settingsMutationEpochRef = useRef(0);
  const activeSettingsMutationsRef = useRef(0);
  const [ignoreColorMismatch, setIgnoreColorMismatch] = useState(false);
  const [suggestSpoolsForSerial, setSuggestSpoolsForSerial] = useState(false);
  const [autoCreateRfidSpools, setAutoCreateRfidSpools] = useState(false);
  const [savingAutoCreateRfidSpools, setSavingAutoCreateRfidSpools] = useState(false);
  const [neverAutoLearnSerial, setNeverAutoLearnSerial] = useState(false);
  const [bambuFilamentWriteback, setBambuFilamentWriteback] = useState(false);
  const [crealityFilamentWriteback, setCrealityFilamentWriteback] = useState(false);
  const [syncSpoolmanLocation, setSyncSpoolmanLocation] = useState(false);
  const [locationGranularity, setLocationGranularity] = useState<'tray' | 'ams'>('tray');
  // Optional "holding pen" for unassigned spools. Empty = clear the location
  // (the original behavior). Only has any effect while location sync is on.
  const [unassignedSpoolLocation, setUnassignedSpoolLocation] = useState('');
  const [savedUnassignedLocation, setSavedUnassignedLocation] = useState('');
  const seededUnassignedLocation = useRef(false);
  const [publishHaTraySensors, setPublishHaTraySensors] = useState(false);
  const [publishedHaTraySensors, setPublishedHaTraySensors] = useState<string[]>([]);
  const [savingPublishHaTraySensors, setSavingPublishHaTraySensors] = useState(false);
  const [syncingHaTraySensors, setSyncingHaTraySensors] = useState(false);

  // QR base URL state
  const [qrBaseUrl, setQrBaseUrl] = useState('');
  const [savingQrUrl, setSavingQrUrl] = useState(false);

  // Alert configuration states
  const [alertConfig, setAlertConfig] = useState<AlertConfig>({
    enabled: false,
    thresholdType: 'percentage',
    thresholdValue: 10,
    groupingStrategy: 'material',
  });
  const [activeAlerts, setActiveAlerts] = useState<ActiveAlert[]>([]);
  const [availableGroups, setAvailableGroups] = useState<AvailableGroup[]>([]);
  const [savingAlerts, setSavingAlerts] = useState(false);

  // Notification channels, Runout Guard, and Moisture Alerts
  const [notificationConfig, setNotificationConfig] = useState<Omit<NotificationConfig, 'webhookUrl'>>({
    haPersistent: true,
    haNotifyTargets: [],
    webhookFormat: 'auto',
  });
  const [hasWebhookUrl, setHasWebhookUrl] = useState(false);
  const [webhookUrlMasked, setWebhookUrlMasked] = useState('');
  const [webhookUrlInput, setWebhookUrlInput] = useState('');
  const [webhookUrlDirty, setWebhookUrlDirty] = useState(false);
  const [clearWebhookUrl, setClearWebhookUrl] = useState(false);
  const [haNotifyServices, setHaNotifyServices] = useState<string[]>([]);
  const [savingNotifications, setSavingNotifications] = useState(false);
  const [testingNotifications, setTestingNotifications] = useState(false);
  const [runoutConfig, setRunoutConfig] = useState<RunoutGuardConfig>({
    enabled: true,
    safetyMarginPercent: 5,
    crealityMinGrams: 50,
  });
  const [runoutMarginInput, setRunoutMarginInput] = useState('5');
  const [runoutCrealityFloorInput, setRunoutCrealityFloorInput] = useState('50');
  const [savingRunout, setSavingRunout] = useState(false);
  const [moistureConfig, setMoistureConfig] = useState<MoistureAlertConfig>({
    enabled: false,
    overrideMaxHumidity: null,
  });
  const [moistureOverrideInput, setMoistureOverrideInput] = useState('');
  const [humidityAlerts, setHumidityAlerts] = useState<ActiveHumidityAlert[]>([]);
  const [savingMoisture, setSavingMoisture] = useState(false);

  // Hydration guards so background polls (e.g. embedded HA startup) never wipe unsaved form edits.
  const seededHaUrl = useRef(false);
  const seededSpoolmanUrl = useRef(false);
  const seededQrBaseUrl = useRef(false);
  const seededNotifications = useRef(false);
  const seededRunout = useRef(false);
  const seededMoisture = useRef(false);
  const seededAlerts = useRef(false);

  // Virtual printers states
  const [virtualPrinters, setVirtualPrinters] = useState<VirtualPrinter[]>([]);
  const [haSensors, setHaSensors] = useState<{ humidity: HASensorOption[]; temperature: HASensorOption[] }>({
    humidity: [],
    temperature: [],
  });
  const [newVpName, setNewVpName] = useState('');
  const [newVpSlotCount, setNewVpSlotCount] = useState(1);
  const [newVpHumiditySensor, setNewVpHumiditySensor] = useState('');
  const [newVpTempSensor, setNewVpTempSensor] = useState('');
  const [newVpIsDryer, setNewVpIsDryer] = useState(false);
  const [existingLocations, setExistingLocations] = useState<string[]>([]);
  const [creatingVp, setCreatingVp] = useState(false);
  const [mutatingVp, setMutatingVp] = useState<string | null>(null);
  const [editingVpName, setEditingVpName] = useState<Record<string, string>>({});

  useEffect(() => {
    mountedRef.current = true;
    const timers = sensorRefreshTimersRef.current;
    return () => {
      mountedRef.current = false;
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
    };
  }, []);

  useEffect(() => {
    fetchSettings();
    fetchVirtualPrinters();
    fetchExistingLocations();

    // Handle OAuth callback messages
    const success = searchParams.get('success');
    const error = searchParams.get('error');

    if (success === 'ha_connected') {
      toast.success('Home Assistant connected successfully');
      window.history.replaceState({}, '', '/settings');
    } else if (error) {
      const errorMessages: Record<string, string> = {
        missing_params: 'OAuth callback missing parameters',
        invalid_state: 'Invalid OAuth state - please try again',
        token_exchange_failed: 'Failed to exchange authorization code',
        oauth_failed: 'OAuth authentication failed',
        ha_unreachable: 'The SpoolmanSync container could not reach Home Assistant. Your browser reaching it is not enough - check Docker networking and firewall rules.',
      };
      toast.error(errorMessages[error] || 'Authentication failed');
      window.history.replaceState({}, '', '/settings');
    }
  }, [searchParams]);

  const haConnected = Boolean(settings?.homeassistant?.connected);
  const spoolmanConnected = Boolean(settings?.spoolman);
  const embeddedWaitingForHa = Boolean(settings?.embeddedMode && !settings?.homeassistant && !loading);

  const applyNotificationConfigResponse = (cfg: MaskedNotificationConfigResponse) => {
    setNotificationConfig({
      haPersistent: typeof cfg.haPersistent === 'boolean' ? cfg.haPersistent : true,
      haNotifyTargets: Array.isArray(cfg.haNotifyTargets) ? cfg.haNotifyTargets : [],
      webhookFormat: cfg.webhookFormat ?? 'auto',
    });
    const hasUrl = typeof cfg.hasWebhookUrl === 'boolean'
      ? cfg.hasWebhookUrl
      : Boolean(cfg.webhookUrlMasked || cfg.webhookUrl);
    setHasWebhookUrl(hasUrl);
    setWebhookUrlMasked(typeof cfg.webhookUrlMasked === 'string' ? cfg.webhookUrlMasked : '');
    setWebhookUrlInput('');
    setWebhookUrlDirty(false);
    setClearWebhookUrl(false);
  };

  // Fetch printers when HA is connected, and poll to stay in sync
  // with changes made directly in HA (e.g. printer added/removed in ha-bambulab)
  useEffect(() => {
    if (haConnected) {
      fetchPrinters();
      fetchVirtualPrinters();
      const interval = setInterval(fetchPrinters, 10000);
      return () => clearInterval(interval);
    }
  }, [haConnected]);

  // Fetch filter fields and alert config when Spoolman is connected
  useEffect(() => {
    if (spoolmanConnected) {
      fetchFilterFields();
      fetchAlertConfig();
    }
  }, [spoolmanConnected]);

  // Fetch notification channels + HA notify.* targets whenever HA or Spoolman connects
  useEffect(() => {
    if (!spoolmanConnected && !haConnected) return;
    let cancelled = false;
    fetch('/api/notifications')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        if (data.config && !seededNotifications.current) {
          seededNotifications.current = true;
          applyNotificationConfigResponse(data.config as MaskedNotificationConfigResponse);
        }
        if (Array.isArray(data.haNotifyServices)) setHaNotifyServices(data.haNotifyServices);
      })
      .catch(() => {
        // Silently fail
      });
    return () => { cancelled = true; };
  }, [spoolmanConnected, haConnected]);

  // Refresh the Spoolman location suggestions whenever this tab regains focus.
  // Locations are managed in Spoolman, out of band from this app - without this
  // the datalist stays frozen at whatever it was when the page mounted, so
  // locations added or removed in another tab never show up.
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') fetchExistingLocations();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  // Auto-refresh settings when in embedded mode and waiting for HA
  useEffect(() => {
    if (embeddedWaitingForHa) {
      const interval = setInterval(() => {
        fetchSettings();
      }, 3000); // Poll every 3 seconds
      return () => clearInterval(interval);
    }
  }, [embeddedWaitingForHa]);

  const runSettingsMutation = async <T,>(fn: () => Promise<T>): Promise<T> => {
    activeSettingsMutationsRef.current += 1;
    settingsMutationEpochRef.current += 1;
    try {
      return await fn();
    } finally {
      activeSettingsMutationsRef.current = Math.max(0, activeSettingsMutationsRef.current - 1);
      settingsMutationEpochRef.current += 1;
    }
  };

  const fetchSettings = async () => {
    const seq = ++settingsFetchSeqRef.current;
    const mutationEpoch = settingsMutationEpochRef.current;
    const hadActiveMutation = activeSettingsMutationsRef.current > 0;
    try {
      const res = await fetch('/api/settings');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Failed to load settings (HTTP ${res.status})`);
      }
      if (seq !== settingsFetchSeqRef.current) {
        return;
      }
      setSettings(data);

      if (data.homeassistant && !seededHaUrl.current) {
        seededHaUrl.current = true;
        setHaUrl(data.homeassistant.url);
      }
      if (data.spoolman && !seededSpoolmanUrl.current) {
        seededSpoolmanUrl.current = true;
        setSpoolmanUrl(data.spoolman.url);
      }
      if (data.qrBaseUrl !== undefined && !seededQrBaseUrl.current) {
        seededQrBaseUrl.current = true;
        setQrBaseUrl(data.qrBaseUrl);
      }
      // Drop stale preference snapshots if a user toggle/select mutation was
      // active or started while this background poll was in flight.
      const canHydratePreferences =
        !hadActiveMutation &&
        activeSettingsMutationsRef.current === 0 &&
        mutationEpoch === settingsMutationEpochRef.current;
      if (canHydratePreferences) {
        if (data.showSpoolLocation !== undefined) {
          setShowSpoolLocation(data.showSpoolLocation);
        }
        if (data.ignoreColorMismatch !== undefined) {
          setIgnoreColorMismatch(data.ignoreColorMismatch);
        }
        if (data.autoCreateRfidSpools !== undefined) {
          setAutoCreateRfidSpools(data.autoCreateRfidSpools);
        }
        if (data.suggestSpoolsForSerial !== undefined) {
          setSuggestSpoolsForSerial(data.suggestSpoolsForSerial);
        }
        if (data.neverAutoLearnSerial !== undefined) {
          setNeverAutoLearnSerial(data.neverAutoLearnSerial);
        }
        if (data.bambuFilamentWriteback !== undefined) {
          setBambuFilamentWriteback(data.bambuFilamentWriteback);
        }
        if (data.crealityFilamentWriteback !== undefined) {
          setCrealityFilamentWriteback(data.crealityFilamentWriteback);
        }
        if (data.neverAutoClearTray !== undefined) {
          setNeverAutoClearTray(data.neverAutoClearTray);
        }
        if (Array.isArray(data.neverAutoClearPrinters)) {
          setNeverAutoClearPrinters(data.neverAutoClearPrinters);
        }
        if (typeof data.emptyTrayDebounceSeconds === 'number') {
          setEmptyTrayDebounceSeconds(data.emptyTrayDebounceSeconds);
        }
        if (data.syncSpoolmanLocation !== undefined) {
          setSyncSpoolmanLocation(data.syncSpoolmanLocation);
        }
        if (data.locationGranularity === 'tray' || data.locationGranularity === 'ams') {
          setLocationGranularity(data.locationGranularity);
        }
        if (data.publishHaTraySensors !== undefined) {
          setPublishHaTraySensors(data.publishHaTraySensors);
        }
        if (Array.isArray(data.publishedHaTraySensors)) {
          setPublishedHaTraySensors(data.publishedHaTraySensors);
        }
      }
      // Seed once. fetchSettings() also runs on a 3s poll in embedded mode while
      // HA finishes onboarding, and this is a controlled input saved on blur —
      // re-seeding on every poll would wipe whatever is being typed before it
      // could ever be saved. Nothing else writes this value, and
      // saveUnassignedLocation() keeps both states current after a save.
      if (data.unassignedSpoolLocation !== undefined && !seededUnassignedLocation.current) {
        seededUnassignedLocation.current = true;
        setUnassignedSpoolLocation(data.unassignedSpoolLocation);
        setSavedUnassignedLocation(data.unassignedSpoolLocation);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load settings');
    } finally {
      setLoading(false);
    }
  };

  const fetchPrinters = async () => {
    const seq = ++printersFetchSeqRef.current;
    const mutationEpoch = settingsMutationEpochRef.current;
    const hadActiveMutation = activeSettingsMutationsRef.current > 0;
    try {
      const res = await fetch('/api/printers/setup');
      if (seq !== printersFetchSeqRef.current) return;
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (seq !== printersFetchSeqRef.current) return;
        const message =
          typeof data?.error === 'string' && data.error.trim()
            ? data.error.trim()
            : `Failed to load printers (HTTP ${res.status})`;
        setPrintersError(message);
        return;
      }
      const data = await res.json();
      if (seq !== printersFetchSeqRef.current) return;
      const completeList = Array.isArray(data.neverAutoClearPrinters);
      setPrinters(Array.isArray(data.entries) ? data.entries : []);
      setHiddenPrinters(Array.isArray(data.hiddenEntries) ? data.hiddenEntries : []);
      setPrintersLoaded(completeList);
      setPrintersPartial(!completeList);
      setPrintersError(null);
      // Sync any server-side pruning of deleted HA entries in never_auto_clear_printers
      // so the next checkbox toggle cannot resurrect a pruned dead entry_id.
      const canHydrateOptOuts =
        !hadActiveMutation &&
        activeSettingsMutationsRef.current === 0 &&
        mutationEpoch === settingsMutationEpochRef.current;
      if (canHydrateOptOuts && completeList) {
        setNeverAutoClearPrinters(data.neverAutoClearPrinters);
      }
    } catch (err) {
      if (seq !== printersFetchSeqRef.current) return;
      setPrintersError(err instanceof Error ? err.message : 'Failed to load printers');
    }
  };

  const schedulePublishedSensorsRefresh = () => {
    if (!publishHaTraySensors) return;
    for (const delayMs of [1000, 3000]) {
      const timer = setTimeout(() => {
        sensorRefreshTimersRef.current.delete(timer);
        if (!mountedRef.current) return;
        const mutationEpoch = settingsMutationEpochRef.current;
        const hadActiveMutation = activeSettingsMutationsRef.current > 0;
        fetch('/api/settings')
          .then((res) => (res.ok ? res.json() : null))
          .then((data) => {
            if (!mountedRef.current || !data || !Array.isArray(data.publishedHaTraySensors)) return;
            if (
              !hadActiveMutation &&
              activeSettingsMutationsRef.current === 0 &&
              mutationEpoch === settingsMutationEpochRef.current
            ) {
              setPublishedHaTraySensors(data.publishedHaTraySensors);
            }
          })
          .catch(() => {
            // Best-effort refresh
          });
      }, delayMs);
      sensorRefreshTimersRef.current.add(timer);
    }
  };

  const handleRetryPrinters = async () => {
    setRetryingPrinters(true);
    try {
      await fetchPrinters();
    } finally {
      setRetryingPrinters(false);
    }
  };

  const removePrinter = async (entryId: string) => {
    if (printerMutatingRef.current) return;
    printerMutatingRef.current = true;
    setRemovingPrinter(entryId);
    let removedOk = false;
    await runSettingsMutation(async () => {
      try {
        const res = await fetch('/api/printers/setup', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entryId }),
        });

        if (!res.ok) {
          throw new Error('Failed to remove printer');
        }

        removedOk = true;
        toast.success('Printer removed');
        setNeverAutoClearPrinters((prev) => prev.filter((id) => id !== entryId));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to remove printer');
      } finally {
        printerMutatingRef.current = false;
        setRemovingPrinter(null);
      }
    });
    fetchPrinters();
    if (removedOk) schedulePublishedSensorsRefresh();
  };

  const readdPrinter = async (entryId: string) => {
    if (printerMutatingRef.current) return;
    printerMutatingRef.current = true;
    setReaddingPrinter(entryId);
    try {
      const res = await fetch('/api/printers/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'unhide', entryId }),
      });

      if (!res.ok) {
        throw new Error('Failed to re-add printer');
      }

      toast.success('Printer added back to SpoolmanSync');
      fetchPrinters();
      schedulePublishedSensorsRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to re-add printer');
    } finally {
      printerMutatingRef.current = false;
      setReaddingPrinter(null);
    }
  };

  const regenerateWebhookToken = async () => {
    const confirmMessage = settings?.embeddedMode
      ? 'Generate a new webhook token? Tray-change webhooks will stop working until you click Reconfigure Automations.'
      : settings?.addonMode
        ? 'Generate a new webhook token? Tray-change webhooks will stop working until you click Reconfigure Automations and restart Home Assistant.'
        : 'Generate a new webhook token? Tray-change webhooks will stop working until you update the token in Home Assistant and restart Home Assistant.';
    if (!window.confirm(confirmMessage)) return;

    setRegeneratingToken(true);
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'regenerate_webhook_secret' }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to regenerate webhook token');
      }
      await fetchSettings();
      toast.success(
        settings?.embeddedMode
          ? 'Webhook token regenerated. Open Automations and click Reconfigure Automations to apply it.'
          : 'Webhook token regenerated. Open Automations to update Home Assistant and restart it.'
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to regenerate webhook token');
    } finally {
      setRegeneratingToken(false);
    }
  };

  const connectHomeAssistant = async () => {
    if (!haUrl) {
      toast.error('Please enter your Home Assistant URL');
      return;
    }

    setConnecting(true);
    try {
      const res = await fetch('/api/auth/ha', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ha_url: haUrl }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        throw new Error(data.error || 'Failed to start authentication');
      }

      window.location.href = data.authUrl;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to connect to Home Assistant');
      setConnecting(false);
    }
  };

  const disconnectHomeAssistant = async () => {
    setSaving('ha');
    try {
      const res = await fetch('/api/settings', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'homeassistant' }),
      });

      if (!res.ok) {
        throw new Error('Failed to disconnect');
      }

      toast.success('Home Assistant disconnected');
      setSettings(prev => prev ? { ...prev, homeassistant: null } : null);
      setHaUrl('');
      seededHaUrl.current = false;
      setHaSensors({ humidity: [], temperature: [] });
      setHaNotifyServices([]);
      printersFetchSeqRef.current += 1;
      setPrinters([]);
      setHiddenPrinters([]);
      setPrintersLoaded(false);
      setPrintersPartial(false);
      setPrintersError(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to disconnect');
    } finally {
      setSaving(null);
    }
  };

  const copyToClipboard = async (text: string, label: string) => {
    try {
      if (!(await copyText(text))) throw new Error('copy failed');
      toast.success(`${label} copied to clipboard`);
    } catch {
      toast.error('Failed to copy to clipboard');
    }
  };

  const revealPassword = async () => {
    setRevealingPassword(true);
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'reveal_ha_password' }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to reveal password');
      }
      const data = await res.json();
      setRevealedPassword(data.password ?? '');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to reveal password');
    } finally {
      setRevealingPassword(false);
    }
  };

  const reconnectHomeAssistant = async () => {
    if (!reconnectPassword) {
      toast.error('Please enter the Home Assistant password');
      return;
    }

    setReconnecting(true);
    setReconnectError('');
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'reconnect_ha',
          username: reconnectUsername,
          password: reconnectPassword,
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to reconnect');
      }

      toast.success('Reconnected to Home Assistant');
      setReconnectPassword('');
      setReconnectError('');
      fetchSettings();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to reconnect';
      setReconnectError(message);
      toast.error(message);
    } finally {
      setReconnecting(false);
    }
  };

  const saveSpoolmanSettings = async () => {
    setSaving('spoolman');
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'spoolman',
          url: spoolmanUrl,
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to save');
      }

      toast.success('Spoolman connected successfully');
      seededSpoolmanUrl.current = false;
      fetchSettings();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to connect to Spoolman');
    } finally {
      setSaving(null);
    }
  };

  const fetchFilterFields = async () => {
    try {
      const res = await fetch('/api/spools/extra-fields');
      if (res.ok) {
        const data = await res.json();
        setFilterFields(data.fields || []);
        setEnabledFilters(data.filterConfig || []);
      }
    } catch {
      // Silently fail - Spoolman might not be connected yet
    }
  };

  const saveFilterConfig = async (newConfig: string[]) => {
    setSavingFilters(true);
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'filter_config',
          config: newConfig,
        }),
      });

      if (!res.ok) {
        throw new Error('Failed to save filter configuration');
      }

      setEnabledFilters(newConfig);
      toast.success('Filter settings saved');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save filter settings');
    } finally {
      setSavingFilters(false);
    }
  };

  const toggleFilter = (fieldKey: string) => {
    const newConfig = enabledFilters.includes(fieldKey)
      ? enabledFilters.filter((k) => k !== fieldKey)
      : [...enabledFilters, fieldKey];
    saveFilterConfig(newConfig);
  };

  const fetchAlertConfig = async () => {
    try {
      const res = await fetch('/api/alerts');
      if (res.ok) {
        const data = await res.json();
        if (data.config && !seededAlerts.current) {
          seededAlerts.current = true;
          setAlertConfig(data.config);
        }
        if (data.alerts) setActiveAlerts(data.alerts);
        if (data.availableGroups) setAvailableGroups(data.availableGroups);
        if (data.runoutConfig && !seededRunout.current) {
          seededRunout.current = true;
          setRunoutConfig(data.runoutConfig);
          setRunoutMarginInput(String(data.runoutConfig.safetyMarginPercent));
          setRunoutCrealityFloorInput(String(data.runoutConfig.crealityMinGrams));
        }
        if (data.moistureConfig && !seededMoisture.current) {
          seededMoisture.current = true;
          setMoistureConfig(data.moistureConfig);
          setMoistureOverrideInput(
            data.moistureConfig.overrideMaxHumidity === null || data.moistureConfig.overrideMaxHumidity === undefined
              ? ''
              : String(data.moistureConfig.overrideMaxHumidity)
          );
        }
        if (data.humidityAlerts) setHumidityAlerts(data.humidityAlerts);
      }
    } catch {
      // Silently fail
    }
  };

  const buildNotificationSavePayload = () => {
    const trimmedUrl = webhookUrlInput.trim();
    return {
      haPersistent: notificationConfig.haPersistent,
      haNotifyTargets: notificationConfig.haNotifyTargets,
      webhookFormat: notificationConfig.webhookFormat,
      ...(clearWebhookUrl
        ? { clearWebhookUrl: true, webhookUrlChanged: true, webhookUrl: '' }
        : webhookUrlDirty && trimmedUrl
          ? { webhookUrlChanged: true, webhookUrl: trimmedUrl }
          : {}),
    };
  };

  const saveNotificationSettings = async () => {
    setSavingNotifications(true);
    try {
      const res = await fetch('/api/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildNotificationSavePayload()),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to save notification channels');
      if (data.config) {
        seededNotifications.current = true;
        applyNotificationConfigResponse(data.config as MaskedNotificationConfigResponse);
      }
      toast.success('Notification channels saved');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save notification channels');
    } finally {
      setSavingNotifications(false);
    }
  };

  const sendTestNotification = async () => {
    setTestingNotifications(true);
    try {
      // Save first so the test uses the latest typed URL / checkboxes
      const saveRes = await fetch('/api/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildNotificationSavePayload()),
      });
      const saveData = await saveRes.json().catch(() => ({}));
      if (!saveRes.ok) {
        throw new Error(saveData.error || 'Invalid notification settings');
      }
      if (saveData.config) {
        seededNotifications.current = true;
        applyNotificationConfigResponse(saveData.config as MaskedNotificationConfigResponse);
      }
      const res = await fetch('/api/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'test' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to send test notification');
      const results = (data.results || []) as Array<{ channel: string; ok: boolean; error?: string }>;
      if (results.length === 0) {
        toast.info('No notification channels are enabled');
      } else {
        const failed = results.filter((r) => !r.ok);
        if (failed.length === 0) {
          toast.success(`Test sent to ${results.length} channel${results.length === 1 ? '' : 's'}`);
        } else {
          toast.warning(`Delivered ${results.length - failed.length}/${results.length}: ${failed.map((f) => `${f.channel} (${f.error})`).join(', ')}`);
        }
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send test notification');
    } finally {
      setTestingNotifications(false);
    }
  };

  const saveRunoutSettings = async () => {
    setSavingRunout(true);
    try {
      const payload: RunoutGuardConfig = {
        enabled: runoutConfig.enabled,
        safetyMarginPercent: coerceClampedInt(runoutMarginInput, 0, 50, 0),
        crealityMinGrams: coerceClampedInt(runoutCrealityFloorInput, 0, 2000, 0),
      };
      const res = await fetch('/api/alerts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'runout_guard', ...payload }),
      });
      if (!res.ok) throw new Error('Failed to save runout guard settings');
      const data = await res.json().catch(() => ({}));
      const saved = (data.runoutConfig ?? payload) as RunoutGuardConfig;
      seededRunout.current = true;
      setRunoutConfig(saved);
      setRunoutMarginInput(String(saved.safetyMarginPercent));
      setRunoutCrealityFloorInput(String(saved.crealityMinGrams));
      toast.success('Runout guard settings saved');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save runout guard settings');
    } finally {
      setSavingRunout(false);
    }
  };

  const saveMoistureSettings = async () => {
    const rawOverride = moistureOverrideInput.trim();
    let overrideMaxHumidity: number | null = null;
    if (rawOverride !== '') {
      const parsed = Number(rawOverride);
      if (!Number.isFinite(parsed) || parsed < 5 || parsed > 95) {
        if (moistureConfig.enabled) {
          toast.error('Override max humidity must be between 5% and 95%, or left blank for material defaults');
          return;
        }
        overrideMaxHumidity = null;
      } else {
        overrideMaxHumidity = Math.round(parsed);
      }
    }

    const payload: MoistureAlertConfig = {
      enabled: moistureConfig.enabled,
      overrideMaxHumidity,
    };

    setSavingMoisture(true);
    try {
      const res = await fetch('/api/alerts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'moisture', ...payload }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to save humidity alert settings');
      const savedConfig = (data.moistureConfig ?? payload) as MoistureAlertConfig;
      seededMoisture.current = true;
      setMoistureConfig(savedConfig);
      setMoistureOverrideInput(
        savedConfig.overrideMaxHumidity === null ? '' : String(savedConfig.overrideMaxHumidity)
      );
      if (Array.isArray(data.humidityAlerts)) {
        setHumidityAlerts(data.humidityAlerts);
      } else if (!savedConfig.enabled) {
        setHumidityAlerts([]);
      }
      toast.success('Humidity alert settings saved');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save humidity alert settings');
    } finally {
      setSavingMoisture(false);
    }
  };

  const fetchAvailableGroups = async (strategy: string) => {
    try {
      const res = await fetch(`/api/alerts?strategy=${encodeURIComponent(strategy)}`);
      if (res.ok) {
        const data = await res.json();
        if (data.availableGroups) setAvailableGroups(data.availableGroups);
      }
    } catch {
      // Silently fail
    }
  };

  const saveAlertSettings = async () => {
    setSavingAlerts(true);
    try {
      const res = await fetch('/api/alerts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(alertConfig),
      });

      if (!res.ok) {
        throw new Error('Failed to save alert settings');
      }

      const data = await res.json();
      if (data.alerts) setActiveAlerts(data.alerts);
      toast.success('Alert settings saved');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save alert settings');
    } finally {
      setSavingAlerts(false);
    }
  };

  const fetchVirtualPrinters = async () => {
    try {
      const res = await fetch('/api/virtual-printers?includeSensors=true');
      if (res.ok) {
        const data = await res.json();
        setVirtualPrinters(data.virtualPrinters || []);
        if (data.haSensors) setHaSensors(data.haSensors);
      }
    } catch {
      // Silently fail
    }
  };

  const updateVirtualPrinterSettings = async (
    vp: VirtualPrinter,
    patch: { humidityEntityId?: string; temperatureEntityId?: string; isDryer?: boolean }
  ) => {
    setMutatingVp(vp.id);
    try {
      const res = await fetch('/api/virtual-printers', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: vp.id, ...patch }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to update virtual printer');
      }
      toast.success(`Updated ${vp.name}`);
      fetchVirtualPrinters();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update virtual printer');
    } finally {
      setMutatingVp(null);
    }
  };

  /**
   * Persist the holding-pen location on blur. No-op when nothing changed, so
   * tabbing through the field doesn't spam the API or the user with toasts.
   * Reverts the input on failure rather than leaving it showing an unsaved value.
   */
  const saveLocationGranularity = async (granularity: 'tray' | 'ams') => {
    const previous = locationGranularity;
    setLocationGranularity(granularity); // optimistic, reverted below on failure
    await runSettingsMutation(async () => {
      try {
        const res = await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'location_granularity', granularity }),
        });
        if (!res.ok) throw new Error();
        toast.success(
          granularity === 'ams'
            ? 'Spools will be filed by AMS unit'
            : 'Spools will be filed by individual tray'
        );
      } catch {
        setLocationGranularity(previous);
        toast.error('Failed to save location detail');
      }
    });
  };

  const saveUnassignedLocation = async () => {
    const location = unassignedSpoolLocation.trim();
    if (location === savedUnassignedLocation) {
      setUnassignedSpoolLocation(location); // normalize whitespace-only edits
      return;
    }

    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'unassigned_spool_location', location }),
      });
      if (!res.ok) throw new Error();
      const data = await res.json();
      const saved = typeof data.location === 'string' ? data.location : location;
      setUnassignedSpoolLocation(saved);
      setSavedUnassignedLocation(saved);
      toast.success(
        saved
          ? `Unassigned spools will be moved to "${saved}"`
          : 'Unassigned spools will have their location cleared'
      );
    } catch {
      setUnassignedSpoolLocation(savedUnassignedLocation);
      toast.error('Failed to save setting');
    }
  };

  const toggleAutoClearPrinter = async (
    option: { entryId: string; title: string },
    nextDisabled: boolean,
  ) => {
    if (printerMutatingRef.current) return;
    printerMutatingRef.current = true;
    const prev = neverAutoClearPrinters;
    const next = nextDisabled
      ? [...new Set([...prev, option.entryId])]
      : prev.filter((id) => id !== option.entryId);
    setNeverAutoClearPrinters(next);
    setSavingAutoClearPrinters(true);
    await runSettingsMutation(async () => {
      try {
        const res = await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'never_auto_clear_printers', entryIds: next }),
        });
        if (!res.ok) throw new Error();
        toast.success(
          nextDisabled
            ? `Auto-clear disabled for ${option.title}`
            : `Auto-clear enabled for ${option.title}`
        );
      } catch {
        setNeverAutoClearPrinters(prev);
        toast.error('Failed to save setting');
      } finally {
        printerMutatingRef.current = false;
        setSavingAutoClearPrinters(false);
      }
    });
  };

  const visibleEntryIds = new Set(printers.map((p) => p.entry_id));
  const hiddenTitleById = new Map(hiddenPrinters.map((h) => [h.entry_id, h.title]));
  const printersKnown = haConnected && printersLoaded && !printersError;
  const autoClearOptions = [
    ...printers.map((p) => ({ entryId: p.entry_id, title: p.title, statusTag: '' })),
    ...neverAutoClearPrinters
      .filter((id) => !visibleEntryIds.has(id))
      .map((id) => {
        const hiddenTitle = hiddenTitleById.get(id);
        if (hiddenTitle) {
          return { entryId: id, title: hiddenTitle, statusTag: '(hidden)' };
        }
        if (printersKnown) {
          return { entryId: id, title: `Removed printer (${id})`, statusTag: '(unavailable)' };
        }
        if (haConnected && !printersError && !printersPartial) {
          return { entryId: id, title: `Saved printer (${id})`, statusTag: '(loading...)' };
        }
        return { entryId: id, title: `Saved printer (${id})`, statusTag: '(offline)' };
      }),
  ];

  const syncHaTraySensorsNow = async () => {
    setSyncingHaTraySensors(true);
    await runSettingsMutation(async () => {
      try {
        const res = await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'sync_ha_tray_sensors' }),
        });
        const data = await res.json().catch(() => ({}));
        if (Array.isArray(data.publishedHaTraySensors)) {
          setPublishedHaTraySensors(data.publishedHaTraySensors);
        }
        if (!res.ok) {
          throw new Error(data.error || 'Failed to sync tray sensors');
        }
        const updated = typeof data.updated === 'number' ? data.updated : 0;
        const skipped = typeof data.skipped === 'number' ? data.skipped : 0;
        const removed = typeof data.removed === 'number' ? data.removed : 0;
        const failed = typeof data.failed === 'number' ? data.failed : 0;
        const count = Array.isArray(data.publishedHaTraySensors) ? data.publishedHaTraySensors.length : 0;
        if (failed > 0) {
          if (updated === 0 && removed > 0) {
            toast.warning(`Removed ${removed} stale tray sensor${removed === 1 ? '' : 's'} (${failed} failed)`);
          } else if (removed > 0) {
            toast.warning(`Synced ${updated} and removed ${removed} tray sensor${removed === 1 ? '' : 's'} (${failed} failed)`);
          } else {
            toast.warning(`Synced ${updated} tray sensor${updated === 1 ? '' : 's'} (${failed} failed)`);
          }
        } else if (updated === 0 && removed > 0) {
          toast.success(`Removed ${removed} stale tray sensor${removed === 1 ? '' : 's'} from Home Assistant`);
        } else if (updated === 0 && skipped > 0) {
          toast.success(`All ${count} tray sensor${count === 1 ? '' : 's'} already up to date`);
        } else {
          const synced = updated > 0 ? updated : count;
          toast.success(`Synced ${synced} tray sensor${synced === 1 ? '' : 's'} to Home Assistant`);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to sync tray sensors');
      } finally {
        setSyncingHaTraySensors(false);
      }
    });
  };

  const fetchExistingLocations = async () => {
    try {
      const res = await fetch('/api/spoolman/locations', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setExistingLocations(Array.isArray(data.locations) ? data.locations : []);
      }
    } catch {
      // Silently fail — suggestions are optional
    }
  };

  const createVirtualPrinter = async () => {
    const name = newVpName.trim();
    if (!name) {
      toast.error('Please enter a name for the virtual printer');
      return;
    }

    setCreatingVp(true);
    try {
      const res = await fetch('/api/virtual-printers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          slotCount: newVpSlotCount,
          ...(newVpHumiditySensor ? { humidityEntityId: newVpHumiditySensor } : {}),
          ...(newVpTempSensor ? { temperatureEntityId: newVpTempSensor } : {}),
          ...(newVpIsDryer ? { isDryer: true } : {}),
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to create virtual printer');
      }

      toast.success('Virtual printer created');
      setNewVpName('');
      setNewVpSlotCount(1);
      setNewVpHumiditySensor('');
      setNewVpTempSensor('');
      setNewVpIsDryer(false);
      fetchVirtualPrinters();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create virtual printer');
    } finally {
      setCreatingVp(false);
    }
  };

  const patchVirtualPrinter = async (
    id: string,
    changes: { name?: string; action?: 'addSlot' | 'removeSlot'; slotNumber?: number },
    successMessage: string,
  ) => {
    setMutatingVp(id);
    try {
      const res = await fetch('/api/virtual-printers', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...changes }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to update virtual printer');
      }

      toast.success(successMessage);
      fetchVirtualPrinters();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update virtual printer');
    } finally {
      setMutatingVp(null);
    }
  };

  const renameVirtualPrinter = (vp: VirtualPrinter) => {
    const name = (editingVpName[vp.id] ?? vp.name).trim();
    if (!name) {
      toast.error('Name cannot be empty');
      return;
    }
    if (name === vp.name) return;
    patchVirtualPrinter(vp.id, { name }, 'Virtual printer renamed');
  };

  const addVirtualPrinterSlot = (vp: VirtualPrinter) => {
    if (vp.slots.length >= 16) {
      toast.error('Maximum of 16 slots');
      return;
    }
    patchVirtualPrinter(vp.id, { action: 'addSlot' }, 'Slot added');
  };

  const removeVirtualPrinterSlot = (vp: VirtualPrinter, slotNumber: number) => {
    patchVirtualPrinter(vp.id, { action: 'removeSlot', slotNumber }, 'Slot removed');
  };

  const deleteVirtualPrinter = async (vp: VirtualPrinter) => {
    if (!window.confirm(`Delete "${vp.name}"? Any spool assignments to its slots will be cleared.`)) {
      return;
    }
    setMutatingVp(vp.id);
    try {
      const res = await fetch('/api/virtual-printers', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: vp.id }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to delete virtual printer');
      }

      toast.success('Virtual printer deleted');
      fetchVirtualPrinters();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete virtual printer');
    } finally {
      setMutatingVp(null);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-background">
        <Nav />
        <main className="w-full max-w-2xl mx-auto py-6 px-3 sm:px-4 md:px-6">
          <div className="flex items-center justify-center h-64">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <Nav />
      <main className="w-full max-w-2xl mx-auto py-6 px-3 sm:px-4 md:px-6">
        <h1 className="text-xl sm:text-2xl font-bold mb-6">Settings</h1>

        <div className="space-y-6">
          {/* Home Assistant Settings */}
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <div className={`h-3 w-3 rounded-full ${
                  settings?.homeassistant?.connected ? 'bg-green-500'
                    : settings?.homeassistant?.error ? 'bg-orange-500'
                    : 'bg-gray-300'
                }`} />
                <CardTitle>Home Assistant</CardTitle>
                {settings?.embeddedMode && (
                  <span className="text-xs bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300 px-2 py-0.5 rounded">
                    Embedded
                  </span>
                )}
                {settings?.addonMode && (
                  <span className="text-xs bg-green-100 dark:bg-green-900 text-green-700 dark:text-green-300 px-2 py-0.5 rounded">
                    Add-on
                  </span>
                )}
              </div>
              <CardDescription>
                {settings?.addonMode
                  ? 'Connected automatically via Home Assistant Supervisor.'
                  : settings?.embeddedMode
                    ? 'Home Assistant is bundled with SpoolmanSync and auto-configured.'
                    : 'Connect to your Home Assistant instance to discover Bambu Lab printers.'}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {settings?.addonMode ? (
                // Add-on mode - HA connection is automatic via Supervisor
                <div className="space-y-4">
                  {settings?.homeassistant ? (
                    <div className="flex items-center justify-between p-3 bg-muted rounded-lg">
                      <div>
                        <p className="font-medium text-green-600 dark:text-green-400">Connected via Supervisor</p>
                        <p className="text-sm text-muted-foreground">
                          SpoolmanSync is running as a Home Assistant add-on with automatic API access.
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="p-3 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg">
                      <p className="font-medium text-yellow-700 dark:text-yellow-400">Connecting to Home Assistant...</p>
                      <p className="text-sm text-yellow-600 dark:text-yellow-500 mt-1">
                        The Supervisor connection is being established.
                      </p>
                    </div>
                  )}
                  <p className="text-xs text-muted-foreground">
                    Install ha-bambulab or ha_creality_ws from the Home Assistant Marketplace (formerly HACS), then add
                    your printers in the Printers section below.
                  </p>
                </div>
              ) : settings?.embeddedMode ? (
                // Embedded mode - show status and admin credentials
                <div className="space-y-4">
                  {settings?.homeassistant?.connected ? (
                    // State 1: Connected
                    <>
                      <div className="flex items-center justify-between p-3 bg-muted rounded-lg">
                        <div>
                          <p className="font-medium text-green-600 dark:text-green-400">Connected</p>
                          <p className="text-sm text-muted-foreground">{settings.homeassistant.url}</p>
                        </div>
                      </div>

                      {/* Admin Credentials Section */}
                      {settings.homeassistant.adminCredentials ? (
                        <div className="p-4 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg space-y-3">
                          <div>
                            <p className="font-medium text-blue-700 dark:text-blue-300">Home Assistant Login</p>
                            <p className="text-sm text-blue-600 dark:text-blue-400 mt-1">
                              Use these credentials to access Home Assistant directly at{' '}
                              <a
                                href="http://localhost:8123"
                                target="_blank"
                                rel="noopener noreferrer"
                                className="underline hover:no-underline"
                              >
                                localhost:8123
                              </a>
                            </p>
                          </div>

                          <div className="grid gap-2">
                            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 sm:gap-2">
                              <span className="text-sm text-muted-foreground">Username:</span>
                              <div className="flex items-center gap-2">
                                <code className="px-2 py-1 bg-background rounded text-sm truncate max-w-[150px] sm:max-w-none">
                                  {settings.homeassistant.adminCredentials.username}
                                </code>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 px-2 shrink-0"
                                  onClick={() => copyToClipboard(settings.homeassistant!.adminCredentials!.username, 'Username')}
                                >
                                  Copy
                                </Button>
                              </div>
                            </div>
                            {settings.homeassistant.adminCredentials.hasPassword ? (
                              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 sm:gap-2">
                                <span className="text-sm text-muted-foreground">Password:</span>
                                <div className="flex items-center gap-2">
                                  <code className="px-2 py-1 bg-background rounded text-sm font-mono truncate max-w-[150px] sm:max-w-none">
                                    {revealedPassword !== null ? revealedPassword : '••••••••••••'}
                                  </code>
                                  {revealedPassword !== null ? (
                                    <>
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 px-2 shrink-0"
                                        onClick={() => setRevealedPassword(null)}
                                      >
                                        Hide
                                      </Button>
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 px-2 shrink-0"
                                        onClick={() => copyToClipboard(revealedPassword, 'Password')}
                                      >
                                        Copy
                                      </Button>
                                    </>
                                  ) : (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      className="h-7 px-2 shrink-0"
                                      onClick={revealPassword}
                                      disabled={revealingPassword}
                                    >
                                      {revealingPassword ? 'Revealing...' : 'Reveal password'}
                                    </Button>
                                  )}
                                </div>
                              </div>
                            ) : (
                              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 sm:gap-2">
                                <span className="text-sm text-muted-foreground">Password:</span>
                                <span className="text-sm text-muted-foreground italic">
                                  No stored password available
                                </span>
                              </div>
                            )}
                          </div>

                          <p className="text-xs text-muted-foreground pt-2 border-t border-blue-200 dark:border-blue-800">
                            If you change the password in Home Assistant, you can reconnect here using the new password.
                          </p>
                        </div>
                      ) : (
                        <div className="p-4 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg">
                          <p className="font-medium text-blue-700 dark:text-blue-300">Home Assistant Login</p>
                          <p className="text-sm text-blue-600 dark:text-blue-400 mt-1">
                            No stored admin credentials are available. You can still access Home Assistant directly at{' '}
                            <a
                              href="http://localhost:8123"
                              target="_blank"
                              rel="noopener noreferrer"
                              className="underline hover:no-underline"
                            >
                              localhost:8123
                            </a>
                            {' '}using the credentials you set up.
                          </p>
                        </div>
                      )}
                    </>
                  ) : settings?.homeassistant?.error ? (
                    // State 3: Connection broken (token invalid, password may have changed)
                    <div className="p-4 bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-800 rounded-lg space-y-3">
                      <div>
                        <p className="font-medium text-orange-700 dark:text-orange-400">Connection Lost</p>
                        <p className="text-sm text-orange-600 dark:text-orange-500 mt-1">
                          The Home Assistant connection token is no longer valid.
                          This usually happens after changing the HA password.
                          Enter your current Home Assistant credentials to reconnect.
                        </p>
                      </div>

                      <div className="space-y-3">
                        <div className="space-y-1">
                          <Label htmlFor="reconnect-username">Username</Label>
                          <Input
                            id="reconnect-username"
                            value={reconnectUsername}
                            onChange={(e) => setReconnectUsername(e.target.value)}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor="reconnect-password">Password</Label>
                          <Input
                            id="reconnect-password"
                            type="password"
                            value={reconnectPassword}
                            onChange={(e) => setReconnectPassword(e.target.value)}
                            placeholder="Enter your HA password"
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') reconnectHomeAssistant();
                            }}
                          />
                        </div>
                        {reconnectError && (
                          <p className="text-sm text-red-600 dark:text-red-400">{reconnectError}</p>
                        )}
                        <Button
                          onClick={reconnectHomeAssistant}
                          disabled={reconnecting || !reconnectPassword}
                        >
                          {reconnecting ? 'Reconnecting...' : 'Reconnect'}
                        </Button>
                      </div>
                    </div>
                  ) : !settings?.homeassistant ? (
                    // State 2: HA still starting up (no connection yet)
                    <div className="p-3 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg">
                      <p className="font-medium text-yellow-700 dark:text-yellow-400">Connecting to Home Assistant...</p>
                      <p className="text-sm text-yellow-600 dark:text-yellow-500 mt-1">
                        Home Assistant is starting up and being configured automatically.
                        This may take up to a minute on first run.
                      </p>
                      <div className="flex items-center gap-2 mt-3">
                        <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-yellow-600" />
                        <Button variant="outline" size="sm" onClick={fetchSettings}>
                          Refresh Status
                        </Button>
                      </div>
                    </div>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    Embedded Home Assistant includes ha-bambulab, ha_creality_ws, and the built-in Home Assistant
                    Marketplace. Add your printers in the Printers section below.
                  </p>
                </div>
              ) : settings?.homeassistant ? (
                // External mode - connected
                <div className="flex items-center justify-between p-3 bg-muted rounded-lg">
                  <div>
                    <p className="font-medium">Connected</p>
                    <p className="text-sm text-muted-foreground">{settings.homeassistant.url}</p>
                  </div>
                  <Button
                    variant="outline"
                    onClick={disconnectHomeAssistant}
                    disabled={saving === 'ha'}
                  >
                    {saving === 'ha' ? 'Disconnecting...' : 'Disconnect'}
                  </Button>
                </div>
              ) : (
                // External mode - not connected
                <>
                  <div className="space-y-2">
                    <Label htmlFor="ha-url">Home Assistant URL</Label>
                    <Input
                      id="ha-url"
                      placeholder="http://homeassistant.local:8123"
                      value={haUrl}
                      onChange={(e) => setHaUrl(e.target.value)}
                    />
                    <p className="text-xs text-muted-foreground">
                      Enter your Home Assistant URL, then click Connect to authorize.
                    </p>
                  </div>
                  <Button
                    onClick={connectHomeAssistant}
                    disabled={connecting || !haUrl}
                  >
                    {connecting ? 'Redirecting...' : 'Connect with Home Assistant'}
                  </Button>
                </>
              )}
              {(settings?.webhookConfigured || settings?.hasWebhookSecret) && (
                <div className="space-y-2 pt-3 border-t">
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-xs text-muted-foreground">
                      Webhook authentication: {settings?.webhookConfigured ? 'enabled' : 'token generated (not enforced yet)'}
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={regenerateWebhookToken}
                      disabled={regeneratingToken}
                    >
                      {regeneratingToken ? 'Regenerating...' : 'Regenerate token'}
                    </Button>
                  </div>
                  {settings?.webhookTokenRotated && (
                    <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-950/30 dark:text-amber-200">
                      The webhook token was regenerated. Open{' '}
                      <Link href="/automations" className="font-medium underline hover:no-underline">
                        Automations
                      </Link>{' '}
                      and reconfigure{settings.embeddedMode ? '' : ' (then restart Home Assistant)'} so tray-change webhooks continue working.
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          <Separator />

          {/* Spoolman Settings */}
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <div className={`h-3 w-3 rounded-full ${settings?.spoolman ? 'bg-green-500' : 'bg-gray-300'}`} />
                <CardTitle>Spoolman</CardTitle>
              </div>
              <CardDescription>
                Connect to your Spoolman instance to manage filament spools.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="spoolman-url">Spoolman URL</Label>
                <Input
                  id="spoolman-url"
                  placeholder="http://localhost:7912"
                  value={spoolmanUrl}
                  onChange={(e) => setSpoolmanUrl(e.target.value)}
                />
              </div>
              <Button
                onClick={saveSpoolmanSettings}
                disabled={saving === 'spoolman' || !spoolmanUrl}
              >
                {saving === 'spoolman' ? 'Connecting...' : settings?.spoolman ? 'Update Connection' : 'Connect'}
              </Button>
            </CardContent>
          </Card>

          <Separator />

          {/* Printers */}
          {settings?.homeassistant?.connected && (
            <Card>
              <CardHeader>
                <div className="flex items-center justify-between">
                  <div>
                    <CardTitle>Printers</CardTitle>
                    <CardDescription>
                      Configure your Bambu Lab and Creality printers to sync with Spoolman.
                    </CardDescription>
                  </div>
                  <Button onClick={() => setAddPrinterOpen(true)}>
                    Add Printer
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                <div className="space-y-3">
                  {printersError && (
                    <Alert variant="destructive">
                      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          {printers.length > 0 || hiddenPrinters.length > 0
                            ? `${printersError.replace(/\.$/, '')}. Showing last loaded printers.`
                            : printersError}
                        </span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={handleRetryPrinters}
                          disabled={retryingPrinters}
                          className="bg-background text-foreground"
                        >
                          Retry
                        </Button>
                      </AlertDescription>
                    </Alert>
                  )}
                  {!printersError && printers.length === 0 && hiddenPrinters.length === 0 && (
                    <div className="text-center py-6 text-muted-foreground">
                      <p>No printers configured yet.</p>
                      <p className="text-sm mt-1">Click &quot;Add Printer&quot; to connect your printer.</p>
                    </div>
                  )}
                  {printers.map((printer) => (
                    <div
                      key={printer.entry_id}
                      className="flex items-center justify-between p-3 bg-muted rounded-lg"
                    >
                      <div>
                        <p className="font-medium">{printer.title}</p>
                        <p className="text-sm text-muted-foreground">
                          {printer.state === 'loaded' ? (
                            <span className="text-green-600 dark:text-green-400">Connected</span>
                          ) : (
                            <span className="text-yellow-600 dark:text-yellow-400">{printer.state}</span>
                          )}
                        </p>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => removePrinter(printer.entry_id)}
                        disabled={removingPrinter !== null || readdingPrinter !== null || savingAutoClearPrinters}
                      >
                        {removingPrinter === printer.entry_id ? 'Removing...' : 'Remove'}
                      </Button>
                    </div>
                  ))}
                  {hiddenPrinters.length > 0 && (
                    <div className={printers.length > 0 ? 'pt-2 border-t' : ''}>
                      <p className="text-xs text-muted-foreground mb-2">
                        Removed from SpoolmanSync (still in Home Assistant):
                      </p>
                      {hiddenPrinters.map((printer) => (
                        <div
                          key={printer.entry_id}
                          className="flex items-center justify-between p-3 bg-muted/50 rounded-lg border border-dashed"
                        >
                          <div>
                            <p className="font-medium text-muted-foreground">{printer.title}</p>
                          </div>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => readdPrinter(printer.entry_id)}
                            disabled={readdingPrinter !== null || removingPrinter !== null || savingAutoClearPrinters}
                          >
                            {readdingPrinter === printer.entry_id ? 'Adding...' : 'Re-add'}
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>
          )}

          {settings?.homeassistant?.connected && <Separator />}

          {/* Virtual Printers */}
          <Card>
            <CardHeader>
              <CardTitle>Virtual Printers</CardTitle>
              <CardDescription>
                Define storage locations such as filament dryers, dry boxes, or shelves with assignable slots.
                They appear on the dashboard as assignable slots for QR/NFC inventory management and are not tracked for usage.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-3">
                {virtualPrinters.length === 0 && (
                  <div className="text-center py-6 text-muted-foreground">
                    <p>No virtual printers yet.</p>
                    <p className="text-sm mt-1">Create one below to track filament that isn&apos;t in a printer.</p>
                  </div>
                )}

                {virtualPrinters.map((vp) => (
                  <div key={vp.id} className="p-3 bg-muted rounded-lg space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <Input
                        value={editingVpName[vp.id] ?? vp.name}
                        onChange={(e) =>
                          setEditingVpName((prev) => ({ ...prev, [vp.id]: e.target.value }))
                        }
                        onBlur={() => renameVirtualPrinter(vp)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        }}
                        disabled={mutatingVp === vp.id}
                        className="font-medium bg-background"
                      />
                      <Button
                        variant="outline"
                        size="sm"
                        className="shrink-0"
                        onClick={() => deleteVirtualPrinter(vp)}
                        disabled={mutatingVp === vp.id}
                      >
                        Delete
                      </Button>
                    </div>

                    <div>
                      <p className="text-xs text-muted-foreground mb-2">
                        {vp.slots.length} slot{vp.slots.length !== 1 ? 's' : ''}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {vp.slots.map((slot) => (
                          <span
                            key={slot.id}
                            className="inline-flex items-center gap-1 px-2 py-1 bg-background rounded text-sm"
                          >
                            Tray {slot.number}
                            <button
                              type="button"
                              aria-label={`Remove Tray ${slot.number}`}
                              className="text-muted-foreground hover:text-foreground disabled:opacity-50"
                              onClick={() => removeVirtualPrinterSlot(vp, slot.number)}
                              disabled={mutatingVp === vp.id}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7"
                          onClick={() => addVirtualPrinterSlot(vp)}
                          disabled={mutatingVp === vp.id || vp.slots.length >= 16}
                        >
                          + Add slot
                        </Button>
                      </div>
                    </div>

                    {/* Linked HA environment sensors & dryer flag */}
                    <div className="pt-2 border-t border-border/60 space-y-2">
                      {(haSensors.humidity.length > 0 || haSensors.temperature.length > 0 || vp.humidityEntityId || vp.temperatureEntityId) && (
                        <div className="grid gap-2 sm:grid-cols-2">
                          <div className="space-y-1">
                            <Label htmlFor={`vp-humidity-${vp.id}`} className="text-xs text-muted-foreground">Humidity sensor (optional)</Label>
                            <select
                              id={`vp-humidity-${vp.id}`}
                              value={vp.humidityEntityId || ''}
                              disabled={mutatingVp === vp.id}
                              onChange={(e) => updateVirtualPrinterSettings(vp, { humidityEntityId: e.target.value })}
                              className="flex h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                            >
                              <option value="">None</option>
                              {vp.humidityEntityId && !haSensors.humidity.some((s) => s.entity_id === vp.humidityEntityId) && (
                                <option value={vp.humidityEntityId}>{vp.humidityEntityId}</option>
                              )}
                              {haSensors.humidity.map((s) => (
                                <option key={s.entity_id} value={s.entity_id}>
                                  {s.name} ({s.state}{s.unit || '%'})
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor={`vp-temp-${vp.id}`} className="text-xs text-muted-foreground">Temperature sensor (optional)</Label>
                            <select
                              id={`vp-temp-${vp.id}`}
                              value={vp.temperatureEntityId || ''}
                              disabled={mutatingVp === vp.id}
                              onChange={(e) => updateVirtualPrinterSettings(vp, { temperatureEntityId: e.target.value })}
                              className="flex h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                            >
                              <option value="">None</option>
                              {vp.temperatureEntityId && !haSensors.temperature.some((s) => s.entity_id === vp.temperatureEntityId) && (
                                <option value={vp.temperatureEntityId}>{vp.temperatureEntityId}</option>
                              )}
                              {haSensors.temperature.map((s) => (
                                <option key={s.entity_id} value={s.entity_id}>
                                  {s.name} ({s.state}{s.unit || '°C'})
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                      )}
                      <div className="flex items-center space-x-2">
                        <Checkbox
                          id={`vp-dryer-${vp.id}`}
                          checked={vp.isDryer === true}
                          disabled={mutatingVp === vp.id}
                          onCheckedChange={(checked) => updateVirtualPrinterSettings(vp, { isDryer: checked === true })}
                        />
                        <Label htmlFor={`vp-dryer-${vp.id}`} className="cursor-pointer text-xs text-muted-foreground">
                          Filament dryer (update Last Dried in Spoolman when a spool is removed)
                        </Label>
                      </div>
                    </div>
                  </div>
                ))}

                {/* Create new virtual printer */}
                <div className="pt-3 border-t space-y-3">
                  <p className="text-sm font-medium">Add a virtual printer</p>
                  {/* The tip sits on its own row (under Name) so it can't push the
                      Name box out of line with the Slots box and the button. */}
                  <div className="grid gap-2 sm:grid-cols-[1fr_auto_auto] sm:items-end">
                    <div className="space-y-1">
                      <Label htmlFor="new-vp-name">Name</Label>
                      <Input
                        id="new-vp-name"
                        placeholder="e.g., Dry Box A"
                        value={newVpName}
                        onChange={(e) => setNewVpName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') createVirtualPrinter();
                        }}
                        list="existing-spoolman-locations"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="new-vp-slots">Slots</Label>
                      <Input
                        id="new-vp-slots"
                        type="number"
                        min={1}
                        max={16}
                        value={newVpSlotCount}
                        onChange={(e) => {
                          const n = Number(e.target.value);
                          setNewVpSlotCount(Number.isNaN(n) ? 1 : Math.min(16, Math.max(1, n)));
                        }}
                        className="w-24"
                      />
                    </div>
                    <Button
                      onClick={createVirtualPrinter}
                      disabled={creatingVp || !newVpName.trim()}
                    >
                      {creatingVp ? 'Creating...' : 'Create'}
                    </Button>
                    {existingLocations.length > 0 && (
                      <p className="text-xs text-muted-foreground">
                        Tip: pick an existing Spoolman location to keep names in sync.
                      </p>
                    )}
                    {/* Out of the Name column: as its last child, this hidden list
                        gave the Name box space-y's bottom margin, lifting it out of line. */}
                    {existingLocations.length > 0 && (
                      <datalist id="existing-spoolman-locations">
                        {existingLocations.map((loc) => (
                          <option key={loc} value={loc} />
                        ))}
                      </datalist>
                    )}
                  </div>
                  {(haSensors.humidity.length > 0 || haSensors.temperature.length > 0) && (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor="new-vp-humidity" className="text-xs text-muted-foreground">Humidity sensor (optional)</Label>
                        <select
                          id="new-vp-humidity"
                          value={newVpHumiditySensor}
                          onChange={(e) => setNewVpHumiditySensor(e.target.value)}
                          className="flex h-9 w-full rounded-md border border-input bg-background px-2 text-xs"
                        >
                          <option value="">None</option>
                          {haSensors.humidity.map((s) => (
                            <option key={s.entity_id} value={s.entity_id}>
                              {s.name} ({s.state}{s.unit || '%'})
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="new-vp-temp" className="text-xs text-muted-foreground">Temperature sensor (optional)</Label>
                        <select
                          id="new-vp-temp"
                          value={newVpTempSensor}
                          onChange={(e) => setNewVpTempSensor(e.target.value)}
                          className="flex h-9 w-full rounded-md border border-input bg-background px-2 text-xs"
                        >
                          <option value="">None</option>
                          {haSensors.temperature.map((s) => (
                            <option key={s.entity_id} value={s.entity_id}>
                              {s.name} ({s.state}{s.unit || '°C'})
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  )}
                  <div className="flex items-center space-x-2">
                    <Checkbox
                      id="new-vp-dryer"
                      checked={newVpIsDryer}
                      onCheckedChange={(checked) => setNewVpIsDryer(checked === true)}
                    />
                    <Label htmlFor="new-vp-dryer" className="cursor-pointer text-xs text-muted-foreground">
                      Filament dryer (update Last Dried in Spoolman when a spool is removed)
                    </Label>
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Dashboard Display Settings */}
          {settings?.spoolman && (
            <>
              <Separator />
              <Card>
                <CardHeader>
                  <CardTitle>Dashboard Display</CardTitle>
                  <CardDescription>
                    Configure what information is shown on the dashboard spool cards.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="show-spool-location"
                      checked={showSpoolLocation}
                      onCheckedChange={async (checked) => {
                        const enabled = checked === true;
                        setShowSpoolLocation(enabled);
                        await runSettingsMutation(async () => {
                          try {
                            const res = await fetch('/api/settings', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ type: 'show_spool_location', enabled }),
                            });
                            if (!res.ok) throw new Error();
                            toast.success(enabled ? 'Spool location enabled on dashboard' : 'Spool location hidden on dashboard');
                          } catch {
                            setShowSpoolLocation(!enabled);
                            toast.error('Failed to save setting');
                          }
                        });
                      }}
                    />
                    <LabelWithHint
                      htmlFor="show-spool-location"
                      hint="Display the Spoolman location field on each spool card (e.g., shelf, dry box, bin number)."
                    >
                      Show spool location
                    </LabelWithHint>
                  </div>

                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="never-auto-clear-tray"
                      checked={neverAutoClearTray}
                      onCheckedChange={async (checked) => {
                        const enabled = checked === true;
                        setNeverAutoClearTray(enabled);
                        await runSettingsMutation(async () => {
                          try {
                            const res = await fetch('/api/settings', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ type: 'never_auto_clear_tray', enabled }),
                            });
                            if (!res.ok) throw new Error();
                            toast.success(enabled ? 'Tray assignments will no longer be auto-cleared' : 'Auto-clear of tray assignments re-enabled');
                          } catch {
                            setNeverAutoClearTray(!enabled);
                            toast.error('Failed to save setting');
                          }
                        });
                      }}
                    />
                    <LabelWithHint
                      htmlFor="never-auto-clear-tray"
                      hint="When enabled, SpoolmanSync will not remove a spool from any tray when a printer reports it empty. Automatic Bambu RFID matching still assigns recognized spools when loaded."
                    >
                      Never auto-clear tray assignments
                    </LabelWithHint>
                  </div>

                  {/* Per-printer auto-clear opt-out and debounce — only meaningful while
                      global auto-clear is still active (#118). Include any saved entry IDs
                      that are no longer in the visible printer list (e.g. hidden or removed
                      in HA) so they can still be unchecked instead of staying orphaned. */}
                  {!neverAutoClearTray && autoClearOptions.length > 0 && (
                    <div className="ml-7 space-y-2">
                      <LabelWithHint
                        id="never-auto-clear-printers-label"
                        hint="Disable automatic empty-tray clearing for specific printers (such as a P3C with a passive AMS 3P) while keeping automatic clearing active on your other printers. Automatic Bambu RFID matching still runs."
                      >
                        Disable auto-clear for specific printers
                      </LabelWithHint>
                      <div
                        role="group"
                        aria-labelledby="never-auto-clear-printers-label"
                        className="space-y-2 pt-0.5"
                      >
                        {autoClearOptions.map((option) => {
                          const disabled = neverAutoClearPrinters.includes(option.entryId);
                          return (
                            <div key={option.entryId} className="flex items-center space-x-2.5">
                              <Checkbox
                                id={`never-auto-clear-printer-${option.entryId}`}
                                checked={disabled}
                                disabled={savingAutoClearPrinters || removingPrinter !== null || readdingPrinter !== null}
                                onCheckedChange={(checked) => {
                                  void toggleAutoClearPrinter(option, checked === true);
                                }}
                              />
                              <Label
                                htmlFor={`never-auto-clear-printer-${option.entryId}`}
                                className="text-sm font-normal cursor-pointer"
                              >
                                {option.title}
                                {option.statusTag && (
                                  <span className="ml-1 text-xs text-muted-foreground">{option.statusTag}</span>
                                )}
                              </Label>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {!neverAutoClearTray && (
                    <div className="ml-7 space-y-2">
                      <LabelWithHint
                        htmlFor="empty-tray-debounce"
                        hint="Wait before clearing a tray after it reports empty, then re-check Home Assistant before unassigning. Prevents brief 1–5 second filament-loading or LAN reconnect flickers from clearing valid third-party assignments."
                      >
                        Empty-tray debounce
                      </LabelWithHint>
                      <select
                        id="empty-tray-debounce"
                        value={String(emptyTrayDebounceSeconds)}
                        disabled={savingEmptyTrayDebounce}
                        onChange={async (e) => {
                          if (savingEmptyTrayDebounce) return;
                          const prev = emptyTrayDebounceSeconds;
                          const seconds = Number(e.target.value);
                          setEmptyTrayDebounceSeconds(seconds);
                          setSavingEmptyTrayDebounce(true);
                          await runSettingsMutation(async () => {
                            try {
                              const res = await fetch('/api/settings', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ type: 'empty_tray_debounce_seconds', seconds }),
                              });
                              if (!res.ok) throw new Error();
                              toast.success(
                                seconds === 0
                                  ? 'Empty-tray debounce disabled (immediate)'
                                  : `Empty-tray debounce set to ${seconds}s`
                              );
                            } catch {
                              setEmptyTrayDebounceSeconds(prev);
                              toast.error('Failed to save setting');
                            } finally {
                              setSavingEmptyTrayDebounce(false);
                            }
                          });
                        }}
                        className="flex h-10 w-full max-w-sm rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <option value="0">Immediate (0 seconds)</option>
                        <option value="5">5 seconds</option>
                        <option value="10">10 seconds</option>
                        <option value="15">15 seconds</option>
                        <option value="30">30 seconds</option>
                        <option value="60">1 minute</option>
                        <option value="120">2 minutes</option>
                        <option value="300">5 minutes</option>
                        {![0, 5, 10, 15, 30, 60, 120, 300].includes(emptyTrayDebounceSeconds) && (
                          <option value={String(emptyTrayDebounceSeconds)}>
                            {emptyTrayDebounceSeconds} seconds (custom)
                          </option>
                        )}
                      </select>
                    </div>
                  )}

                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="ignore-color-mismatch"
                      checked={ignoreColorMismatch}
                      onCheckedChange={async (checked) => {
                        const enabled = checked === true;
                        setIgnoreColorMismatch(enabled);
                        await runSettingsMutation(async () => {
                          try {
                            const res = await fetch('/api/settings', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ type: 'ignore_color_mismatch', enabled }),
                            });
                            if (!res.ok) throw new Error();
                            toast.success(enabled ? 'Spool warnings now compare material only' : 'Spool warnings compare material and color again');
                          } catch {
                            setIgnoreColorMismatch(!enabled);
                            toast.error('Failed to save setting');
                          }
                        });
                      }}
                    />
                    <LabelWithHint
                      htmlFor="ignore-color-mismatch"
                      hint={'The "possible wrong spool" warning compares material only. Useful when your RFID tags report a color the physical spool doesn\'t have, which is common with third-party Creality tags.'}
                    >
                      Ignore color in spool mismatch warnings
                    </LabelWithHint>
                  </div>

                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="auto-create-rfid-spools"
                      checked={autoCreateRfidSpools}
                      disabled={savingAutoCreateRfidSpools}
                      onCheckedChange={async (checked) => {
                        const enabled = checked === true;
                        setAutoCreateRfidSpools(enabled);
                        setSavingAutoCreateRfidSpools(true);
                        await runSettingsMutation(async () => {
                          try {
                            const res = await fetch('/api/settings', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ type: 'auto_create_rfid_spools', enabled }),
                            });
                            if (!res.ok) throw new Error();
                            const { initialScan } = await res.json();
                            if (initialScan?.error || initialScan?.failed) {
                              toast.warning(initialScan.error || `Enabled, but ${initialScan.failed} AMS tray(s) could not be processed. Re-enable to retry.`);
                            } else {
                              toast.success(enabled
                                ? `Automatic RFID spool creation enabled. ${initialScan?.created ?? 0} new spool(s) added.`
                                : 'Automatic RFID spool creation disabled');
                            }
                          } catch {
                            setAutoCreateRfidSpools(!enabled);
                            toast.error('Failed to save setting');
                          } finally {
                            setSavingAutoCreateRfidSpools(false);
                          }
                        });
                      }}
                    />
                    <LabelWithHint
                      htmlFor="auto-create-rfid-spools"
                      hint="Create and assign new Spoolman spools for unique RFID serials already loaded when enabled, at startup, on reconnect, or when the dashboard refreshes, and on later tray changes. Use the AMS filament color and remaining weight estimate at creation, when available. Uses the matching filament’s nominal weight or assumes 1 kg when needed. Keeps manually assigned spools without a learned serial. Currently supported by Bambu Lab AMS; Creality CFS reports shared material codes."
                    >
                      Automatically add new RFID spools to Spoolman
                    </LabelWithHint>
                  </div>

                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="suggest-spools-for-serial"
                      checked={suggestSpoolsForSerial}
                      onCheckedChange={async (checked) => {
                        const enabled = checked === true;
                        setSuggestSpoolsForSerial(enabled);
                        await runSettingsMutation(async () => {
                          try {
                            const res = await fetch('/api/settings', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ type: 'suggest_spools_for_serial', enabled }),
                            });
                            if (!res.ok) throw new Error();
                            toast.success(enabled ? 'Matching spools will be suggested for new Bambu spools' : 'Spool suggestions turned off');
                          } catch {
                            setSuggestSpoolsForSerial(!enabled);
                            toast.error('Failed to save setting');
                          }
                        });
                      }}
                    />
                    <LabelWithHint
                      htmlFor="suggest-spools-for-serial"
                      hint="Bambu Lab only. When a tray holds a Bambu spool whose RFID serial no spool has yet, its assignment dialog lists the likely matches first: the same material and color, a Bambu or blank vendor, no serial yet, and in no other tray. Picking one asks whether to save the serial to it right away, so the spool is assigned automatically whenever it's loaded. Otherwise the serial is saved after the spool's first print (unless Never auto-learn Bambu RFID serials is enabled below)."
                    >
                      Suggest spools for new Bambu spools
                    </LabelWithHint>
                  </div>

                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="never-auto-learn-serial"
                      checked={neverAutoLearnSerial}
                      onCheckedChange={async (checked) => {
                        const enabled = checked === true;
                        setNeverAutoLearnSerial(enabled);
                        await runSettingsMutation(async () => {
                          try {
                            const res = await fetch('/api/settings', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ type: 'never_auto_learn_serial', enabled }),
                            });
                            if (!res.ok) throw new Error();
                            toast.success(enabled ? 'Automatic Bambu serial learning turned off' : 'Automatic Bambu serial learning turned on');
                          } catch {
                            setNeverAutoLearnSerial(!enabled);
                            toast.error('Failed to save setting');
                          }
                        });
                      }}
                    />
                    <LabelWithHint
                      htmlFor="never-auto-learn-serial"
                      hint="Bambu Lab only. Stop SpoolmanSync from writing Bambu RFID serials to spools in Spoolman during prints. Useful if you add spool serials yourself with an NFC reader. Existing serials in Spoolman are still used to auto-assign spools when loaded."
                    >
                      Never auto-learn Bambu RFID serials
                    </LabelWithHint>
                  </div>

                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="bambu-filament-writeback"
                      checked={bambuFilamentWriteback}
                      onCheckedChange={async (checked) => {
                        const enabled = checked === true;
                        setBambuFilamentWriteback(enabled);
                        await runSettingsMutation(async () => {
                          try {
                            const res = await fetch('/api/settings', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ type: 'bambu_filament_writeback', enabled }),
                            });
                            if (!res.ok) throw new Error();
                            toast.success(enabled ? 'Bambu tray write-back enabled' : 'Bambu tray write-back disabled');
                          } catch {
                            setBambuFilamentWriteback(!enabled);
                            toast.error('Failed to save setting');
                          }
                        });
                      }}
                    />
                    <LabelWithHint
                      htmlFor="bambu-filament-writeback"
                      hint={'Bambu Lab only. Pushes material, color, and nozzle temperatures to non-RFID slots via ha-bambulab\'s set_filament service. Uses Bambu generic presets, or a filament\'s bambu_profile_id extra field in Spoolman. Never overwrites official Bambu RFID slots.'}
                    >
                      Sync assigned spools to Bambu Lab printer
                    </LabelWithHint>
                  </div>

                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="creality-filament-writeback"
                      checked={crealityFilamentWriteback}
                      onCheckedChange={async (checked) => {
                        const enabled = checked === true;
                        setCrealityFilamentWriteback(enabled);
                        await runSettingsMutation(async () => {
                          try {
                            const res = await fetch('/api/settings', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ type: 'creality_filament_writeback', enabled }),
                            });
                            if (!res.ok) throw new Error();
                            toast.success(enabled ? 'Creality CFS write-back enabled' : 'Creality CFS write-back disabled');
                          } catch {
                            setCrealityFilamentWriteback(!enabled);
                            toast.error('Failed to save setting');
                          }
                        });
                      }}
                    />
                    <LabelWithHint
                      htmlFor="creality-filament-writeback"
                      hint={'Creality CFS only (experimental). Pushes material, name, vendor, color, and nozzle temperatures to CFS slots via ha_creality_ws.set_cfs_material (requires ha_creality_ws 0.9.9+). You can also sync any slot manually from its tray dialog.'}
                    >
                      Sync assigned spools to Creality CFS (experimental)
                    </LabelWithHint>
                  </div>

                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="sync-spoolman-location"
                      checked={syncSpoolmanLocation}
                      onCheckedChange={async (checked) => {
                        const enabled = checked === true;
                        setSyncSpoolmanLocation(enabled);
                        await runSettingsMutation(async () => {
                          try {
                            const res = await fetch('/api/settings', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ type: 'sync_spoolman_location', enabled }),
                            });
                            if (!res.ok) throw new Error();
                            toast.success(enabled ? 'Spool locations will sync to Spoolman' : 'Spool location sync disabled');
                          } catch {
                            setSyncSpoolmanLocation(!enabled);
                            toast.error('Failed to save setting');
                          }
                        });
                      }}
                    />
                    <LabelWithHint
                      htmlFor="sync-spoolman-location"
                      hint={'Writes Spoolman\'s location field when you assign a spool. Real printers use "Printer - AMS 1 Tray 3" by default, and virtual printers use their name. Locations you set by hand are never overwritten. Applies to future assignments.'}
                    >
                      Sync spool locations to Spoolman
                    </LabelWithHint>
                  </div>

                  {/* Label detail — like the holding pen below, this only means
                      anything while location sync is on, since nothing writes a
                      location otherwise. */}
                  {syncSpoolmanLocation && (
                    <div className="ml-7 space-y-2">
                      <LabelWithHint
                        htmlFor="location-granularity"
                        hint="Choose how precise the location is. With AMS unit, every spool in the same AMS shares one location instead of getting its own tray. External spools and printers without an AMS are unaffected either way. Changing this updates the spools SpoolmanSync has already filed, the next time the dashboard loads."
                      >
                        Location detail
                      </LabelWithHint>
                      <select
                        id="location-granularity"
                        value={locationGranularity}
                        onChange={(e) => saveLocationGranularity(e.target.value === 'ams' ? 'ams' : 'tray')}
                        className="flex h-10 w-full max-w-sm rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                      >
                        <option value="tray">Individual tray (Printer - AMS 1 Tray 3)</option>
                        <option value="ams">AMS unit (Printer - AMS 1)</option>
                      </select>
                    </div>
                  )}

                  {/* Holding pen — only meaningful while location sync is on, so
                      it's nested under the toggle and hidden when it's off. */}
                  {syncSpoolmanLocation && (
                    <div className="ml-7 space-y-2">
                      <LabelWithHint
                        htmlFor="unassigned-spool-location"
                        hint="Optional. When a spool is removed from a tray, move it to this location instead of clearing the field. Leave empty to clear the location. Locations you set by hand are never overwritten."
                      >
                        Location when unassigned
                      </LabelWithHint>
                      <Input
                        id="unassigned-spool-location"
                        value={unassignedSpoolLocation}
                        maxLength={64}
                        placeholder="Leave empty to clear the location"
                        className="max-w-sm"
                        onChange={(e) => setUnassignedSpoolLocation(e.target.value)}
                        onBlur={saveUnassignedLocation}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') e.currentTarget.blur();
                        }}
                      />
                    </div>
                  )}

                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="publish-ha-tray-sensors"
                      checked={publishHaTraySensors}
                      disabled={savingPublishHaTraySensors || syncingHaTraySensors}
                      onCheckedChange={async (checked) => {
                        const enabled = checked === true;
                        setPublishHaTraySensors(enabled);
                        setSavingPublishHaTraySensors(true);
                        await runSettingsMutation(async () => {
                          try {
                            const res = await fetch('/api/settings', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ type: 'publish_ha_tray_sensors', enabled }),
                            });
                            const data = await res.json().catch(() => ({}));
                            if (!res.ok) throw new Error(data.error || 'Failed to save setting');
                            if (Array.isArray(data.publishedHaTraySensors)) {
                              setPublishedHaTraySensors(data.publishedHaTraySensors);
                            }
                            const failed = typeof data.failed === 'number' ? data.failed : 0;
                            const updated = typeof data.updated === 'number' ? data.updated : 0;
                            const removed = typeof data.removed === 'number' ? data.removed : 0;
                            const count = Array.isArray(data.publishedHaTraySensors)
                              ? data.publishedHaTraySensors.length
                              : 0;
                            if (data.syncError) {
                              if (enabled) {
                                toast.warning(
                                  updated > 0
                                    ? `Published ${updated} tray sensor${updated === 1 ? '' : 's'}, but sync stopped early: ${data.syncError}`
                                    : `Saved, but initial sync failed: ${data.syncError}`
                                );
                              } else {
                                toast.warning(
                                  removed > 0
                                    ? `Disabled and removed ${removed} sensor${removed === 1 ? '' : 's'}, but cleanup stopped early: ${data.syncError}`
                                    : `Disabled, but could not remove sensors from HA: ${data.syncError}`
                                );
                              }
                            } else if (enabled) {
                              if (failed > 0) {
                                toast.warning(
                                  `Published ${updated} tray sensor${updated === 1 ? '' : 's'} (${failed} failed)`
                                );
                              } else {
                                toast.success(
                                  count > 0
                                    ? `Published ${count} tray spool sensor${count === 1 ? '' : 's'} to Home Assistant`
                                    : 'Home Assistant tray spool sensors enabled'
                                );
                              }
                            } else if (failed > 0) {
                              toast.warning(
                                `Disabled, but ${failed} sensor${failed === 1 ? '' : 's'} could not be removed from Home Assistant`
                              );
                            } else {
                              toast.success('Home Assistant tray spool sensors disabled and removed');
                            }
                          } catch (err) {
                            setPublishHaTraySensors(!enabled);
                            toast.error(err instanceof Error ? err.message : 'Failed to save setting');
                          } finally {
                            setSavingPublishHaTraySensors(false);
                          }
                        });
                      }}
                    />
                    <LabelWithHint
                      htmlFor="publish-ha-tray-sensors"
                      hint="Pushes one Home Assistant sensor (sensor.spoolmansync_*) per printer tray with remaining weight in grams and filament details (material, vendor, color, remaining %) via Home Assistant's REST API. Works with dashboards and ha-bambulab's AMS Card (Custom Remaining Sensor). Entities repopulate automatically after Home Assistant restarts and are deleted if you turn this off."
                    >
                      Publish tray spool sensors to Home Assistant
                    </LabelWithHint>
                  </div>

                  {publishHaTraySensors && (
                    <div className="ml-7 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs text-muted-foreground">
                          {!haConnected
                            ? publishedHaTraySensors.length > 0
                              ? `Home Assistant is disconnected. ${publishedHaTraySensors.length} sensor${publishedHaTraySensors.length === 1 ? '' : 's'} were previously published.`
                              : 'Connect Home Assistant to publish tray sensors.'
                            : publishedHaTraySensors.length > 0
                              ? `${publishedHaTraySensors.length} sensor${publishedHaTraySensors.length === 1 ? '' : 's'} published to Home Assistant.`
                              : 'No tray sensors published yet. Click Sync now to push sensors for your discovered printers.'}
                        </p>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={syncHaTraySensorsNow}
                          disabled={syncingHaTraySensors || savingPublishHaTraySensors || !haConnected}
                        >
                          {syncingHaTraySensors ? 'Syncing...' : 'Sync now'}
                        </Button>
                      </div>
                      {publishedHaTraySensors.length > 0 && (
                        <div className="max-h-48 overflow-y-auto rounded-md border bg-muted/40 p-2 space-y-1">
                          {publishedHaTraySensors.map((entityId) => (
                            <div key={entityId} className="flex items-center justify-between gap-2 text-xs">
                              <code className="truncate font-mono text-foreground" title={entityId}>
                                {entityId}
                              </code>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-6 px-2 shrink-0 text-xs"
                                aria-label={`Copy ${entityId}`}
                                onClick={() => copyToClipboard(entityId, 'Entity ID')}
                              >
                                Copy
                              </Button>
                            </div>
                          ))}
                        </div>
                      )}
                      <p className="text-xs text-muted-foreground">
                        In ha-bambulab&apos;s AMS Card editor, select these entities under Custom Remaining Sensor (Tray 1–9).
                      </p>
                    </div>
                  )}
                </CardContent>
              </Card>
            </>
          )}

          {/* Spool Filter Configuration */}
          {settings?.spoolman && (
            <>
              <Separator />
              <Card>
                <CardHeader>
                  <CardTitle>Spool Filter Configuration</CardTitle>
                  <CardDescription>
                    Choose which fields appear as filter dropdowns when assigning spools to trays.
                    The search box always searches all fields regardless of this setting.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {filterFields.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      Loading filter options...
                    </p>
                  ) : (
                    <div className="space-y-4">
                      {/* Built-in fields */}
                      <div>
                        <h4 className="text-sm font-medium mb-2 text-muted-foreground">Built-in Fields</h4>
                        <div className="space-y-3">
                          {filterFields.filter(f => f.builtIn).map((field) => (
                            <div key={field.key} className="flex items-center space-x-3">
                              <Checkbox
                                id={`filter-${field.key}`}
                                checked={enabledFilters.includes(field.key)}
                                onCheckedChange={() => toggleFilter(field.key)}
                                disabled={savingFilters}
                              />
                              <div className="flex-1">
                                <Label
                                  htmlFor={`filter-${field.key}`}
                                  className="text-sm font-medium cursor-pointer"
                                >
                                  {field.name}
                                </Label>
                                {field.values.length > 0 ? (
                                  <p className="text-xs text-muted-foreground">
                                    {field.values.length} value{field.values.length !== 1 ? 's' : ''}: {field.values.slice(0, 3).join(', ')}{field.values.length > 3 ? '...' : ''}
                                  </p>
                                ) : (
                                  <p className="text-xs text-muted-foreground italic">
                                    No values set on any spools
                                  </p>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>

                      {/* Extra fields (if any) */}
                      {filterFields.some(f => !f.builtIn) && (
                        <div>
                          <h4 className="text-sm font-medium mb-2 text-muted-foreground">Custom Extra Fields</h4>
                          <div className="space-y-3">
                            {filterFields.filter(f => !f.builtIn).map((field) => (
                              <div key={field.key} className="flex items-center space-x-3">
                                <Checkbox
                                  id={`filter-${field.key}`}
                                  checked={enabledFilters.includes(field.key)}
                                  onCheckedChange={() => toggleFilter(field.key)}
                                  disabled={savingFilters}
                                />
                                <div className="flex-1">
                                  <Label
                                    htmlFor={`filter-${field.key}`}
                                    className="text-sm font-medium cursor-pointer"
                                  >
                                    {field.name}
                                  </Label>
                                  {field.values.length > 0 ? (
                                    <p className="text-xs text-muted-foreground">
                                      {field.values.length} value{field.values.length !== 1 ? 's' : ''}: {field.values.slice(0, 3).join(', ')}{field.values.length > 3 ? '...' : ''}
                                    </p>
                                  ) : (
                                    <p className="text-xs text-muted-foreground italic">
                                      No values set on any spools
                                    </p>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {enabledFilters.length === 0 && (
                        <p className="text-xs text-muted-foreground mt-2">
                          No filters enabled. Only the search box will be shown.
                        </p>
                      )}
                    </div>
                  )}
                </CardContent>
              </Card>
            </>
          )}

          {/* Notification Channels (shared by Low Filament, Runout Guard, and Humidity Alerts) */}
          {settings?.spoolman && (
            <>
              <Separator />
              <Card>
                <CardHeader>
                  <CardTitle>Notification Channels</CardTitle>
                  <CardDescription>
                    Choose where to send low stock, runout, and humidity alerts.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="notif-ha-persistent"
                      checked={notificationConfig.haPersistent}
                      onCheckedChange={(checked) =>
                        setNotificationConfig((prev) => ({ ...prev, haPersistent: checked === true }))
                      }
                    />
                    <Label htmlFor="notif-ha-persistent" className="cursor-pointer">
                      Home Assistant persistent notifications (sidebar bell)
                    </Label>
                  </div>

                  {(() => {
                    const discoveredSet = new Set(haNotifyServices);
                    const allNotifyServices = [
                      ...haNotifyServices,
                      ...notificationConfig.haNotifyTargets.filter((t) => !discoveredSet.has(t)),
                    ];
                    if (allNotifyServices.length === 0) return null;
                    return (
                      <div className="space-y-2">
                        <Label className="text-sm font-medium">Home Assistant notify services (mobile app, push, etc.)</Label>
                        <div className="grid gap-2 sm:grid-cols-2 pl-2">
                          {allNotifyServices.map((svc) => {
                            const unavailable = !discoveredSet.has(svc);
                            return (
                              <div key={svc} className="flex items-center space-x-2">
                                <Checkbox
                                  id={`notify-svc-${svc}`}
                                  checked={notificationConfig.haNotifyTargets.includes(svc)}
                                  onCheckedChange={(checked) => {
                                    setNotificationConfig((prev) => ({
                                      ...prev,
                                      haNotifyTargets: checked === true
                                        ? [...new Set([...prev.haNotifyTargets, svc])]
                                        : prev.haNotifyTargets.filter((t) => t !== svc),
                                    }));
                                  }}
                                />
                                <Label htmlFor={`notify-svc-${svc}`} className="cursor-pointer text-sm font-mono">
                                  notify.{svc}
                                  {unavailable && (
                                    <span className="ml-1 font-sans text-xs text-muted-foreground">(unavailable)</span>
                                  )}
                                </Label>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}

                  <div className="space-y-2">
                    <LabelWithHint
                      htmlFor="notif-webhook-url"
                      hint="Optional. SpoolmanSync posts directly to this URL with no Home Assistant setup needed. Supports Discord webhooks, ntfy topics, and generic JSON endpoints."
                    >
                      External Webhook URL (Discord / ntfy / JSON)
                    </LabelWithHint>
                    <div className="flex flex-col sm:flex-row gap-2">
                      {hasWebhookUrl && !webhookUrlDirty && !clearWebhookUrl ? (
                        <div className="flex flex-1 items-center justify-between gap-2 rounded-md border border-input bg-muted/40 px-3 py-2 text-sm min-h-10">
                          <span className="font-mono text-xs truncate" title="Saved webhook URL (masked)">
                            {webhookUrlMasked || 'Saved webhook URL'}
                          </span>
                          <div className="flex items-center gap-1 shrink-0">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              onClick={() => {
                                setWebhookUrlDirty(true);
                                setClearWebhookUrl(false);
                                setWebhookUrlInput('');
                              }}
                            >
                              Replace
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                              onClick={() => {
                                setClearWebhookUrl(true);
                                setWebhookUrlDirty(false);
                                setWebhookUrlInput('');
                              }}
                            >
                              Clear
                            </Button>
                          </div>
                        </div>
                      ) : clearWebhookUrl ? (
                        <div className="flex flex-1 items-center justify-between gap-2 rounded-md border border-dashed border-input bg-muted/20 px-3 py-2 text-xs text-muted-foreground min-h-10">
                          <span>Saved webhook URL will be cleared when you save.</span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs shrink-0"
                            onClick={() => setClearWebhookUrl(false)}
                          >
                            Undo
                          </Button>
                        </div>
                      ) : (
                        <div className="flex flex-1 gap-2">
                          <Input
                            id="notif-webhook-url"
                            type="url"
                            placeholder="https://ntfy.sh/my-printers or https://discord.com/api/webhooks/..."
                            value={webhookUrlInput}
                            onChange={(e) => {
                              setWebhookUrlInput(e.target.value);
                              setWebhookUrlDirty(true);
                              setClearWebhookUrl(false);
                            }}
                            className="flex-1"
                          />
                          {hasWebhookUrl && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-10 px-2.5 text-xs shrink-0"
                              onClick={() => {
                                setWebhookUrlDirty(false);
                                setWebhookUrlInput('');
                              }}
                            >
                              Cancel
                            </Button>
                          )}
                        </div>
                      )}
                      <select
                        aria-label="Webhook format"
                        value={notificationConfig.webhookFormat}
                        onChange={(e) => setNotificationConfig((prev) => ({ ...prev, webhookFormat: e.target.value as WebhookFormat }))}
                        className="flex h-10 w-full sm:w-44 rounded-md border border-input bg-background px-3 py-2 text-sm"
                      >
                        <option value="auto">Auto-detect format</option>
                        <option value="discord">Discord</option>
                        <option value="ntfy">ntfy (plain text)</option>
                        <option value="json">Generic JSON</option>
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <Button onClick={saveNotificationSettings} disabled={savingNotifications}>
                      {savingNotifications ? 'Saving...' : 'Save Channels'}
                    </Button>
                    <Button variant="outline" onClick={sendTestNotification} disabled={testingNotifications}>
                      {testingNotifications ? 'Sending...' : 'Send Test Notification'}
                    </Button>
                  </div>
                </CardContent>
              </Card>

              <Separator />
              {/* Pre-Print Runout Guard */}
              <Card>
                <CardHeader>
                  <CardTitle>Pre-Print Runout Guard</CardTitle>
                  <CardDescription>
                    Checks assigned spools when a print starts and warns if a tray may run out. Ignores trays covered by a matching backup spool on the same printer. Warn only. Never pauses printers.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="runout-enabled"
                      checked={runoutConfig.enabled}
                      onCheckedChange={(checked) => setRunoutConfig((prev) => ({ ...prev, enabled: checked === true }))}
                    />
                    <Label htmlFor="runout-enabled" className="cursor-pointer">
                      Enable pre-print filament runout warnings
                    </Label>
                  </div>

                  {runoutConfig.enabled && (
                    <div className="grid gap-4 sm:grid-cols-2 pl-6">
                      <div className="space-y-1">
                        <LabelWithHint
                          htmlFor="runout-margin"
                          hint="Bambu Lab only. Adds an extra percentage to slicer weight for purges and measurement drift."
                        >
                          Bambu safety margin (%)
                        </LabelWithHint>
                        <Input
                          id="runout-margin"
                          type="number"
                          min={0}
                          max={50}
                          value={runoutMarginInput}
                          onChange={(e) => setRunoutMarginInput(e.target.value)}
                          onBlur={() => {
                            const next = coerceClampedInt(runoutMarginInput, 0, 50, 0);
                            setRunoutConfig((prev) => ({ ...prev, safetyMarginPercent: next }));
                            setRunoutMarginInput(String(next));
                          }}
                          className="w-32"
                        />
                      </div>
                      <div className="space-y-1">
                        <LabelWithHint
                          htmlFor="runout-creality-floor"
                          hint="Creality printers do not report total print weight upfront. Warn when a print starts on a spool below this weight (0 disables)."
                        >
                          Creality minimum spool weight (g)
                        </LabelWithHint>
                        <Input
                          id="runout-creality-floor"
                          type="number"
                          min={0}
                          max={2000}
                          value={runoutCrealityFloorInput}
                          onChange={(e) => setRunoutCrealityFloorInput(e.target.value)}
                          onBlur={() => {
                            const next = coerceClampedInt(runoutCrealityFloorInput, 0, 2000, 0);
                            setRunoutConfig((prev) => ({ ...prev, crealityMinGrams: next }));
                            setRunoutCrealityFloorInput(String(next));
                          }}
                          className="w-32"
                        />
                      </div>
                    </div>
                  )}

                  <Button onClick={saveRunoutSettings} disabled={savingRunout}>
                    {savingRunout ? 'Saving...' : 'Save Runout Guard'}
                  </Button>
                </CardContent>
              </Card>

              <Separator />
              {/* High Humidity Alerts */}
              <Card>
                <CardHeader>
                  <div className="flex items-center gap-2">
                    <CardTitle>AMS &amp; Dry-Box Humidity Alerts</CardTitle>
                    {humidityAlerts.length > 0 && (
                      <Badge variant="secondary">{humidityAlerts.length} active</Badge>
                    )}
                  </div>
                  <CardDescription>
                    Humidity and temperature readings always appear on the dashboard for Bambu AMS, Creality CFS, and linked virtual sensors. Enable alerts below to be notified when loaded filament exceeds its safe limit (PA/Nylon 20%, TPU/PC 25%, PETG/ABS/ASA 35%, PLA 50%).
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="moisture-alerts-enabled"
                      checked={moistureConfig.enabled}
                      onCheckedChange={(checked) => setMoistureConfig((prev) => ({ ...prev, enabled: checked === true }))}
                    />
                    <Label htmlFor="moisture-alerts-enabled" className="cursor-pointer">
                      Alert when AMS, CFS, or dry-box humidity is too high for loaded filament
                    </Label>
                  </div>

                  {moistureConfig.enabled && (
                    <div className="pl-6 space-y-1">
                      <LabelWithHint
                        htmlFor="moisture-override"
                        hint="Optional. Leave blank to use material limits (Nylon 20%, PETG 35%, PLA 50%). Enter a number from 5 to 95 for one fixed humidity limit."
                      >
                        Override max humidity % (optional)
                      </LabelWithHint>
                      <Input
                        id="moisture-override"
                        type="number"
                        min={5}
                        max={95}
                        placeholder="Material defaults"
                        value={moistureOverrideInput}
                        onChange={(e) => setMoistureOverrideInput(e.target.value)}
                        className="w-44"
                      />
                    </div>
                  )}

                  <Button onClick={saveMoistureSettings} disabled={savingMoisture}>
                    {savingMoisture ? 'Saving...' : 'Save Humidity Alerts'}
                  </Button>
                </CardContent>
              </Card>
            </>
          )}

          {/* Low Filament Alerts */}
          {settings?.spoolman && (
            <>
              <Separator />
              <Card>
                <CardHeader>
                  <div className="flex items-center gap-2">
                    <CardTitle>Low Filament Alerts</CardTitle>
                    {activeAlerts.length > 0 && (
                      <Badge variant="destructive">{activeAlerts.length}</Badge>
                    )}
                  </div>
                  <CardDescription>
                    Get notified when you&apos;re down to your last spool of a filament type and it&apos;s running low.
                    Alerts are checked after each print and delivered via your configured Notification Channels above.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="flex items-center space-x-3">
                    <Checkbox
                      id="alerts-enabled"
                      checked={alertConfig.enabled}
                      onCheckedChange={(checked) =>
                        setAlertConfig(prev => ({ ...prev, enabled: Boolean(checked) }))
                      }
                    />
                    <Label htmlFor="alerts-enabled" className="cursor-pointer">
                      Enable low filament alerts
                    </Label>
                  </div>

                  {alertConfig.enabled && (
                    <div className="space-y-4 pl-6">
                      {/* Threshold type */}
                      <div className="space-y-2">
                        <Label className="text-sm font-medium">Threshold type</Label>
                        <div className="space-y-2">
                          <div className="flex items-center space-x-2">
                            <input
                              type="radio"
                              id="threshold-percentage"
                              name="thresholdType"
                              value="percentage"
                              checked={alertConfig.thresholdType === 'percentage'}
                              onChange={() => setAlertConfig(prev => ({ ...prev, thresholdType: 'percentage' }))}
                              className="h-4 w-4"
                            />
                            <Label htmlFor="threshold-percentage" className="cursor-pointer text-sm">
                              Percentage remaining
                            </Label>
                          </div>
                          <div className="flex items-center space-x-2">
                            <input
                              type="radio"
                              id="threshold-grams"
                              name="thresholdType"
                              value="grams"
                              checked={alertConfig.thresholdType === 'grams'}
                              onChange={() => setAlertConfig(prev => ({ ...prev, thresholdType: 'grams' }))}
                              className="h-4 w-4"
                            />
                            <Label htmlFor="threshold-grams" className="cursor-pointer text-sm">
                              Absolute weight (grams)
                            </Label>
                          </div>
                        </div>
                      </div>

                      {/* Threshold value */}
                      <div className="space-y-2">
                        <Label htmlFor="threshold-value" className="text-sm font-medium">
                          Alert when below {alertConfig.thresholdType === 'percentage' ? '(%)' : '(grams)'}
                        </Label>
                        <Input
                          id="threshold-value"
                          type="number"
                          min="0"
                          max={alertConfig.thresholdType === 'percentage' ? 100 : undefined}
                          value={alertConfig.thresholdValue}
                          onChange={(e) =>
                            setAlertConfig(prev => ({ ...prev, thresholdValue: Number(e.target.value) }))
                          }
                          className="w-32"
                        />
                      </div>

                      {/* Grouping strategy */}
                      <div className="space-y-2">
                        <Label className="text-sm font-medium">Group spools by</Label>
                        <div className="space-y-2">
                          <div className="flex items-start space-x-2">
                            <input
                              type="radio"
                              id="group-material"
                              name="groupingStrategy"
                              value="material"
                              checked={alertConfig.groupingStrategy === 'material'}
                              onChange={() => {
                                setAlertConfig(prev => ({ ...prev, groupingStrategy: 'material', monitoredGroups: undefined }));
                                fetchAvailableGroups('material');
                              }}
                              className="h-4 w-4 mt-0.5"
                            />
                            <div>
                              <Label htmlFor="group-material" className="cursor-pointer text-sm">
                                Material
                              </Label>
                              <p className="text-xs text-muted-foreground">
                                Alert when all PLA spools are low, all PETG spools are low, etc.
                              </p>
                            </div>
                          </div>
                          <div className="flex items-start space-x-2">
                            <input
                              type="radio"
                              id="group-material-color"
                              name="groupingStrategy"
                              value="material_name"
                              checked={alertConfig.groupingStrategy === 'material_name'}
                              onChange={() => {
                                setAlertConfig(prev => ({ ...prev, groupingStrategy: 'material_name', monitoredGroups: undefined }));
                                fetchAvailableGroups('material_name');
                              }}
                              className="h-4 w-4 mt-0.5"
                            />
                            <div>
                              <Label htmlFor="group-material-color" className="cursor-pointer text-sm">
                                Material + Name
                              </Label>
                              <p className="text-xs text-muted-foreground">
                                Alert per filament product (e.g. all HF Black PETG spools, all Matte White PLA spools).
                              </p>
                            </div>
                          </div>
                          <div className="flex items-start space-x-2">
                            <input
                              type="radio"
                              id="group-material-vendor-name"
                              name="groupingStrategy"
                              value="material_name_vendor"
                              checked={alertConfig.groupingStrategy === 'material_name_vendor'}
                              onChange={() => {
                                setAlertConfig(prev => ({ ...prev, groupingStrategy: 'material_name_vendor', monitoredGroups: undefined }));
                                fetchAvailableGroups('material_name_vendor');
                              }}
                              className="h-4 w-4 mt-0.5"
                            />
                            <div>
                              <Label htmlFor="group-material-vendor-name" className="cursor-pointer text-sm">
                                Material + Name + Vendor
                              </Label>
                              <p className="text-xs text-muted-foreground">
                                Like Material + Name, but distinguishes between vendors (e.g. Bambu Lab HF Black PETG vs Polymaker PolyLite Black PETG).
                              </p>
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* Monitored groups */}
                      <div className="space-y-2">
                        <Label className="text-sm font-medium">Monitor</Label>
                        <div className="space-y-2">
                          <div className="flex items-center space-x-2">
                            <input
                              type="radio"
                              id="monitor-all"
                              name="monitorMode"
                              checked={alertConfig.monitoredGroups === undefined}
                              onChange={() => setAlertConfig(prev => ({ ...prev, monitoredGroups: undefined }))}
                              className="h-4 w-4"
                            />
                            <Label htmlFor="monitor-all" className="cursor-pointer text-sm">
                              All groups
                            </Label>
                          </div>
                          <div className="flex items-center space-x-2">
                            <input
                              type="radio"
                              id="monitor-selected"
                              name="monitorMode"
                              checked={alertConfig.monitoredGroups !== undefined}
                              onChange={() => setAlertConfig(prev => ({ ...prev, monitoredGroups: [] }))}
                              className="h-4 w-4"
                            />
                            <Label htmlFor="monitor-selected" className="cursor-pointer text-sm">
                              Selected groups only
                            </Label>
                          </div>
                        </div>

                        {alertConfig.monitoredGroups !== undefined && (
                          <div className="ml-6 space-y-2 pt-1">
                            {availableGroups.length === 0 ? (
                              <p className="text-xs text-muted-foreground italic">No spool groups found.</p>
                            ) : (
                              availableGroups.map((group) => (
                                <div key={group.groupKey} className="flex items-center space-x-2">
                                  <Checkbox
                                    id={`group-${group.groupKey}`}
                                    checked={alertConfig.monitoredGroups?.includes(group.groupKey) ?? false}
                                    onCheckedChange={(checked) => {
                                      setAlertConfig(prev => {
                                        const current = prev.monitoredGroups || [];
                                        const updated = checked
                                          ? [...current, group.groupKey]
                                          : current.filter(k => k !== group.groupKey);
                                        return { ...prev, monitoredGroups: updated };
                                      });
                                    }}
                                  />
                                  <div className="flex items-center gap-2">
                                    {(alertConfig.groupingStrategy === 'material_name' || alertConfig.groupingStrategy === 'material_name_vendor') && group.color_hex && (
                                      <span
                                        className="inline-block w-3 h-3 rounded-full border border-border shrink-0"
                                        style={{ backgroundColor: `#${group.color_hex.replace('#', '')}` }}
                                      />
                                    )}
                                    <Label
                                      htmlFor={`group-${group.groupKey}`}
                                      className="cursor-pointer text-sm"
                                    >
                                      {group.groupLabel}
                                    </Label>
                                    <span className="text-xs text-muted-foreground">
                                      ({group.spoolCount} spool{group.spoolCount !== 1 ? 's' : ''})
                                    </span>
                                  </div>
                                </div>
                              ))
                            )}
                          </div>
                        )}
                      </div>

                      <Button
                        onClick={saveAlertSettings}
                        disabled={savingAlerts}
                      >
                        {savingAlerts ? 'Saving...' : 'Save Alert Settings'}
                      </Button>
                    </div>
                  )}

                  {!alertConfig.enabled && (
                    <Button
                      onClick={saveAlertSettings}
                      disabled={savingAlerts}
                      variant="outline"
                      size="sm"
                    >
                      {savingAlerts ? 'Saving...' : 'Save'}
                    </Button>
                  )}
                </CardContent>
              </Card>
            </>
          )}

          {/* QR Code Base URL */}
          <Card>
            <CardHeader>
              <CardTitle>QR Code / NFC URL</CardTitle>
              <CardDescription>
                Override the base URL used in generated QR code labels and NFC tags.
                Leave empty to use the current browser URL automatically.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="space-y-2">
                <Label htmlFor="qrBaseUrl">Base URL</Label>
                <div className="flex gap-2">
                  <Input
                    id="qrBaseUrl"
                    value={qrBaseUrl}
                    onChange={(e) => setQrBaseUrl(e.target.value)}
                    placeholder="e.g., http://192.168.1.100:3000"
                  />
                  <Button
                    onClick={async () => {
                      setSavingQrUrl(true);
                      try {
                        const res = await fetch('/api/settings', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ type: 'qr_base_url', url: qrBaseUrl }),
                        });
                        if (!res.ok) throw new Error();
                        toast.success(qrBaseUrl.trim() ? 'QR base URL saved' : 'QR base URL cleared');
                      } catch {
                        toast.error('Failed to save QR base URL');
                      } finally {
                        setSavingQrUrl(false);
                      }
                    }}
                    disabled={savingQrUrl}
                  >
                    {savingQrUrl ? 'Saving...' : 'Save'}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Useful when accessing SpoolmanSync through a reverse proxy or custom domain.
                  QR codes will link to this URL instead of the browser address bar URL.
                </p>
              </div>
            </CardContent>
          </Card>

        </div>

        {/* Add Printer Dialog */}
        <AddPrinterDialog
          open={addPrinterOpen}
          onOpenChange={setAddPrinterOpen}
          onSuccess={() => {
            fetchPrinters();
            schedulePublishedSensorsRefresh();
          }}
        />
      </main>
    </div>
  );
}

export default function SettingsPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-background">
        <Nav />
        <main className="w-full max-w-2xl mx-auto py-6 px-3 sm:px-4 md:px-6">
          <div className="flex items-center justify-center h-64">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          </div>
        </main>
      </div>
    }>
      <SettingsContent />
    </Suspense>
  );
}
