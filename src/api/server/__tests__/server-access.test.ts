/**
 * Who may call AgentOSServer: a configured key is required on both agent routes, a server with no key serves this
 * machine alone and no other site's pages, and an extension's webhook keeps its own verification.
 */
import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentOSServer } from '../AgentOSServer.js';
import { createAgentOSConfig, type AgentOSServerConfig } from '../config/ServerConfig.js';
import type { AgentOS } from '../../AgentOS.js';

const KEY = 'operator-secret';
const started: AgentOSServer[] = [];
afterEach(async () => { while (started.length) await started.pop()!.stop(); });

function build(config: AgentOSServerConfig, inputs: Array<{ userId: string; sessionId: string }> = []): AgentOSServer {
  const server = new AgentOSServer({ skipDefaultInitialization: true } as never, config);
  server.setAgentOSForTesting({
    getHttpHandlers: () => [(req: { url?: string }, res: { writeHead(status: number): void; end(): void }) => {
      if (req.url !== '/hooks/ping') return false;
      res.writeHead(202); res.end(); return true;
    }],
    listAvailablePersonas: async () => [],
    processRequest: async function* (input: { userId: string; sessionId: string }) { inputs.push(input); },
    initialize: async () => undefined,
    shutdown: async () => undefined,
  } as unknown as AgentOS);
  return server;
}
async function listen(config: Partial<AgentOSServerConfig>, inputs?: Array<{ userId: string; sessionId: string }>): Promise<string> {
  const server = build(createAgentOSConfig({ port: 0, host: '127.0.0.1', ...config }), inputs);
  await server.start();
  started.push(server);
  return `http://127.0.0.1:${(server.getServer().address() as { port: number }).port}`;
}
const chat = (base: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/agentos/chat`, { method: 'POST', headers: { 'Content-Type': 'text/plain', ...headers }, body: JSON.stringify({ userId: 'admin', text: 'hello' }) });

describe('AgentOSServer with an apiKey', () => {
  it('runs nothing for a caller without it, and serves one who sends it either way', async () => {
    const inputs: Array<{ userId: string; sessionId: string }> = [];
    const base = await listen({ apiKey: KEY }, inputs);
    for (const headers of [{}, { Authorization: 'Bearer wrong' }, { Authorization: KEY }, { Authorization: 'Bearer ' }, { 'X-API-Key': `${KEY}x` }]) {
      const response = await chat(base, headers as Record<string, string>);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
    }
    expect((await fetch(`${base}/api/agentos/personas?userId=admin`)).status).toBe(401);
    expect(inputs).toEqual([]);

    expect((await chat(base, { Authorization: `Bearer ${KEY}` })).status).toBe(200);
    expect((await chat(base, { 'X-API-Key': KEY, Authorization: 'Bearer of-the-proxy' })).status).toBe(200);
    expect((await fetch(`${base}/api/agentos/personas`, { headers: { 'X-API-Key': KEY } })).status).toBe(200);
    expect(inputs).toHaveLength(2);
    expect(inputs[0].sessionId).not.toBe(inputs[1].sessionId);
  });

  it('leaves /health and an extension\'s webhook open', async () => {
    const base = await listen({ apiKey: KEY });
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/hooks/ping`, { method: 'POST' })).status).toBe(202);
  });

  it('refuses a blank key at once', () => {
    expect(() => build({ apiKey: ' ' })).toThrow(/apiKey is set but blank/);
  });
});

describe('AgentOSServer without an apiKey', () => {
  it('listens on loopback, and refuses any other address unless told that something else authenticates', async () => {
    const local = build({ port: 0 });
    await local.start(); started.push(local);
    expect((local.getServer().address() as { address: string }).address).toBe('127.0.0.1');
    for (const host of ['0.0.0.0', '::', '192.0.2.1']) await expect(build({ port: 0, host }).start()).rejects.toThrow(/without an apiKey/);
    const behindProxy = build({ port: 0, host: '0.0.0.0', allowUnauthenticated: true });
    await behindProxy.start(); started.push(behindProxy);
    expect((behindProxy.getServer().address() as { address: string }).address).toBe('0.0.0.0');
  });

  it("runs nothing for another site's page, and serves a local page and a caller that is no page", async () => {
    const inputs: Array<{ userId: string; sessionId: string }> = [];
    const base = await listen({}, inputs);
    for (const origin of ['https://evil.example', 'http://localhost.evil.example', 'null']) {
      const response = await chat(base, { Origin: origin });
      expect(response.status).toBe(403);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    }
    expect(inputs).toEqual([]);
    const local = await chat(base, { Origin: 'http://localhost:5173' });
    expect(local.status).toBe(200);
    expect(local.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect((await chat(base)).status).toBe(200);
  });
});

describe('AgentOSServer without an apiKey, reached by another name', () => {
  const personas = (base: string, host: string) => new Promise<number | undefined>((resolve, reject) => {
    request(`${base}/api/agentos/personas`, { headers: { Host: host } }, (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject).end();
  });

  it('answers a request sent to this machine, and none sent to a name a site points at it', async () => {
    const base = await listen({});
    expect(await personas(base, 'localhost:3001')).toBe(200);
    expect(await personas(base, '[::1]:3001')).toBe(200);
    expect(await personas(base, 'evil.example:3001')).toBe(403);
    expect(await personas(await listen({ allowUnauthenticated: true }), 'agent.internal')).toBe(200);
  });
});

describe('AgentOSServer corsOrigin', () => {
  it('answers each origin of a list with itself, and any other with none', async () => {
    const base = await listen({ apiKey: KEY, corsOrigin: ['https://a.example', 'https://b.example'] });
    const allowed = async (origin: string) => (await fetch(`${base}/api/agentos/chat`, { method: 'OPTIONS', headers: { Origin: origin } })).headers;
    expect((await allowed('https://b.example')).get('access-control-allow-origin')).toBe('https://b.example');
    expect((await allowed('https://b.example')).get('access-control-allow-headers')).toContain('Authorization');
    expect((await allowed('https://c.example')).get('access-control-allow-origin')).toBeNull();
  });
});
