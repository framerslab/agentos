// agentos/server/config/ServerConfig.ts
export interface AgentOSServerConfig {
  port?: number;
  /**
   * The address to listen on. Unset, it is every address with an `apiKey` and loopback without one. A server with no
   * `apiKey` refuses to start on any other address, unless `allowUnauthenticated` is set.
   */
  host?: string;
  /**
   * The key a caller sends as `Authorization: Bearer <key>` or `X-API-Key`. With it set, `/api/agentos/chat` and
   * `/api/agentos/personas` answer 401 without it; `/health` stays open. A blank key throws, so an environment variable
   * that is missing never opens the server.
   *
   * The key says which application is calling, not which person. The `userId` in a request is taken as sent, so hand the
   * key to your own backend, which authenticates its users, and never to a browser.
   */
  apiKey?: string;
  /** Lets a server with no `apiKey` listen beyond loopback, for one that something in front of it authenticates. */
  allowUnauthenticated?: boolean;
  enableCors?: boolean;
  /**
   * The browser origins that may call the server: one, a list, or `'*'` for any. Unset, only pages served from this
   * machine. A server with no `apiKey` also refuses a request from any other page, since a page can send one without
   * being able to read the answer.
   */
  corsOrigin?: string | string[];
  maxRequestSize?: string;
  /**
   * When true (default), requests that miss the built-in routes are offered to
   * extension-contributed EXTENSION_KIND_HTTP_HANDLER payloads (registration
   * order, first-true wins) before the 404 fallthrough. Kill switch for hosts
   * that must preserve the legacy route surface exactly.
   *
   * `apiKey` does not cover them: a webhook's sender cannot hold it, so each
   * handler verifies its own caller, by the sender's signature for one.
   */
  dispatchExtensionHandlers?: boolean;
}

export function createAgentOSConfig(overrides?: Partial<AgentOSServerConfig>): AgentOSServerConfig {
  return {
    port: 3001,
    host: 'localhost',
    enableCors: true,
    maxRequestSize: '10mb',
    dispatchExtensionHandlers: true,
    ...overrides
  };
}
