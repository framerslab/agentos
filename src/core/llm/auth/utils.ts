/**
 * @fileoverview Shared OAuth utilities.
 * @module agentos/core/llm/auth/utils
 */

import { execFile } from 'node:child_process';
import { platform } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import type { OAuthTokenSet } from './types.js';

/** Default buffer in ms before expiry to consider token invalid (5 minutes). */
const DEFAULT_REFRESH_BUFFER_MS = 5 * 60 * 1000;

/**
 * Check whether an OAuth token set is still valid (not expired, with buffer).
 * Provider-agnostic — works with any OAuthTokenSet.
 */
export function isTokenValid(tokens: OAuthTokenSet, bufferMs = DEFAULT_REFRESH_BUFFER_MS): boolean {
  return Date.now() < tokens.expiresAt - bufferMs;
}

/**
 * Whether a stored grant is the one a flow holds in memory: the same refresh token and metadata, the fields every
 * token store keeps. A store that keeps no access token (a sealed SQL store) loads a grant with `accessToken: ''` and
 * `expiresAt: 0`, so a flow reuses the access token it holds only while the stored grant still matches it. A grant
 * without a refresh token matches nothing: two logins that store none cannot be told apart.
 */
export function sameStoredGrant(stored: OAuthTokenSet, held: OAuthTokenSet): boolean {
  return Boolean(stored.refreshToken)
    && stored.refreshToken === held.refreshToken
    && isDeepStrictEqual(stored.metadata ?? undefined, held.metadata ?? undefined);
}

/**
 * Open an HTTP or HTTPS address in the default browser.
 * Returns false for other addresses or when the launcher fails.
 */
export function openBrowser(url: string): Promise<boolean> {
  return launchBrowser(url, 5000);
}

/** Start the platform's browser launcher with the flow's timeout in milliseconds (zero disables it). */
export function launchBrowser(url: string, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const { protocol } = new URL(url);
      if (protocol !== 'http:' && protocol !== 'https:') {
        resolve(false);
        return;
      }

      const os = platform();
      const file = os === 'darwin' ? 'open' : os === 'win32' ? 'rundll32' : 'xdg-open';
      const args = os === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
      execFile(file, args, { timeout }, (err) => resolve(!err));
    } catch {
      resolve(false);
    }
  });
}
