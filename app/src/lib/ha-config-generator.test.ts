import { describe, it, expect } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { generateHAConfig, mergeAutomations, stripSpoolmanSyncConfig, upsertSecretEntry, addPackagesDirective, HA_SECRET_KEY } from './ha-config-generator';
import type { HAPrinter } from './api/homeassistant';

function bambuPrinter(): HAPrinter {
  return {
    brand: 'bambu_lab',
    entity_id: 'sensor.x1c_print_status',
    name: 'X1C',
    state: 'idle',
    prefix: 'x1c',
    ams_units: [
      {
        entity_id: 'sensor.x1c_ams_1',
        name: 'AMS 1',
        ams_number: 1,
        trays: [
          { entity_id: 'sensor.x1c_ams_1_tray_1', unique_id: 'x1c_ams_1_tray_1', tray_number: 1 },
          { entity_id: 'sensor.x1c_ams_1_tray_2', unique_id: 'x1c_ams_1_tray_2', tray_number: 2 },
        ],
      },
    ],
    external_spools: [],
    current_stage_entity: 'sensor.x1c_current_stage',
    print_weight_entity: 'sensor.x1c_print_weight',
    print_progress_entity: 'sensor.x1c_print_progress',
  };
}

function crealityPrinter(): HAPrinter {
  return {
    brand: 'creality',
    entity_id: 'sensor.ender_print_status',
    name: 'Ender',
    state: 'idle',
    prefix: 'ender',
    ams_units: [],
    external_spools: [
      { entity_id: 'sensor.ender_cfs_external_filament', unique_id: 'ender_ext', tray_number: 0, is_external: true },
    ],
    print_progress_entity: 'sensor.ender_print_progress',
    used_material_entity: 'sensor.ender_used_material_length',
  };
}

/** A single-spool printer: discovery synthesizes its only slot, which has no entity (#68). */
function singleSpoolPrinter(): HAPrinter {
  return {
    ...crealityPrinter(),
    prefix: 'ke',
    entity_id: 'sensor.ke_print_status',
    external_spools: [{ entity_id: 'ke_virtual_external_spool', unique_id: 'ke_virtual_external_spool', tray_number: 0, is_external: true }],
  };
}

type Automation = { id: string; variables?: Record<string, string>; triggers: Array<Record<string, unknown>>; actions: Array<Record<string, unknown>> };

describe('generateHAConfig — usage is not configured in Home Assistant', () => {
  it('generates only tray-change automations', () => {
    const { automationsYaml } = generateHAConfig([bambuPrinter(), crealityPrinter()], 'http://hook');
    const ids = (parseYaml(automationsYaml) as Automation[]).map(a => a.id);
    expect(ids).toEqual(['spoolmansync_tray_change_x1c', 'spoolmansync_tray_change_ender']);
  });

  it('declares no usage helpers, meters or sensors', () => {
    const { configurationAdditions, automationsYaml } = generateHAConfig([bambuPrinter(), crealityPrinter()], 'http://hook');
    expect(Object.keys(parseYaml(configurationAdditions))).toEqual(['rest_command']);
    for (const text of [configurationAdditions, automationsYaml]) {
      expect(text).not.toMatch(/utility_meter|input_number|filament_usage|spool_usage|update_spool/);
    }
  });
});

describe('generateHAConfig — webhook shared secret injection', () => {
  it('injects the X-SpoolmanSync-Token header into the rest_command when a secret is provided', () => {
    const { configurationAdditions } = generateHAConfig([bambuPrinter()], 'http://hook', 'SECRET123');
    const parsed = parseYaml(configurationAdditions);
    expect(parsed.rest_command.spoolmansync_tray_change.headers['X-SpoolmanSync-Token']).toBe('SECRET123');
  });

  it('omits the token header entirely when no secret is provided', () => {
    const { configurationAdditions, secretsYaml } = generateHAConfig([bambuPrinter()], 'http://hook');
    expect(configurationAdditions).not.toContain('X-SpoolmanSync-Token');
    expect(secretsYaml).toBe('');
  });

  it('references the token via !secret and returns a secrets.yaml snippet when useSecrets is enabled (#110)', () => {
    const { configurationAdditions, secretsYaml } = generateHAConfig([bambuPrinter()], 'http://hook', 'SECRET123', { useSecrets: true });
    expect(configurationAdditions).toContain(`X-SpoolmanSync-Token: !secret ${HA_SECRET_KEY}`);
    expect(configurationAdditions).not.toContain('SECRET123');
    expect(secretsYaml).toBe(`${HA_SECRET_KEY}: "SECRET123"\n`);
    expect(parseYaml(secretsYaml)).toEqual({ [HA_SECRET_KEY]: 'SECRET123' });
  });

  it('omits both !secret and secretsYaml when useSecrets is enabled without a secret', () => {
    const { configurationAdditions, secretsYaml } = generateHAConfig([bambuPrinter()], 'http://hook', '', { useSecrets: true });
    expect(configurationAdditions).not.toContain('X-SpoolmanSync-Token');
    expect(secretsYaml).toBe('');
  });
});

