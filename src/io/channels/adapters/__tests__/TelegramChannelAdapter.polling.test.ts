/**
 * @file TelegramChannelAdapter.polling.test.ts
 * A Telegram bot that polls is connected once Telegram has confirmed its token, and answers messages while it polls:
 * Telegraf's `launch()` and grammY's `start()` settle only when polling ends, as the stubs here do. Another process that
 * still polls for the bot is waited out, and polling that ends any other way becomes the adapter's error status.
 * With a webhook address the bot polls nothing: Telegraf sets the webhook, and grammY is refused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelEvent } from '../../types.js';

const TOKEN = '123456:AAE-secret_token';
/** What the stubbed packages saw and hold. */
interface Sdk {
  tokenIsGood: boolean;
  started: Array<{ how: string; options: unknown; end: () => void; fail: (error: Error) => void }>;
  sent: unknown[][];
  handlers: Map<string, (ctx: unknown) => void>;
  /** How many more times `stop()` throws, as Telegraf's does before its polling has begun. */
  stopRefusals: number;
  stops: number;
  /** Whether `stop()` ends the polling, as the packages do. Off, the polling stays open for a test to end. */
  stopEndsPolling: boolean;
}
let sdk: Sdk;

/** What both packages' bots share. Polling settles when it ends. */
function bot() {
  const api = {
    getMe: async () => {
      if (!sdk.tokenIsGood) throw new Error('401: Unauthorized');
      return { id: 1, username: 'clerk_bot', first_name: 'Clerk' };
    },
    deleteWebhook: async () => true,
    sendMessage: async (...args: unknown[]) => {
      sdk.sent.push(args);
      return { message_id: 7, date: 1_760_000_000 };
    },
  };
  const poll = (how: string) => (options: unknown) =>
    new Promise<void>((resolve, reject) => sdk.started.push({ how, options, end: resolve, fail: reject }));
  /** Telegraf's `launch()`: it settles at once when it sets a webhook, and when polling ends otherwise. */
  const launch = (options: { webhook?: unknown }): Promise<void> => {
    if (!options.webhook) return poll('launch')(options);
    sdk.started.push({ how: 'webhook', options, end: () => undefined, fail: () => undefined });
    return Promise.resolve();
  };
  const stop = (): void => {
    if (sdk.stopRefusals > 0) {
      sdk.stopRefusals -= 1;
      throw new Error('Bot is not running!');
    }
    sdk.stops += 1;
    if (sdk.stopEndsPolling) sdk.started.at(-1)?.end();
  };
  return { api, poll, launch, on: (kind: string, handler: (ctx: unknown) => void) => void sdk.handlers.set(kind, handler), stop };
}

/** Puts one of the two packages in place of an installed one; the other cannot be imported. */
function install(name: 'telegraf' | 'grammy'): void {
  const missing = (other: string) => () => {
    throw new Error(`Cannot find package '${other}'`);
  };
  class Telegraf {
    constructor() {
      const { api, launch, on, stop } = bot();
      Object.assign(this, { telegram: api, launch, on, stop });
    }
  }
  class Bot {
    constructor() {
      const { api, poll, on, stop } = bot();
      Object.assign(this, { api, start: poll('start'), on, stop });
    }
  }
  vi.doMock('telegraf', name === 'telegraf' ? () => ({ Telegraf }) : missing('telegraf'));
  // The adapter reads `Telegraf` from whichever package loaded. grammY has no such export, and a stub must name it to say so.
  vi.doMock('grammy', name === 'grammy' ? () => ({ Bot, Telegraf: undefined }) : missing('grammy'));
}

async function connect(retryConfig = { maxRetries: 0, baseDelayMs: 1 }, params?: Record<string, string>) {
  const { TelegramChannelAdapter } = await import('../TelegramChannelAdapter.js');
  const adapter = new TelegramChannelAdapter(retryConfig);
  const statuses: unknown[] = [];
  adapter.on(async (event: ChannelEvent) => void statuses.push((event.data as { status: string }).status), ['connection_change']);
  await adapter.initialize({ platform: 'telegram', credential: TOKEN, ...(params ? { params } : {}) });
  return { adapter, statuses, status: () => adapter.getConnectionInfo() };
}

let logged: string[];
beforeEach(() => {
  vi.resetModules();
  sdk = { tokenIsGood: true, started: [], sent: [], handlers: new Map(), stopRefusals: 0, stops: 0, stopEndsPolling: true };
  install('telegraf');
  logged = [];
  for (const level of ['log', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...text: unknown[]) => void logged.push(text.join(' ')));
});
afterEach(() => {
  vi.doUnmock('telegraf');
  vi.doUnmock('grammy');
  vi.restoreAllMocks();
});

