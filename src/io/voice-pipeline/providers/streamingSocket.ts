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

/** Terminates a socket whose session closed before the factory supplied it. */
export function discardStreamingSocket(socket: WebSocket): void {
  socket.on('error', () => {});
  socket.terminate();
}