describe('upsertSecretEntry (#110)', () => {
  it('creates a valid secrets.yaml from an empty file', () => {
    const res = upsertSecretEntry('', HA_SECRET_KEY, 'abc123');
    expect(res.conflict).toBeNull();
    expect(res.content).toBe('spoolmansync_token: "abc123"\n');
    expect(parseYaml(res.content)).toEqual({ spoolmansync_token: 'abc123' });
  });

  it('appends to an existing secrets.yaml while preserving comments and other keys', () => {
    const existing = '# Home Assistant secrets\nhttp_password: "secret"\n';
    const res = upsertSecretEntry(existing, HA_SECRET_KEY, 'abc123');
    expect(res.conflict).toBeNull();
    expect(res.content).toBe('# Home Assistant secrets\nhttp_password: "secret"\nspoolmansync_token: "abc123"\n');
    expect(parseYaml(res.content)).toEqual({ http_password: 'secret', spoolmansync_token: 'abc123' });
  });

  it('updates an existing spoolmansync_token in place without touching comments or similar keys', () => {
    const existing = [
      '# spoolmansync_token: "commented"',
      'spoolmansync_token_2: "keep"',
      'spoolmansync_token: oldvalue # inline comment',
      'other: "yes"',
      '',
    ].join('\n');
    const res = upsertSecretEntry(existing, HA_SECRET_KEY, 'newvalue');
    expect(res.conflict).toBeNull();
    expect(res.content).toContain('# spoolmansync_token: "commented"');
    expect(parseYaml(res.content)).toEqual({
      spoolmansync_token_2: 'keep',
      spoolmansync_token: 'newvalue',
      other: 'yes',
    });
  });

  it('preserves UTF-8 BOM and CRLF line endings', () => {
    const existing = '\uFEFFother: "1"\r\nspoolmansync_token: "old"\r\n';
    const res = upsertSecretEntry(existing, HA_SECRET_KEY, 'fresh');
    expect(res.conflict).toBeNull();
    expect(res.content).toBe('\uFEFFother: "1"\r\nspoolmansync_token: "fresh"\r\n');
  });

  it('refuses multi-line, duplicate, or non-mapping secrets.yaml files', () => {
    expect(upsertSecretEntry('spoolmansync_token: >\n  old\n', HA_SECRET_KEY, 'x').conflict).toMatch(/multi-line/);
    expect(upsertSecretEntry('spoolmansync_token: "a"\nspoolmansync_token: "b"\n', HA_SECRET_KEY, 'x').conflict).toMatch(/multiple/);
    expect(upsertSecretEntry('- item1\n- item2\n', HA_SECRET_KEY, 'x').conflict).toMatch(/mapping/);
  });

  it('updates quoted keys in place and ignores keys with extra colon suffixes', () => {
    const dq = upsertSecretEntry('"spoolmansync_token": "old"\nother: "1"\n', HA_SECRET_KEY, 'new1');
    expect(dq.conflict).toBeNull();
    expect(parseYaml(dq.content)).toEqual({ spoolmansync_token: 'new1', other: '1' });

    const sq = upsertSecretEntry("'spoolmansync_token': 'old'\nother: '1'\n", HA_SECRET_KEY, 'new2');
    expect(sq.conflict).toBeNull();
    expect(parseYaml(sq.content)).toEqual({ spoolmansync_token: 'new2', other: '1' });

    const colonSuffix = upsertSecretEntry('spoolmansync_token:foo: "keep"\n', HA_SECRET_KEY, 'new3');
    expect(colonSuffix.conflict).toBeNull();
    expect(parseYaml(colonSuffix.content)).toEqual({ 'spoolmansync_token:foo': 'keep', spoolmansync_token: 'new3' });

    // Mixed quoted + unquoted duplicate keys are refused.
    expect(
      upsertSecretEntry('spoolmansync_token: "a"\n"spoolmansync_token": "b"\n', HA_SECRET_KEY, 'x').conflict
    ).toMatch(/multiple/);
  });

  it('allows leading document-start marker and values containing # or column-0 comments after key', () => {
    const withDocStart = upsertSecretEntry('---\nother: "keep"\n', HA_SECRET_KEY, 'tok');
    expect(withDocStart.conflict).toBeNull();
    expect(parseYaml(withDocStart.content)).toEqual({ other: 'keep', spoolmansync_token: 'tok' });

    const withHashInValue = upsertSecretEntry('spoolmansync_token: "abc#def"\n# col-0 comment\nother: "1"\n', HA_SECRET_KEY, 'fresh');
    expect(withHashInValue.conflict).toBeNull();
    expect(withHashInValue.content).toContain('# col-0 comment');
    expect(parseYaml(withHashInValue.content)).toEqual({ spoolmansync_token: 'fresh', other: '1' });

    const withSingleQuotedHash = upsertSecretEntry("spoolmansync_token: 'it''s#ok' # trailing\n", HA_SECRET_KEY, 'fresh2');
    expect(withSingleQuotedHash.conflict).toBeNull();
    expect(parseYaml(withSingleQuotedHash.content)).toEqual({ spoolmansync_token: 'fresh2' });
  });

  it('refuses YAML document-end markers, multi-doc files, and non-mapping top-level lines', () => {
    for (const bad of [
      'other: "1"\n...\n',
      '...\n',
      'other: "1"\n... # end\n',
      'other: "1"\n---\nsecond: "2"\n',
      'bare_scalar\n',
      '!include extra_secrets.yaml\n',
      '- key: val\n',
      '{a: 1}\n',
      '[1, 2]\n',
      'foo # bar: baz\n',
      '  indented_root: "1"\n',
    ]) {
      const res = upsertSecretEntry(bad, HA_SECRET_KEY, 'x');
      expect(res.conflict, bad).not.toBeNull();
      expect(res.content, bad).toBe(bad);
    }
  });

  it('refuses all block scalar headers, unclosed quotes, and indented continuations including indented # lines', () => {
    for (const bad of [
      'spoolmansync_token: |\n  old\n',
      'spoolmansync_token: |-\n  old\n',
      'spoolmansync_token: |+\n  old\n',
      'spoolmansync_token: |2\n  old\n',
      'spoolmansync_token: |-2\n  old\n',
      'spoolmansync_token: |2-\n  old\n',
      'spoolmansync_token: >2+\n  old\n',
      'spoolmansync_token: >+2 # comment\n  old\n',
      'spoolmansync_token: |2-\n',
      'spoolmansync_token: "unclosed\n',
      'spoolmansync_token: "escaped\\"\n',
      "spoolmansync_token: 'unclosed\n",
      "spoolmansync_token: 'escaped''\n",
      'spoolmansync_token: |\n  # hash inside block scalar\nother: "1"\n',
      'spoolmansync_token:\n  # indented hash line\nother: "1"\n',
      'spoolmansync_token: "old"\n  # indented comment\nother: "1"\n',
      'spoolmansync_token:\n# col-0 comment\n  nested: "val"\n',
    ]) {
      const res = upsertSecretEntry(bad, HA_SECRET_KEY, 'x');
      expect(res.conflict, bad).toMatch(/multi-line/);
      expect(res.content, bad).toBe(bad);
    }
  });

  it('addPackagesDirective conflict messages do not contain em or en dashes', () => {
    const res = addPackagesDirective('homeassistant: !include ha_settings.yaml\n');
    expect(res.conflict).not.toBeNull();
    expect(res.conflict).not.toMatch(/[—–]/);
  });
});

