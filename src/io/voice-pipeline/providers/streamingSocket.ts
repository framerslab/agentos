import type WebSocket from 'ws';

/** Supplies a connecting socket and owns the authentication for its upgrade. */
export type StreamingSocketFactory = (url: string) => WebSocket | Promise<WebSocket>;

/** Keeps synchronous sockets on the existing listener path and supervises asynchronous factory failures. */
export function attachStreamingSocket(url: string, factory: StreamingSocketFactory | undefined, legacy: () => WebSocket,
  attach: (socket: WebSocket) => void, fail: (error: Error) => void): void {
  const rejected = (error: unknown) => fail(error instanceof Error ? error : new Error('socket construction failed'));
  try {
    if (factory) void Promise.resolve(factory(url)).then(attach).catch(rejected);
    else attach(legacy());
  } catch (error) { rejected(error); }
}

/** Shares the opening deadline with asynchronous socket construction. */
export function awaitStreamingSocketFactory(factory: StreamingSocketFactory, url: string, deadline: number, timeout: Error): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => { expired = true; reject(timeout); }, Math.max(0, deadline - Date.now()));
    void Promise.resolve().then(() => factory(url)).then((socket) => {
      clearTimeout(timer);
      if (expired || Date.now() >= deadline) {
        discardStreamingSocket(socket);
        reject(timeout);
      } else resolve(socket);
    }, (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** Terminates a socket whose session closed before the factory supplied it. */
export function discardStreamingSocket(socket: WebSocket): void {
  socket.on('error', () => {});
  socket.terminate();
}
