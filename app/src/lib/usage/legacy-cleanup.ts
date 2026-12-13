/**
 * Entities the YAML usage tracking of earlier versions created in Home
 * Assistant. Once that YAML is gone they stay in HA's entity registry as
 * unavailable "restored" entries that look like something to repair, so they
 * are removed. Only orphans are touched: while the old YAML is still loaded
 * the entities are live and left alone.
 */
import type { HAState, HomeAssistantClient } from '@/lib/api/homeassistant';

const LEGACY: Array<[platform: string, uniqueId: RegExp]> = [
  ['automation', /^spoolmansync_(?:update_spool|tray_change)_\w+$/],
  ['input_number', /^spoolmansync_\w+_last_tray$/],
  ['template', /^spoolmansync-.+-(?:filament-usage|active-tray)$/],
  ['utility_meter', /^spoolmansync-.+-filament-usage-meter/],
];

/** Returns the entity ids removed. */
export async function removeLegacyEntities(ha: HomeAssistantClient): Promise<string[]> {
  const { entities } = await ha.getEntityAndDeviceRegistry();
  const candidates = entities.filter(e =>
    LEGACY.some(([platform, uid]) => e.platform === platform && uid.test(e.unique_id))
  );
  if (candidates.length === 0) return [];

  const candidateIds = candidates.map(c => c.entity_id);
  const states: HAState[] = typeof ha.getStatesForEntities === 'function'
    ? await ha.getStatesForEntities(candidateIds)
    : await ha.getStates();

  const orphans = new Set(
    states
      .filter(s => s.attributes?.restored === true)
      .map(s => s.entity_id)
  );
  const ids = candidateIds.filter(id => orphans.has(id));
  if (ids.length === 0) return [];
  await ha.removeRegistryEntities(ids);
  return ids;
}