describe('generateHAConfig — tray-change automation', () => {
  it('passes the current print state to the webhook, for both brands', () => {
    for (const printer of [bambuPrinter(), crealityPrinter()]) {
      const { automationsYaml } = generateHAConfig([printer], 'http://hook');
      const [automation] = parseYaml(automationsYaml) as Automation[];
      const rest = automation.actions.find(a => a.action === 'rest_command.spoolmansync_tray_change') as { data: Record<string, string> };
      expect(rest.data.current_print_state).toContain('states(');
    }
  });

  it('encodes every payload value with to_json, so a quote in a filament name stays valid JSON', () => {
    const { configurationAdditions } = generateHAConfig([bambuPrinter()], 'http://hook');
    const payload = parseYaml(configurationAdditions).rest_command.spoolmansync_tray_change.payload as string;
    for (const field of ['tray_entity_id', 'tray_uuid', 'name', 'material', 'color', 'current_print_state']) {
      expect(payload).toContain(`"${field}": {{ ${field} | default('') | to_json }}`);
    }
  });

  it('never triggers on the synthesized slot of a single-spool printer, which has no entity', () => {
    const cfg = generateHAConfig([singleSpoolPrinter(), bambuPrinter()], 'http://hook');
    expect(cfg.automationsYaml).not.toContain('ke_virtual_external_spool');
    expect((parseYaml(cfg.automationsYaml) as Automation[]).map(a => a.id)).toEqual(['spoolmansync_tray_change_x1c']);
    // It still counts: a spool can be assigned to it and its usage is tracked.
    expect(cfg.printerCount).toBe(2);
  });

  it('returns empty config for no printers', () => {
    const cfg = generateHAConfig([], 'http://hook');
    expect(cfg.automationsYaml).toBe('[]');
    expect(cfg.printerCount).toBe(0);
    expect(cfg.trayCount).toBe(0);
  });
});