describe('a Telegram bot that polls', () => {
  it.each([
    ['telegraf', 'launch', { dropPendingUpdates: true }],
    ['grammy', 'start', { drop_pending_updates: true }],
  ] as const)('is connected with %s while its polling goes on, and can answer', async (installed, how, options) => {
    install(installed);
    const { adapter, statuses, status } = await connect();
    expect(statuses).toEqual(['connecting', 'connected']);
    expect(status()).toMatchObject({ status: 'connected', platformInfo: { botUsername: 'clerk_bot', mode: 'polling' } });
    expect(sdk.started).toMatchObject([{ how, options }]);

    await adapter.sendMessage('42', { blocks: [{ type: 'text', text: 'Hello' }] });
    expect(sdk.sent).toHaveLength(1);
    expect(sdk.handlers.has('message')).toBe(true);
    await adapter.shutdown();
  });

  it('polls again while another process still polls for the same bot, and stays connected', async () => {
    const { adapter, status } = await connect();
    for (let round = 1; round <= 3; round += 1) {
      sdk.started.at(-1)!.fail(new Error('409: Conflict: terminated by other getUpdates request'));
      await vi.waitFor(() => expect(sdk.started).toHaveLength(round + 1));
      expect(status().status).toBe('connected');
    }
    await adapter.shutdown();
  });

  it('reports polling that ends any other way, without the token', async () => {
    const { statuses, status } = await connect();
    sdk.started[0]!.fail(new Error(`request to https://api.telegram.org/bot${TOKEN}/getUpdates was refused`));
    await vi.waitFor(() => expect(status().status).toBe('error'));
    expect(statuses).toEqual(['connecting', 'connected', 'error']);
    expect(status().errorMessage).toContain('bot<token>/getUpdates was refused');
    expect(logged.join('\n')).not.toContain('AAE-secret_token');
  });

  it('gives up on a bot another process keeps polling for', async () => {
    const { status } = await connect();
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      await vi.waitFor(() => expect(sdk.started).toHaveLength(attempt));
      sdk.started.at(-1)!.fail(new Error('409: Conflict'));
    }
    await vi.waitFor(() => expect(status().status).toBe('error'));
    expect(sdk.started).toHaveLength(8);
  });

  it('says nothing more once it is shut down', async () => {
    const { adapter, statuses, status } = await connect();
    const polling = sdk.started[0]!;
    // The polling is still open when the shutdown returns, so its end afterwards reaches the adapter.
    sdk.stopEndsPolling = false;
    await adapter.shutdown();
    polling.fail(new Error('409: Conflict'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(status().status).toBe('disconnected');
    expect(statuses).toEqual(['connecting', 'connected', 'disconnected']);
    expect(sdk.started).toHaveLength(1);
  });

  it('stops a bot that was shut down before its polling had begun', async () => {
    const { adapter } = await connect();
    sdk.stopRefusals = 1;
    await adapter.shutdown();
    expect(sdk.stops).toBe(0);
    await vi.waitFor(() => expect(sdk.stops).toBe(1), { timeout: 3000 });
  });

  it('is not connected with a token Telegram refuses', async () => {
    sdk.tokenIsGood = false;
    const { status } = await connect();
    expect(status()).toMatchObject({ status: 'error', errorMessage: expect.stringContaining('401') });
    expect(sdk.started).toEqual([]);
  });
});

describe('a Telegram bot that takes webhooks', () => {
  const WEBHOOK = { webhookUrl: 'https://host.example/telegram', webhookSecret: 'a-secret' };

  it('is connected with telegraf once the webhook is set, and polls nothing', async () => {
    const { adapter, statuses, status } = await connect(undefined, WEBHOOK);
    expect(statuses).toEqual(['connecting', 'connected']);
    expect(status()).toMatchObject({ status: 'connected', platformInfo: { botUsername: 'clerk_bot', mode: 'webhook' } });
    expect(sdk.started).toMatchObject([
      { how: 'webhook', options: { webhook: { domain: 'https://host.example', hookPath: '/telegram', secretToken: 'a-secret' } } },
    ]);
    await adapter.shutdown();
  });

  it('says that webhooks need telegraf when grammy is the package installed', async () => {
    install('grammy');
    const { status } = await connect(undefined, WEBHOOK);
    expect(status()).toMatchObject({ status: 'error', errorMessage: expect.stringContaining('npm install telegraf') });
    expect(sdk.started).toEqual([]);
  });
});
