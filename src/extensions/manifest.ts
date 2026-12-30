import type { ExtensionDescriptor, ExtensionLifecycleContext, ExtensionSourceMetadata } from './types';
import type { ISharedServiceRegistry } from './ISharedServiceRegistry';

/** Where to get a pack. A factory can return `null` to skip an optional pack. */
export type ExtensionPackResolver =
  | { package: string; version?: string }
  | { module: string }
  | { factory: () => Promise<ExtensionPack | null> | ExtensionPack | null };

/** A pack resolver and its startup and registration settings. Packs are optional by default. */
export type ExtensionPackManifestEntry = ExtensionPackResolver & {
  /**
   * Priority applied to descriptors emitted by this pack unless they override it individually.
   */
  priority?: number;
  /**
   * Allows enabling/disabling the entire pack via manifest.
   */
  enabled?: boolean;
  /**
   * When true, AgentOS refuses to start if this enabled pack fails to load or
   * cannot be resolved, including when its factory returns null.
   */
  required?: boolean;
  /**
   * Optional configuration payload passed to the pack factory.
   */
  options?: Record<string, unknown>;
  /**
   * Identifier for diagnostics (e.g. file path within manifest).
   */
  identifier?: string;
};

/** Ordered pack entries and descriptor overrides for the extension manager. */
export interface ExtensionManifest {
  packs: ExtensionPackManifestEntry[];
  overrides?: ExtensionOverrides;
}

export interface ExtensionOverrides {
  tools?: Record<string, DescriptorOverride>;
  guardrails?: Record<string, DescriptorOverride>;
  responses?: Record<string, DescriptorOverride>;
}

export interface DescriptorOverride {
  enabled?: boolean;
  priority?: number;
  options?: Record<string, unknown>;
}

export interface ExtensionPackContext {
  manifestEntry?: ExtensionPackManifestEntry;
  source?: ExtensionSourceMetadata;
  options?: Record<string, unknown>;
  logger?: import('../logging/ILogger').ILogger;
  getSecret?: (secretId: string) => string | undefined;
  services?: ISharedServiceRegistry;
}

export interface ExtensionPack {
  name: string;
  version?: string;
  descriptors: ExtensionDescriptor[];
  onActivate?: ((context: ExtensionLifecycleContext) => Promise<void> | void) | (() => Promise<void> | void);
  onDeactivate?: ((context: ExtensionLifecycleContext) => Promise<void> | void) | (() => Promise<void> | void);
}
