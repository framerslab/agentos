/**
 * Holds a test of the OpenAI speech providers off the network. A provider that stops using what its test scripted, the
 * socket factory or the stubbed `fetch`, would otherwise reach api.openai.com with the test's key. Here it throws, so a
 * red run stays on this machine.
 *
 * `vi.mock()` is hoisted above a test file's imports, so each file calls it itself:
 *
 * ```ts
 * vi.mock('ws', async () => (await import('./no-network.js')).refusedWs());
 * beforeEach(refuseFetch);
 * afterEach(() => vi.unstubAllGlobals());
 * it('reaches no network', expectNoNetwork);
 * ```
 */
import type { EventEmitter } from 'node:events';
import { expect, vi } from 'vitest';

/** A socket class, as `ws` exports it. */
type SocketClass = new (...args: any[]) => EventEmitter;

const refused = (what: string, address: unknown): Error => new Error(`a test ${what} ${String(address)}`);

/** What a test gets for the module `ws`: a socket class that throws when it is built, with the ready states a provider reads. */
export function refusedWs(): { default: new (url: string | URL) => object } {
  class RefusedSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    constructor(url: string | URL) {
      throw refused('opened a socket to', url);
    }
  }
  return { default: RefusedSocket };
}

/**
 * What a test that runs its own server on 127.0.0.1 gets for the module `ws`: `ws` itself, whose sockets throw when they
 * are built for any other host.
 *
 * @param ws - The module itself, from `vi.mock`'s `importOriginal`.
 */
export function loopbackWs(ws: { default: SocketClass }): { default: SocketClass } {
  const Socket: SocketClass = ws.default;
  class LoopbackSocket extends Socket {
    constructor(...args: any[]) {
      if (new URL(String(args[0])).hostname !== '127.0.0.1') throw refused('opened a socket to', args[0]);
      super(...args);
    }
  }
  return { ...ws, default: LoopbackSocket };
}

/** Replaces the global `fetch` with one that rejects, until a test stubs its own. */
export function refuseFetch(): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL): Promise<Response> => {
    throw refused('sent a request to', input);
  });
}

/**
 * Holds the file that runs it as a test to both: no socket opens and no request leaves. The addresses end in `.invalid`,
 * a name no resolver answers, so the test reaches no host where the guard is missing either.
 */
export async function expectNoNetwork(): Promise<void> {
  const { default: Socket } = await import('ws');
  expect(() => new Socket('wss://realtime.invalid/v1/realtime')).toThrow('a test opened a socket to wss://realtime.invalid');
  await expect(fetch('https://api.invalid/v1/models')).rejects.toThrow('a test sent a request to https://api.invalid');
}
