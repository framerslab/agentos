/**
 * Where a library module's console lines go: to what the host handed over, or to the global console.
 *
 * @module
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createContentSafeConsole } from '../contentSafeConsole.js';
import { enableContentSafeTelemetry } from '../contentSafeTelemetry.js';
import type { Logger } from '../Logger.js';
import { resetLoggerFactory, setLogger, setLoggerFactory } from '../loggerFactory.js';
import { getLoggingState } from '../state.js';

const lines = createContentSafeConsole('gemini_provider');

/** A pino-shaped logger that keeps what it is given. */
function recorder() {
  const seen: unknown[][] = [];
  const method = (level: string) => (...args: unknown[]): void => { seen.push([level, ...args]); };
  const logger: Logger = {
    debug: method('debug'), info: method('info'), warn: method('warn'), error: method('error'), fatal: method('fatal'),
    child: () => logger,
  };
  return { seen, logger };
}

/** The global console, which must stay quiet once a host has handed over a logger. */
function watchConsole() {
  return (['debug', 'info', 'log', 'warn', 'error'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
}

afterEach(() => { resetLoggerFactory(); vi.restoreAllMocks(); });

describe('the console of a library module', () => {
  it('writes to the logger a host handed over, with the module, the fields and the error', () => {
    const { seen, logger } = recorder();
    const consoles = watchConsole();
    setLogger(logger);
    const error = new Error('The socket closed.');
    lines.warn('The stream ended early.', { attempt: 2 }, error, 7);
    lines.log('Ready.');
    lines.debug('Trying again.');
    lines.error(error);
    expect(seen).toEqual([
      ['warn', { component: 'gemini_provider', attempt: 2, err: error, details: [7], event: 'The stream ended early.' }],
      ['info', { component: 'gemini_provider', event: 'Ready.' }],
      ['debug', { component: 'gemini_provider', event: 'Trying again.' }],
      ['error', { component: 'gemini_provider', err: error, event: 'gemini_provider' }],
    ]);
    for (const spy of consoles) expect(spy).not.toHaveBeenCalled();
  });

  it('hands over an error with its class, message, stack, cause and codes, and none of the data it carries', () => {
    const { seen, logger } = recorder();
    setLogger(logger);
    class SaveError extends Error { override name = 'SaveError'; }
    const cause = Object.assign(new TypeError('The line is busy.'), { command: 'send +15550100' });
    const error = Object.assign(new SaveError('The save failed.'), { cause, code: 'E_SAVE', status: 503, details: { userId: 'person-1' } });
    lines.error('Not saved.', error, { kept: new RangeError('Too long.') });
    const { err, kept } = seen[0]![1] as { err: typeof error; kept: unknown };
    expect(err).toBeInstanceOf(SaveError);
    expect({ ...err }).toEqual({ code: 'E_SAVE', status: 503 });
    expect([err.name, err.message, err.stack]).toEqual(['SaveError', 'The save failed.', error.stack]);
    expect(err.cause).toBeInstanceOf(TypeError);
    expect({ ...err.cause }).toEqual({});
    expect(err.cause.message).toBe('The line is busy.');
    expect(kept).toEqual({ type: 'RangeError', message: 'Too long.' });
    expect(error.details).toEqual({ userId: 'person-1' });
    lines.error('Not connected.', new AggregateError([Object.assign(new Error('The port is closed.'), { user: 'person-1' })]));
    const { errors } = (seen[1]![1] as { err: AggregateError }).err;
    expect(errors.map((part: Error) => [part.message, { ...part }])).toEqual([['The port is closed.', {}]]);
  });

  it('keeps its own fields apart from those of the call, and what the module printed as it was', () => {
    const { seen, logger } = recorder();
    setLogger({
      ...logger,
      warn: (line: unknown) => {
        (line as { address: { city: string } }).address.city = '[redacted]';
        seen.push([line]);
      },
    });
    const args = { component: 'other', level: 'fatal', name: 'TypeError', address: { city: 'Lisbon' } };
    lines.warn('Refused.', args);
    expect(seen).toEqual([[{
      component: 'gemini_provider', address: { city: '[redacted]' }, details: [{ component: 'other', level: 'fatal', name: 'TypeError' }], event: 'Refused.',
    }]]);
    expect(args.address.city).toBe('Lisbon');
  });

  it('copies an object that holds a function without the function', () => {
    const { seen, logger } = recorder();
    setLogger(logger);
    const address = { city: 'Lisbon', format: () => 'Lisbon' };
    lines.warn('Refused.', { address });
    const copy = (seen[0]![1] as { address: { city: string } }).address;
    expect(copy).toEqual({ city: 'Lisbon' });
    copy.city = '[redacted]';
    expect(address.city).toBe('Lisbon');
    const error = Object.assign(new TypeError('Refused.'), { config: { key: 'token-1' }, toJSON: () => ({ key: 'token-1' }) });
    lines.warn('Refused.', { context: { error, format: () => '' } });
    lines.warn('Refused.', { context: { error: new TypeError('Refused.') } });
    expect(seen[1]![1]).toMatchObject({ context: { error: { type: 'TypeError', message: 'Refused.' } } });
    expect(JSON.stringify(seen)).not.toContain('token-1');
  });

  it('writes a line without the value that cannot be read', () => {
    const { seen, logger } = recorder();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken = new Error('Gone.');
    Object.defineProperty(broken, 'message', { get: () => { throw new Error('unreadable'); } });
    lines.warn('Not saved.', broken, { attempt: 2 });
    expect(warn.mock.calls).toEqual([['Not saved.', '[unreadable]', { attempt: 2 }]]);
    setLogger(logger);
    lines.warn('Not saved.', broken, { attempt: 2 });
    expect(seen).toEqual([['warn', { component: 'gemini_provider', attempt: 2, event: 'Not saved.' }]]);
  });

  it("drops a line that the host's own logger causes", () => {
    const { seen, logger } = recorder();
    setLogger({ ...logger, warn: (line: unknown) => { seen.push([line]); lines.warn('Again.'); } });
    lines.warn('Once.');
    lines.warn('Twice.');
    expect(seen.map(([line]) => (line as { event: string }).event)).toEqual(['Once.', 'Twice.']);
  });

  it("carries the request's id, as every other line does", () => {
    const { seen, logger } = recorder();
    setLogger(logger);
    getLoggingState().requests.run({ requestId: 'request-1' }, () => lines.info('Ready.'));
    expect(seen).toEqual([['info', { component: 'gemini_provider', requestId: 'request-1', event: 'Ready.' }]]);
  });

  it('writes to the logger a factory makes, and drops a debug line it has no method for', () => {
    const seen: unknown[][] = [];
    const consoles = watchConsole();
    setLoggerFactory((name, bindings) => {
      const method = (level: string) => (message: string, meta?: Record<string, unknown>): void => {
        seen.push([level, name, bindings, message, meta]);
      };
      return { info: method('info'), warn: method('warn'), error: method('error') };
    });
    lines.warn('Slow reply.', { waitedMs: 5 });
    lines.debug('Trying again.');
    expect(seen).toEqual([
      ['warn', 'gemini_provider', { component: 'gemini_provider' }, 'Slow reply.', { waitedMs: 5 }],
    ]);
    for (const spy of consoles) expect(spy).not.toHaveBeenCalled();
  });

  it('writes nothing once a host has silenced the library', () => {
    const consoles = watchConsole();
    setLogger(null);
    lines.warn('Slow reply.');
    for (const spy of consoles) expect(spy).not.toHaveBeenCalled();
  });

  it('prints to the global console when nothing is handed over, and again after a reset, an error without its data', () => {
    const { seen, logger } = recorder();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fields = { attempt: 2 };
    const error = Object.assign(new TypeError('Refused.'), { code: 'E_BUSY', config: { headers: { authorization: 'token-1' } } });
    lines.warn('Slow reply.', fields, error);
    setLogger(logger);
    resetLoggerFactory();
    lines.warn('Slow reply.', fields, error);
    expect(warn).toHaveBeenCalledTimes(2);
    for (const [text, second, third] of warn.mock.calls) {
      expect(text).toBe('Slow reply.');
      expect(second).toBe(fields);
      expect(third).toBeInstanceOf(TypeError);
      expect([third.message, third.stack, { ...third }]).toEqual(['Refused.', error.stack, { code: 'E_BUSY' }]);
    }
    expect(seen).toEqual([]);
  });

  it('never fails the module for a logger that throws', () => {
    const { logger } = recorder();
    setLogger({ ...logger, warn: () => { throw new Error('The log store is down.'); } });
    expect(() => lines.warn('Slow reply.')).not.toThrow();
  });

  it('lets no rejection of an asynchronous logger out', async () => {
    const { logger } = recorder();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    onTestFinished(() => { process.off('unhandledRejection', unhandled); });
    const warn = vi.fn(async () => { throw new Error('The log store is down.'); });
    setLogger({ ...logger, warn });
    lines.warn('Slow reply.');
    setLoggerFactory(() => ({ info: warn, warn, error: warn }));
    lines.warn('Slow reply.');
    await new Promise((resolve) => setImmediate(resolve));
    expect(warn).toHaveBeenCalledTimes(2);
    expect(unhandled).not.toHaveBeenCalled();
  });

  // The mode cannot be switched off again, so this case stays the last of the file.
  it('reaches the content-safe sink alone while that mode is on', () => {
    const { seen, logger } = recorder();
    const consoles = watchConsole();
    const events: unknown[] = [];
    setLogger(logger);
    enableContentSafeTelemetry((event) => { events.push(event); });
    lines.warn('Slow reply.', { text: 'private words' });
    expect(events).toEqual([{ kind: 'library_event', state: 'warn', n: 1, component: 'gemini_provider' }]);
    expect(seen).toEqual([]);
    setLogger(null);
    lines.warn('Slow reply.');
    expect(events).toHaveLength(1);
    for (const spy of consoles) expect(spy).not.toHaveBeenCalled();
  });
});