/**
 * Creality's `rfid` attribute is a MATERIAL-TYPE code (PLA 00001, PETG 00003,
 * ...) shared by every spool of that material, not a per-spool serial. Sending
 * it as tray_uuid made SpoolmanSync auto-assign whichever spool last carried
 * that code. Bambu's tray_uuid IS a per-spool serial and must keep flowing.
 */
describe('generateHAConfig — tray_uuid is Bambu-only', () => {
  const restData = (printer: HAPrinter) => {
    const [automation] = parseYaml(generateHAConfig([printer], 'http://hook').automationsYaml) as Automation[];
    return { automation, data: (automation.actions.find(a => a.action === 'rest_command.spoolmansync_tray_change') as { data: Record<string, string> }).data };
  };

  it('Creality sends an empty tray_uuid and logs the material code only for diagnostics', () => {
    const { automation, data } = restData(crealityPrinter());
    expect(data.tray_uuid).toBe('');
    expect(automation.variables?.material_code).toContain("'rfid'");
    expect('tray_uuid' in (automation.variables ?? {})).toBe(false);
  });

  it('Bambu keeps sending its real per-spool serial', () => {
    expect(restData(bambuPrinter()).data.tray_uuid).toBe('{{ tray_uuid }}');
  });
});

describe('generateHAConfig — Creality empty CFS slot detection (#123)', () => {
  it('allows Creality live empty slots (state unknown + attributes.state == 0 + blank metadata) while blocking offline unknown', () => {
    const { automationsYaml } = generateHAConfig([crealityPrinter()], 'http://hook');
    const [automation] = parseYaml(automationsYaml) as Array<Automation & { conditions: Array<{ value_template: string }> }>;
    const availabilityCond = automation.conditions[0].value_template;
    const debounceCond = automation.conditions[1].value_template;

    expect(availabilityCond).toContain("trigger.to_state.state == 'unknown'");
    expect(availabilityCond).toContain("(trigger.to_state.attributes.get('state') | string) == '0'");
    expect(availabilityCond).toContain("trigger.to_state.attributes.get('name')");
    expect(availabilityCond).toContain("trigger.to_state.attributes.get('type')");
    expect(availabilityCond).toContain("trigger.to_state.attributes.get('vendor')");

    // Also catches transitions on generic slots whose name stays blank while type/state change.
    expect(debounceCond).toContain("attributes.get('type', '')");
    expect(debounceCond).toContain("(trigger.to_state.attributes.get('state') | string == '0') != (trigger.from_state.attributes.get('state') | string == '0')");

    // None attributes must render as empty string rather than literal "None".
    expect(automation.variables?.name).toContain("default('', true)");
    expect(automation.variables?.material).toContain("default('', true)");
    expect(automation.variables?.color).toContain("default('', true)");
    expect(automation.variables?.material_code).toContain("default('', true)");
  });

  it('keeps Bambu availability guard strict against unknown states and preserves default() behavior', () => {
    const { automationsYaml } = generateHAConfig([bambuPrinter()], 'http://hook');
    const [automation] = parseYaml(automationsYaml) as Array<Automation & { conditions: Array<{ value_template: string }> }>;
    const availabilityCond = automation.conditions[0].value_template;

    expect(availabilityCond).toContain("trigger.to_state.state not in ['unavailable', 'unknown']");
    expect(availabilityCond).not.toContain("trigger.to_state.state == 'unknown'");
    // Bambu keeps plain default('') so a missing name attribute stays None/transient rather than becoming empty.
    expect(automation.variables?.tray_uuid).toContain("default('')");
    expect(automation.variables?.name).toContain("default('')");
    expect(automation.variables?.name).not.toContain("default('', true)");
  });
});

