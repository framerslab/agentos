/**
 * @file emergentTooling.ts
 * Whether a runtime configuration turns emergent tooling on. The full runtime
 * reads its `emergent` flag and its `emergentConfig` through this one function,
 * and registers `forge_tool` when it answers `enabled`.
 */

import type { EmergentConfigOverrides } from './types.js';

/** The registered id of the runtime tool that creates forged tools. */
export const FORGE_TOOL_ID = 'com.framers.emergent.forge-tool';

/**
 * The `emergentConfig` switches that ask for emergent tooling, as a host
 * writes them: the engine's master switch, code forging, and the
 * self-improvement tools.
 */
export const EMERGENT_CONFIG_SWITCHES = [
  'emergentConfig.enabled',
  'emergentConfig.allowSandboxTools',
  'emergentConfig.selfImprovement.enabled',
] as const;

/** One of {@link EMERGENT_CONFIG_SWITCHES}. */
export type EmergentConfigSwitch = (typeof EMERGENT_CONFIG_SWITCHES)[number];

/** The fields of a runtime configuration {@link resolveEmergentTooling} reads. */
export interface EmergentToolingConfig {
  /** The runtime's flag: `true` turns emergent tooling on, `false` keeps it off, unset leaves it to `emergentConfig`. */
  emergent?: boolean | null;
  /**
   * The engine's settings. With `emergent` unset, a switch set to `true` here turns emergent tooling on, unless
   * `enabled` is `false`.
   */
  emergentConfig?: EmergentConfigOverrides | null;
}

/** What {@link resolveEmergentTooling} decided, and from which fields. */
export interface EmergentToolingDecision {
  /** Whether the runtime builds the emergent engine and registers `forge_tool`. */
  enabled: boolean;
  /** The fields that turned it on: `'emergent'`, or the `emergentConfig` switches set to `true`. Empty when off. */
  enabledBy: Array<'emergent' | EmergentConfigSwitch>;
  /** The explicit setting that keeps it off; absent when it is on, or when no field asked for it. */
  disabledBy?: 'emergent' | 'emergentConfig.enabled';
  /** The `emergentConfig` switches set to `true` that an explicit off left unapplied. Empty when on. */
  notApplied: EmergentConfigSwitch[];
}

/**
 * Decides whether a runtime configuration turns emergent tooling on.
 *
 * - `emergent: true` turns it on, whatever `emergentConfig` holds.
 * - `emergent: false` keeps it off, whatever `emergentConfig` holds.
 * - With `emergent` unset, `emergentConfig.enabled: false` keeps it off; otherwise it is on when `emergentConfig`
 *   sets `enabled`, `allowSandboxTools` or `selfImprovement.enabled` to `true`.
 *
 * A switch an explicit off left unapplied is named in `notApplied`, so the runtime can say so in its log.
 *
 * @param config - The runtime's `emergent` flag and `emergentConfig`.
 * @returns The decision and the fields behind it.
 */
export function resolveEmergentTooling(config: EmergentToolingConfig): EmergentToolingDecision {
  const settings = config.emergentConfig ?? undefined;
  const switches: EmergentConfigSwitch[] = [];
  if (settings?.enabled === true) switches.push('emergentConfig.enabled');
  if (settings?.allowSandboxTools === true) switches.push('emergentConfig.allowSandboxTools');
  if (settings?.selfImprovement?.enabled === true) switches.push('emergentConfig.selfImprovement.enabled');

  if (config.emergent) {
    return { enabled: true, enabledBy: ['emergent'], notApplied: [] };
  }
  if (config.emergent === false) {
    return { enabled: false, enabledBy: [], disabledBy: 'emergent', notApplied: switches };
  }
  if (settings?.enabled === false) {
    return { enabled: false, enabledBy: [], disabledBy: 'emergentConfig.enabled', notApplied: switches };
  }
  if (switches.length > 0) {
    return { enabled: true, enabledBy: switches, notApplied: [] };
  }
  return { enabled: false, enabledBy: [], notApplied: [] };
}
