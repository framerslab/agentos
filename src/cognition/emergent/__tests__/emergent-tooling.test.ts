/**
 * @fileoverview The precedence of `resolveEmergentTooling`: the runtime's
 * `emergent` flag first, then `emergentConfig.enabled: false`, then the
 * `emergentConfig` switches.
 */

import { describe, expect, it } from 'vitest';
import { resolveEmergentTooling, type EmergentToolingConfig, type EmergentToolingDecision } from '../emergentTooling.js';
import { DEFAULT_SELF_IMPROVEMENT_CONFIG } from '../SelfImprovementConfig.js';

/** The self-improvement settings with their switch on. */
const SELF_IMPROVEMENT_ON = { ...DEFAULT_SELF_IMPROVEMENT_CONFIG, enabled: true };

const ALL_SWITCHES = [
  'emergentConfig.enabled',
  'emergentConfig.allowSandboxTools',
  'emergentConfig.selfImprovement.enabled',
] as const;

const ROWS: Array<{ title: string; config: EmergentToolingConfig; decision: EmergentToolingDecision }> = [
  {
    title: 'nothing set is off',
    config: {},
    decision: { enabled: false, enabledBy: [], notApplied: [] },
  },
  {
    title: 'an emergentConfig with no switch set is off',
    config: { emergentConfig: { maxSessionTools: 3, allowSandboxTools: false } },
    decision: { enabled: false, enabledBy: [], notApplied: [] },
  },
  {
    title: 'emergent: true is on',
    config: { emergent: true },
    decision: { enabled: true, enabledBy: ['emergent'], notApplied: [] },
  },
  {
    title: 'emergent: true is on beside emergentConfig.enabled: false',
    config: { emergent: true, emergentConfig: { enabled: false } },
    decision: { enabled: true, enabledBy: ['emergent'], notApplied: [] },
  },
  {
    title: 'emergentConfig.enabled is on',
    config: { emergentConfig: { enabled: true } },
    decision: { enabled: true, enabledBy: ['emergentConfig.enabled'], notApplied: [] },
  },
  {
    title: 'emergentConfig.allowSandboxTools is on',
    config: { emergentConfig: { allowSandboxTools: true } },
    decision: { enabled: true, enabledBy: ['emergentConfig.allowSandboxTools'], notApplied: [] },
  },
  {
    title: 'emergentConfig.selfImprovement.enabled is on',
    config: { emergentConfig: { selfImprovement: SELF_IMPROVEMENT_ON } },
    decision: { enabled: true, enabledBy: ['emergentConfig.selfImprovement.enabled'], notApplied: [] },
  },
  {
    title: 'emergentConfig.selfImprovement with enabled alone is on',
    config: { emergentConfig: { selfImprovement: { enabled: true } } },
    decision: { enabled: true, enabledBy: ['emergentConfig.selfImprovement.enabled'], notApplied: [] },
  },
  {
    title: 'a self-improvement section with no switch is off',
    config: { emergentConfig: { selfImprovement: { workflows: { maxSteps: 4 } } } },
    decision: { enabled: false, enabledBy: [], notApplied: [] },
  },
  {
    title: 'a null emergent leaves the decision to emergentConfig',
    config: { emergent: null, emergentConfig: { allowSandboxTools: true } },
    decision: { enabled: true, enabledBy: ['emergentConfig.allowSandboxTools'], notApplied: [] },
  },
  {
    title: 'emergent: false is off and names every switch it left unapplied',
    config: {
      emergent: false,
      emergentConfig: { enabled: true, allowSandboxTools: true, selfImprovement: SELF_IMPROVEMENT_ON },
    },
    decision: { enabled: false, enabledBy: [], disabledBy: 'emergent', notApplied: [...ALL_SWITCHES] },
  },
  {
    title: 'emergent: false with no switch set is off with nothing unapplied',
    config: { emergent: false },
    decision: { enabled: false, enabledBy: [], disabledBy: 'emergent', notApplied: [] },
  },
  {
    title: 'emergentConfig.enabled: false is off beside the other switches',
    config: { emergentConfig: { enabled: false, allowSandboxTools: true, selfImprovement: SELF_IMPROVEMENT_ON } },
    decision: {
      enabled: false,
      enabledBy: [],
      disabledBy: 'emergentConfig.enabled',
      notApplied: ['emergentConfig.allowSandboxTools', 'emergentConfig.selfImprovement.enabled'],
    },
  },
  {
    title: 'a null emergentConfig is off',
    config: { emergentConfig: null },
    decision: { enabled: false, enabledBy: [], notApplied: [] },
  },
];

describe('resolveEmergentTooling', () => {
  for (const row of ROWS) {
    it(row.title, () => {
      expect(resolveEmergentTooling(row.config)).toEqual(row.decision);
    });
  }
});
