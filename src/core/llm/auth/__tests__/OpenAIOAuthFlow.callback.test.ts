/** The login's local callback server: a port somebody else holds fails the login, and its error page prints text as text. */
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The login opens the system browser through this; here nothing opens.
const execFile = vi.hoisted(() => vi.fn((_file: string, _args: string[], _options: object, done: () => void) => done()));
vi.mock('node:child_process', () => ({ execFile }));

import { OpenAIOAuthFlow } from '../OpenAIOAuthFlow.js';

const PORT = 1455;
const store = { load: async () => null, save: async () => undefined, clear: async () => undefined };
const servers: Server[] = [];
afterEach(async () => { while (servers.length) await new Promise((done) => servers.pop()!.close(done)); });

describe('the OpenAI login callback server', () => {
  it('rejects the login when its port is taken, before a browser opens', async () => {
    const holder = createServer();
    servers.push(holder);
    await new Promise<void>((done) => holder.listen(PORT, '127.0.0.1', done));
    const onBrowserOpen = vi.fn();
    await expect(new OpenAIOAuthFlow({ tokenStore: store as never, onBrowserOpen }).authenticate()).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(onBrowserOpen).not.toHaveBeenCalled();
  });

  it('prints an error from the address as text', async () => {
    let page = '';
    let address = '';
    const flow = new OpenAIOAuthFlow({
      tokenStore: store as never,
      onBrowserOpen: (url) => {
        address = url;
        void fetch(`http://127.0.0.1:${PORT}/auth/callback?error=denied&error_description=${encodeURIComponent('<script>alert(1)</script>')}`)
          .then(async (response) => { page = await response.text(); });
      },
    });
    await expect(flow.authenticate()).rejects.toThrow(/OAuth error: denied/);
    expect(execFile).toHaveBeenCalledWith(
      expect.any(String), expect.arrayContaining([address]), { timeout: 0 }, expect.any(Function),
    );
    await vi.waitFor(() => expect(page).toContain('Authentication Failed'));
    expect(page).not.toContain('<script>');
    expect(page).toContain('&#60;script&#62;');
  });
});
