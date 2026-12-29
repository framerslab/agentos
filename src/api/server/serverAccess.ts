/** Who may call `AgentOSServer`: the key, the address it listens on and the pages that may reach it. */
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'http';
import type { AgentOSServerConfig } from './config/ServerConfig';

/** Whether a host name or address reaches this machine alone. */
export function isLoopback(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, '');
  return name === 'localhost' || name === '::1' || /^127(\.\d{1,3}){3}$/.test(name);
}

/** The server's key, undefined when it has none. @throws when one is configured and blank. */
export function serverKeyOf(config: AgentOSServerConfig): string | undefined {
  if (config.apiKey === undefined || config.apiKey === null) return undefined;
  if (typeof config.apiKey !== 'string' || config.apiKey.trim() === '') {
    throw new Error('AgentOSServer: apiKey is set but blank. Give it a value, or leave it out to serve this machine alone.');
  }
  return config.apiKey;
}

/** The address to listen on. @throws when a server with no key would be reachable from another machine. */
export function listenHostOf(config: AgentOSServerConfig, key: string | undefined): string {
  const host = config.host?.trim() || (key === undefined ? '127.0.0.1' : '0.0.0.0');
  if (key === undefined && !isLoopback(host) && config.allowUnauthenticated !== true) {
    throw new Error(
      `AgentOSServer: refusing to listen on '${host}' without an apiKey, since anyone who reaches it could run the agent as any user. ` +
      'Set apiKey, or allowUnauthenticated: true when something in front of the server authenticates its callers.',
    );
  }
  return host;
}

/** Whether a request carries the key. The time taken tells how long the key is and nothing else of it. */
export function carriesKey(req: IncomingMessage, key: string): boolean {
  const expected = Buffer.from(key.trim());
  const matches = (sent: string | undefined): boolean => {
    const given = Buffer.from(sent?.trim() ?? '');
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  const header = req.headers['x-api-key'];
  // Either will do: a proxy may put a bearer token of its own on the request.
  return matches(/^Bearer +(\S.*)$/i.exec(req.headers.authorization ?? '')?.[1]) || matches(Array.isArray(header) ? header[0] : header);
}

/** Whether a request was addressed to this machine by name: a site can point a name of its own at it. */
export function addressedToLoopback(req: IncomingMessage): boolean {
  try { return isLoopback(new URL(`http://${req.headers.host ?? ''}`).hostname); } catch { return false; }
}

/** Whether a page of this origin may call the server. */
export function originAllowed(origin: string, corsOrigin: AgentOSServerConfig['corsOrigin']): boolean {
  if (corsOrigin !== undefined) return corsOrigin === '*' || (Array.isArray(corsOrigin) ? corsOrigin : [corsOrigin]).some((one) => one === '*' || one === origin);
  try { return isLoopback(new URL(origin).hostname); } catch { return false; }
}