describe('mergeAutomations', () => {
  const ours = generateHAConfig([bambuPrinter()], 'http://hook').automationsYaml;
  const user = (id: string) => `- id: '${id}'\n  alias: ${id}\n  triggers: []\n  actions: []`;

  it('replaces our automations and keeps the user\'s, including ones written after ours', () => {
    const before = [user('mine_1'), ours.trim(), user('mine_2')].join('\n');
    const ids = (parseYaml(mergeAutomations(before, ours)) as Automation[]).map(a => a.id);
    expect(ids).toEqual(['mine_1', 'mine_2', 'spoolmansync_tray_change_x1c']);
  });

  it('drops the usage automation older versions generated, and its banner', () => {
    const legacy = `# =============================================================================\n# SpoolmanSync Automation: Track Spool Usage\n# =============================================================================\n- id: 'spoolmansync_update_spool_x1c'\n  alias: old\n  triggers: []\n  actions: []`;
    const merged = mergeAutomations(`${user('mine_1')}\n${legacy}`, ours);
    expect(merged).not.toContain('update_spool');
    expect(merged).not.toContain('Track Spool Usage');
    expect((parseYaml(merged) as Automation[]).map(a => a.id)).toEqual(['mine_1', 'spoolmansync_tray_change_x1c']);
  });

  it('keeps a user automation whose id merely starts with spoolmansync_', () => {
    const merged = mergeAutomations(user('spoolmansync_my_own'), ours);
    expect((parseYaml(merged) as Automation[]).map(a => a.id)).toContain('spoolmansync_my_own');
  });

  it('leaves a valid empty list when nothing is generated', () => {
    expect(parseYaml(mergeAutomations('', ''))).toEqual([]);
    expect(parseYaml(mergeAutomations(ours, ''))).toEqual([]);
  });
});

describe('stripSpoolmanSyncConfig', () => {
  // The block versions before packages appended (embedded mode, older add-ons).
  const legacy = `
# =============================================================================
# SpoolmanSync Configuration
# Auto-generated for printer(s): x1c
# =============================================================================

# Helper to track last active tray per printer
input_number:
  spoolmansync_x1c_last_tray:
    name: "SpoolmanSync x1c Last Tray"
    min: -1
    max: 99
    step: 1

# Utility meter to track filament usage per printer
utility_meter:
  spoolmansync_x1c_filament_usage_meter:
    unique_id: spoolmansync-x1c-filament-usage-meter
    source: sensor.spoolmansync_x1c_filament_usage
    always_available: true

# REST commands to send updates to SpoolmanSync webhook
rest_command:
  spoolmansync_update_spool:
    url: "http://hook"
    method: POST
  spoolmansync_tray_change:
    url: "http://hook"
    method: POST

# Template sensors for filament tracking
template:
  - sensor:
      # x1c: Calculate filament usage during print
      - name: "SpoolmanSync x1c Filament Usage"
        unique_id: spoolmansync-x1c-filament-usage
        state: >
          {{ states('sensor.x1c_print_weight') | float(0) }}
      - name: "SpoolmanSync x1c Active Tray"
        unique_id: spoolmansync-x1c-active-tray
        state: >
          {# Check AMS1 trays #}
          11
`;
  const base = 'homeassistant:\n  name: Home\n\nfrontend:\n';

  it('removes the whole block', () => {
    expect(stripSpoolmanSyncConfig(base + legacy)).toBe(base);
  });

  it('keeps the user\'s own keys written after it, including ones named like ours', () => {
    const userBlocks = '# My own helpers\ninput_number:\n  bedroom_fan:\n    min: 0\n    max: 3\n\ntemplate:\n  - sensor:\n      - name: Mine\n        unique_id: my-sensor\n        state: "1"\n';
    const stripped = stripSpoolmanSyncConfig(base + legacy + '\n' + userBlocks);
    expect(stripped).not.toContain('spoolmansync');
    expect(stripped).toContain(userBlocks.trim());
    expect(parseYaml(stripped)).toMatchObject({ input_number: { bedroom_fan: { max: 3 } } });
  });

  it('preserves CRLF line endings', () => {
    const crlf = (base + legacy + 'sensor: []\n').replace(/\n/g, '\r\n');
    expect(stripSpoolmanSyncConfig(crlf)).toBe((base + '\nsensor: []\n').replace(/\n/g, '\r\n'));
  });

  it('leaves a config without the block untouched', () => {
    expect(stripSpoolmanSyncConfig(base)).toBe(base);
  });
});
