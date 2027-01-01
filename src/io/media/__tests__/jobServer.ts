/** A local HTTP server for media job tests. @internal */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest';

interface Received {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface Answer {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
  delayMs?: number;
}

/** Records each request in order. Returning no answer leaves a request pending until the client aborts. */
export function jobServer() {
  const realFetch = globalThis.fetch;
  const outside: string[] = [];
  const received: Received[] = [];
  const local = {
    origin: '',
    received,
    forwardOrigin: '',
    answer: (_request: Received): Answer | undefined => ({ status: 404, body: 'unexpected request' }),
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const request = {
        method: req.method ?? '',
        path: req.url ?? '/',
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      };
      received.push(request);
      const answer = local.answer(request);
      if (!answer) return;
      const send = () => {
        res.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...answer.headers });
        res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
      };
      if (answer.delayMs) setTimeout(send, answer.delayMs);
      else send();
    });
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    local.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    received.length = 0;
    outside.length = 0;
    local.forwardOrigin = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === local.origin) return realFetch(input, init);
      if (url.origin === local.forwardOrigin) return realFetch(local.origin + url.pathname + url.search, init);
      outside.push(url.href);
      return Promise.reject(new Error(`Outside the test server: ${url.href}`));
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    expect(outside).toEqual([]);
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  });
  return local;
}
