/**
 * Module-local console bindings; the global console object is never replaced. A line goes to the logger or the factory
 * a host handed over, nowhere after `setLogger(null)`, and to the global console when the host handed over nothing.
 *
 * @module
 */
import { consumeReturnedRejection, emitContentSafeLog, type ContentSafeLogComponent, type ContentSafeLogLevel } from './contentSafeTelemetry.js';
// Types alone: state.ts imports a Node module, and browser entries load this file.
import type { LoggingState, Target } from './state.js';

/** Console operations used by the covered library modules. */
type ConsoleMethod = 'debug' | 'info' | 'warn' | 'error' | 'log';
/** All methods accept opaque arguments and read none while interception is enabled. */
export type ContentSafeConsole = Readonly<Record<ConsoleMethod, (...args: unknown[]) => void>>;

/** The key `getLoggingState()` keeps the process's logging state under. It is read here and never created. */
const LOGGING_STATE = Symbol.for('agentos.logging.state.v1');

/** Keys that the line's own context or a host's logger writes. A value that comes under one of them goes to `details`. */
const RESERVED = new Set(['component', 'requestId', 'event', 'err', 'details', 'level', 'time', 'pid', 'hostname', 'name', 'msg', 'message']);

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The fields of an error that say what went wrong. */
const ERROR_FIELDS = ['code', 'status', 'statusCode'] as const;

/**
 * An error of the same class with its message, stack, cause and parts, and of its other fields the codes alone. The
 * others can hold what the failed call was given: a person's id, a tool's arguments, a command line.
 */
function bare(error: Error, depth = 0): Error {
  const shown = new Error(error.message);
  Object.setPrototypeOf(shown, Object.getPrototypeOf(error));
  const set = (key: string, value: unknown, enumerable = false): void => {
    Object.defineProperty(shown, key, { value, enumerable, configurable: true, writable: true });
  };
  set('name', error.name);
  set('stack', error.stack);
  for (const key of ERROR_FIELDS) {
    const value = (error as unknown as Record<string, unknown>)[key];
    if (typeof value === 'string' || typeof value === 'number') set(key, value, true);
  }
  const { cause, errors } = error as { cause?: unknown; errors?: unknown };
  if (depth === 5) return shown;
  if (cause instanceof Error) set('cause', bare(cause, depth + 1));
  // A refused connection comes as an AggregateError with no message of its own; its parts say why.
  if (error instanceof AggregateError && Array.isArray(errors)) {
    set('errors', errors.filter((part): part is Error => part instanceof Error).map((part) => bare(part, depth + 1)));
  }
  return shown;
}

/** For `JSON.stringify()`: an error inside plain data is its class and its message. */
function withBareErrors(this: Record<string, unknown>, key: string, value: unknown): unknown {
  const held = this[key];
  return held instanceof Error ? { type: held.name, message: held.message } : value;
}

/** Plain data is copied: a host's logger can redact in place, and the library may still use what it printed. */
function copyOf(value: unknown): unknown {
  if (value instanceof Error) return { type: value.name, message: value.message };
  if (!isPlain(value) && !Array.isArray(value)) return value;
  // A clone drops the fields of an error. What holds a function cannot be cloned, and is copied without it.
  try { return structuredClone(value); } catch { return JSON.parse(JSON.stringify(value, withBareErrors)); }
}

/** An argument for the global console: as the module passed it, an error without the data it carries. */
function printed(value: unknown): unknown {
  try { return value instanceof Error ? bare(value) : value; } catch { return '[unreadable]'; }
}

/**
 * A console call as the line `createLogger` writes: its text as the event, an error under `err`, a plain object's keys
 * as fields, and anything else under `details`. A call that begins with no text is named by its module.
 */
function lineOf(component: string, args: unknown[]): { event: string; fields: Record<string, unknown> } {
  const text = typeof args[0] === 'string' ? args[0] : undefined;
  const fields: Record<string, unknown> = {};
  const details: unknown[] = [];
  for (const value of text === undefined ? args : args.slice(1)) {
    try {
      if (value instanceof Error && fields.err === undefined) {
        fields.err = bare(value);
      } else if (isPlain(value)) {
        const apart: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value)) (RESERVED.has(key) ? apart : fields)[key] = copyOf(entry);
        if (Object.keys(apart).length > 0) details.push(apart);
      } else {
        details.push(copyOf(value));
      }
    } catch {
      // A value that throws when it is read is left out, and the line is written without it.
    }
  }
  if (details.length > 0) fields.details = details;
  return { event: text ?? component, fields };
}

/** Writes one line to what a host handed over, as `createLogger`'s loggers write to it. */
function writeTo(target: Extract<Target, { mode: 'logger' | 'factory' }>, requestId: string | undefined, component: string, level: ContentSafeLogLevel, args: unknown[]): void {
  const context = { component, ...(requestId ? { requestId } : {}) };
  const { event, fields } = lineOf(component, args);
  // An asynchronous logger fails by rejecting, which fails no module either.
  if (target.mode === 'logger') consumeReturnedRejection(target.logger[level]({ ...context, ...fields, event }));
  else {
    const log = target.factory(component, context);
    consumeReturnedRejection(log[level]?.(event, fields));
  }
}

/** Whether a host's logger is being written to. A line that it causes in the library is dropped: it would not end. */
let writing = false;

/** Nothing when the library is silenced, then the content-safe sink, the host's logger, or the global console. */
function write(component: ContentSafeLogComponent, method: ConsoleMethod, args: unknown[]): void {
  const level: ContentSafeLogLevel = method === 'log' ? 'info' : method;
  const state = (globalThis as unknown as Record<symbol, LoggingState | undefined>)[LOGGING_STATE];
  const target = state?.target;
  if (target?.mode === 'silent') return;
  if (emitContentSafeLog(level, component)) return;
  if (!state || !target || target.mode === 'default') {
    globalThis.console[method](...args.map(printed));
    return;
  }
  if (writing) return;
  writing = true;
  try {
    writeTo(target, state.requests.getStore()?.requestId, component, level, args);
  } catch {
    // A host's logger that throws never fails the module that wrote the line.
  } finally {
    writing = false;
  }
}

/**
 * Bind a library-authored origin at module initialization. Arguments at call sites still evaluate normally, so
 * voice error projections explicitly check the mode before accessing a message or error description.
 * @param component - Fixed module word, never the caller's name or a provider id.
 * @internal
 */
export function createContentSafeConsole(component: ContentSafeLogComponent): ContentSafeConsole {
  return Object.freeze({
    /** Debug records retain their source level. */
    debug: (...args: unknown[]): void => write(component, 'debug', args),
    /** Info records retain their source level. */
    info: (...args: unknown[]): void => write(component, 'info', args),
    /** Warning records retain their source level. */
    warn: (...args: unknown[]): void => write(component, 'warn', args),
    /** Error records retain their source level. */
    error: (...args: unknown[]): void => write(component, 'error', args),
    /** Console log is an info source record. */
    log: (...args: unknown[]): void => write(component, 'log', args),
  });
}

/** Compatibility binding for existing internal callers; its origin is the console adapter. @internal */
export const contentSafeConsole = createContentSafeConsole('library_console');
