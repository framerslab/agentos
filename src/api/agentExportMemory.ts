import { INSTANCE_MARKER_KEY } from './agentExportRedact.js';

/** Set on a handle built with the folder preset's wiki lifecycle. */
export const FOLDER_PRESET_EXPORT = Symbol('folderPresetExport');

type MarkerName = 'WikiTombstoneKey' | 'WikiScreen' | 'WikiMemoryPolicy' | 'WikiUserId' | 'StorageAdapter';
type Protection = readonly [path: readonly [string] | readonly [string, string], marker: MarkerName];

const PROTECTIONS: readonly Protection[] = [
  [['tombstoneKey'], 'WikiTombstoneKey'],
  [['screen'], 'WikiScreen'],
  [['memoryPolicy'], 'WikiMemoryPolicy'],
  [['tombstoneCopy', 'adapter'], 'StorageAdapter'],
  [['soulStore', 'adapter'], 'StorageAdapter'],
  [['sharedMemory', 'as'], 'WikiUserId'],
  [['legacyMemory', 'attributeTo'], 'WikiUserId'],
];
const MARKER_NAMES = new Set<string>(PROTECTIONS.map(([, marker]) => marker));

const PRESET_SETTINGS = [
  'pendingWritesTimeoutMs', 'sharedMemory', 'compile', 'memoryPolicy', 'screen', 'retention',
  'tombstoneKey', 'tombstoneCopy', 'legacyMemory', 'soulStore', 'sendUserIdToProvider', 'emotionalStamp',
];

const isRecord = (value: unknown): value is object => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Reads declarations of known settings without invoking accessors on host options. */
function descriptorOf(holder: object, name: string): PropertyDescriptor | undefined {
  for (let source: object | null = holder; source !== null && source !== Object.prototype; source = Object.getPrototypeOf(source)) {
    const descriptor = Object.getOwnPropertyDescriptor(source, name);
    if (descriptor !== undefined) return descriptor;
  }
  return undefined;
}

function present(descriptor: PropertyDescriptor | undefined): descriptor is PropertyDescriptor {
  return descriptor !== undefined && (!('value' in descriptor) || descriptor.value !== undefined);
}

function copyOf<T extends object>(source: T): T {
  const descriptors = Object.getOwnPropertyDescriptors(source);
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = Reflect.get(descriptors, key) as PropertyDescriptor;
    descriptor.configurable = true;
    if ('value' in descriptor) descriptor.writable = true;
  }
  return Object.defineProperties({}, descriptors) as T;
}

function put(holder: object, name: string, value: unknown): void {
  Object.defineProperty(holder, name, { value, configurable: true, enumerable: true, writable: true });
}

/** Replaces protected values before the general exporter reads or serializes the configuration. */
export function markMemoryProtections<T extends object>(config: T): T {
  let marked: T | undefined;
  const target = () => (marked ??= copyOf(config));
  for (const [[name, field], kind] of PROTECTIONS) {
    const entry = descriptorOf(config, name);
    if (!present(entry)) continue;
    const marker = { [INSTANCE_MARKER_KEY]: kind };
    if (field === undefined) {
      put(target(), name, marker);
    } else if (!('value' in entry)) {
      put(target(), name, { [field]: marker });
    } else if (isRecord(entry.value) && present(descriptorOf(entry.value, field))) {
      const container = copyOf(entry.value);
      put(container, field, marker);
      put(target(), name, container);
    }
  }
  return marked ?? config;
}

/** Marks protections on configured seats while preserving the roster's existing shape. */
export function markSeatMemoryProtections<T extends object>(roster: T, configuredSeats?: object): T {
  let marked: T | undefined;
  for (const [name, entry] of Object.entries(Object.getOwnPropertyDescriptors(roster))) {
    if (!entry.enumerable) continue;
    if (!('value' in entry)) {
      // Resolve a seat from the construction snapshot before the export copier can invoke its getter.
      const seat = configuredSeats && Object.getOwnPropertyDescriptor(configuredSeats, name)?.value;
      put((marked ??= copyOf(roster)), name, seat);
      continue;
    }
    const { value } = entry;
    if (!isRecord(value)) continue;
    const seat = markMemoryProtections(value);
    if (seat !== value) put((marked ??= copyOf(roster)), name, seat);
  }
  return marked ?? roster;
}

/** Protects the copy of the roster embedded in the main config. */
export function markConfigRoster<T extends object>(config: T, configuredSeats: object): T {
  const roster = Object.getOwnPropertyDescriptor(config, 'agents');
  if (!roster?.enumerable) return config;
  let marked = configuredSeats;
  if ('value' in roster) {
    if (!isRecord(roster.value)) return config;
    marked = markSeatMemoryProtections(roster.value, configuredSeats);
    if (marked === roster.value) return config;
  }
  const copy = copyOf(config);
  put(copy, 'agents', marked);
  return copy;
}

/** JSON pointers whose exported protection markers still need runtime values. */
export function memoryMarkersLeft(config: unknown, base: string): string[] {
  if (!isRecord(config)) return [];
  const pointers: string[] = [];
  for (const [[name, field]] of PROTECTIONS) {
    const value = descriptorOf(config, name)?.value;
    const marked = field !== undefined && isRecord(value) ? descriptorOf(value, field)?.value : value;
    if (!isRecord(marked) || Object.keys(marked).length !== 1) continue;
    const kind = descriptorOf(marked, INSTANCE_MARKER_KEY)?.value;
    if (typeof kind === 'string' && MARKER_NAMES.has(kind)) pointers.push(field === undefined ? `${base}/${name}` : `${base}/${name}/${field}`);
  }
  return pointers;
}

/** Whether construction requires settings used by the folder preset. */
export function holdsPresetMemorySettings(config: unknown): boolean {
  return isRecord(config) && PRESET_SETTINGS.some((name) => present(descriptorOf(config, name)));
}
