import type { CheckedWebSocket } from '../../../safety/egress/CheckedEgress.js';

/** A promise settled by the provider's asynchronous socket events. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Waits for the peer's close and gives up the connection if it does not answer the stop request. */
export async function waitForSocketClose(socket: CheckedWebSocket, closed: Promise<number>): Promise<number> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([closed, new Promise<number>((resolve) => {
      timeout = setTimeout(() => { socket.terminate(); resolve(1006); }, 1500);
    })]);
  } finally { clearTimeout(timeout); }
}
