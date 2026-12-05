import { NextRequest, NextResponse } from 'next/server';
import {
  getAlertConfig,
  saveAlertConfig,
  getActiveAlerts,
  checkAndUpdateAlerts,
  getAvailableGroups,
  AlertConfig,
} from '@/lib/alerts';
import {
  getRunoutConfig,
  saveRunoutConfig,
  getActiveRunoutWarnings,
  clearAllRunoutWarnings,
  normalizeRunoutConfig,
} from '@/lib/runout-guard';
import {
  getMoistureConfig,
  saveMoistureConfig,
  getActiveHumidityAlerts,
  normalizeMoistureConfig,
  syncHumidityAlerts,
} from '@/lib/moisture';
import { parseJsonObject } from '@/lib/url-safety';

export async function GET(request: NextRequest) {
  try {
    const [config, alerts, runoutConfig, runoutWarnings, moistureConfig, humidityAlerts] = await Promise.all([
      getAlertConfig(),
      getActiveAlerts(),
      getRunoutConfig(),
      getActiveRunoutWarnings(),
      getMoistureConfig(),
      getActiveHumidityAlerts(),
    ]);
    const strategyParam = request.nextUrl.searchParams.get('strategy');
    const strategy = strategyParam && ['material', 'material_name', 'material_name_vendor'].includes(strategyParam)
      ? strategyParam as AlertConfig['groupingStrategy']
      : config.groupingStrategy;
    const availableGroups = await getAvailableGroups(strategy);
    return NextResponse.json({
      config,
      alerts,
      availableGroups,
      runoutConfig,
      runoutWarnings,
      moistureConfig,
      humidityAlerts,
    });
  } catch (error) {
    console.error('Failed to get alerts:', error);
    return NextResponse.json({ error: 'Failed to get alerts' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const parsed = await parseJsonObject(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const body = parsed.data;

    if (body.type === 'runout_guard') {
      const runoutConfig = normalizeRunoutConfig(body);
      await saveRunoutConfig(runoutConfig);
      if (!runoutConfig.enabled) {
        await clearAllRunoutWarnings();
      }
      return NextResponse.json({
        success: true,
        runoutConfig,
        ...(runoutConfig.enabled ? {} : { runoutWarnings: [] }),
      });
    }

    if (body.type === 'moisture') {
      const rawOverride = body.overrideMaxHumidity;
      if (
        rawOverride !== undefined &&
        rawOverride !== null &&
        (typeof rawOverride !== 'number' || !Number.isFinite(rawOverride) || rawOverride < 5 || rawOverride > 95)
      ) {
        return NextResponse.json(
          { error: 'overrideMaxHumidity must be a number between 5 and 95 (or null)' },
          { status: 400 }
        );
      }
      const moistureConfig = normalizeMoistureConfig(body);
      await saveMoistureConfig(moistureConfig);
      if (!moistureConfig.enabled) {
        await syncHumidityAlerts([]);
      }
      return NextResponse.json({
        success: true,
        moistureConfig,
        ...(moistureConfig.enabled ? {} : { humidityAlerts: [] }),
      });
    }

    if (typeof body.thresholdValue !== 'number' || !Number.isFinite(body.thresholdValue) || body.thresholdValue < 0) {
      return NextResponse.json(
        { error: 'thresholdValue must be a non-negative finite number' },
        { status: 400 }
      );
    }

    const groupingStrategy: AlertConfig['groupingStrategy'] =
      typeof body.groupingStrategy === 'string' &&
      ['material', 'material_name', 'material_name_vendor'].includes(body.groupingStrategy)
        ? (body.groupingStrategy as AlertConfig['groupingStrategy'])
        : 'material';

    const config: AlertConfig = {
      enabled: Boolean(body.enabled),
      thresholdType: body.thresholdType === 'grams' ? 'grams' : 'percentage',
      thresholdValue: body.thresholdValue,
      groupingStrategy,
      monitoredGroups: Array.isArray(body.monitoredGroups)
        ? body.monitoredGroups.filter((g: unknown): g is string => typeof g === 'string')
        : undefined,
    };

    await saveAlertConfig(config);

    // Immediately re-evaluate alerts with new config
    const alerts = await checkAndUpdateAlerts();

    return NextResponse.json({ success: true, config, alerts });
  } catch (error) {
    console.error('Failed to save alert config:', error);
    return NextResponse.json({ error: 'Failed to save alert config' }, { status: 500 });
  }
}
