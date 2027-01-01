import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  BASE_AGENT_CONFIG_CAPABILITY_CONTRACT,
  CAPABILITY_KEYS,
  RUNTIME_SETTINGS,
  getCapabilitySupport,
} from '../capabilityContract.js';

describe('capabilityContract', () => {
  it('matches runtime support to the settings the runtime accepts', () => {
    for (const key of CAPABILITY_KEYS) {
      const settings: readonly string[] = RUNTIME_SETTINGS[key];
      const support = getCapabilitySupport('runtime', key);
      expect(support === 'enforced', key).toBe(settings.includes(key));
      expect(support === 'set_elsewhere', key).toBe(settings.length > 0 && !settings.includes(key));
      if (!settings.length) expect(support, key).toBe('accepted_but_deferred');
    }
  });

  it('is the table the guide prints', () => {
    const guide = readFileSync(new URL('../../../../docs/API_PATHS.md', import.meta.url), 'utf8').split('\n');
    for (const key of CAPABILITY_KEYS) {
      const row = guide.find((line) => line.startsWith(`| \`${key}\` |`)) ?? '';
      const cells = row.split('|').map((cell) => cell.trim());
      const support = (['agent', 'generation', 'runtime', 'gmi'] as const)
        .map((surface) => getCapabilitySupport(surface, key).replace(/_/g, ' '));
      expect(cells.slice(2, 6), key).toEqual(support);
      for (const setting of RUNTIME_SETTINGS[key]) expect(cells[6], key).toContain(`\`${setting}\``);
    }
  });

  it('classifies lightweight agent emergent support as deferred', () => {
    expect(getCapabilitySupport('agent', 'emergent')).toBe('accepted_but_deferred');
  });

  it('classifies runtime emergent support as enforced', () => {
    expect(getCapabilitySupport('runtime', 'emergent')).toBe('enforced');
  });

  it('classifies generation helper tool support as enforced', () => {
    expect(getCapabilitySupport('generation', 'tools')).toBe('enforced');
  });

  it('covers representative shared config keys', () => {
    expect(BASE_AGENT_CONFIG_CAPABILITY_CONTRACT.guardrails.agent).toBeDefined();
    expect(BASE_AGENT_CONFIG_CAPABILITY_CONTRACT.permissions.runtime).toBeDefined();
    expect(BASE_AGENT_CONFIG_CAPABILITY_CONTRACT.discovery.agent).toBeDefined();
  });
});
