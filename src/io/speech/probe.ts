import type { SpeechProviderCatalogEntry } from './types.js';

/** A module resolver supplied by a host or test. */
export type ModuleImporter = (specifier: string) => Promise<unknown>;

/** Availability of the provider's declared local requirements. */
export interface SpeechProviderProbe {
  /** The catalogue ID that was checked. */
  id: string;
  /** Whether the provider has all declared requirements. */
  usable: boolean;
  /** Missing environment variable, package and executable names. */
  missing: { keys: string[]; packages: string[]; binaries: string[] };
}

/** Dependency checks a host can supply without opening a speech session. */
export interface SpeechProviderProbeOptions {
  /** Environment source. Defaults to the process environment when present. */
  env?: Record<string, string | undefined>;
  /** Optional package resolver. Defaults to dynamic import. */
  importer?: ModuleImporter;
  /** Checks whether a declared executable is on the host's PATH. */
  which?: (binary: string) => Promise<boolean>;
}

async function missingResources(
  names: readonly string[],
  exists: (name: string) => Promise<boolean>,
): Promise<string[]> {
  const found = await Promise.all(names.map(async (name) => {
    try {
      return await exists(name);
    } catch {
      return false;
    }
  }));
  return names.filter((_, index) => !found[index]);
}

/** Checks configuration and optional dependencies without opening a session or sending a credential. */
export async function probeSpeechProvider(
  entry: SpeechProviderCatalogEntry,
  options: SpeechProviderProbeOptions = {},
): Promise<SpeechProviderProbe> {
  const env = options.env ?? globalThis.process?.env ?? {};
  const importer = options.importer ?? ((specifier) => import(/* @vite-ignore */ specifier));
  const which = options.which ?? (async () => false);
  const keys = entry.envVars.filter((name) => !env[name]?.trim());
  const [packages, binaries] = await Promise.all([
    missingResources(entry.peers ?? [], async (name) => {
      await importer(name);
      return true;
    }),
    missingResources(entry.binaries ?? [], which),
  ]);
  return {
    id: entry.id,
    usable: entry.available !== false && keys.length === 0 && packages.length === 0 && binaries.length === 0,
    missing: { keys, packages, binaries },
  };
}
