/**
 * @module voice-pipeline/__tests__/OpenAIRealtimeBatchTTS.keys
 *
 * The one-shot Realtime provider with a list of keys: a key refused at the upgrade or at the session's setup gives way
 * to the next, as the streaming provider's own failover test holds it
 * (`src/core/providers/__tests__/openai-realtime-key-failover.test.ts`), and so does a key OpenAI takes at the setup and
 * refuses in the reply, as it does one with no credit left. `ws` is replaced by a socket that reads the key each upgrade
 * carries, and `fetch` sends nothing, so no test here opens a network socket or calls the vendor.
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiKeyPool } from '../../../core/providers/ApiKeyPool.js';
import { OpenAIRealtimeBatchTTS } from '../providers/OpenAIRealtimeBatchTTS.js';
import { VoicePipelineError } from '../VoicePipelineError.js';
import { refuseFetch } from './no-network.js';

const FIRST = 'sk-test-first';
const SECOND = 'sk-test-second';
const KEYS = `${FIRST},${SECOND}`;
/** What OpenAI answers with. No message names a status or a class, so both come from the type and the code. */
const REFUSALS = {
  401: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'Incorrect API key' },
  429: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'You exceeded your current quota' },
  throttled: { type: 'invalid_request_error', code: 'inference_rate_limit_exceeded', message: 'Try again shortly' },
  server: { type: 'server_error', code: null, message: 'The model failed' },
};
/** The reply's audio: 480 bytes, 10 ms at 24 kHz. */
const PCM = Buffer.alloc(480, 0x2a);

/**
 * Where a refused key is refused: at the upgrade, in the answer to `session.update`, or in the reply itself, whose
 * `response.done` then fails before any audio or after the first frame of it.
 */
type Mode = 'upgrade' | 'session' | 'reply' | 'reply after audio';
type Refusal = keyof typeof REFUSALS;

class FakeSocket extends EventEmitter {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  /** The `Authorization` header of each upgrade, in order. */
  static keys: string[] = [];
  /** What a refused key is answered with; with none, no key is refused. */
  static status: Refusal | undefined;
  static mode: Mode = 'upgrade';
  /** Whether the second key is refused too. */
  static refuseEvery = false;
  /** How many sockets have closed. */
  static closed = 0;
  readyState = FakeSocket.OPEN;
  private readonly refusal: Refusal | undefined;

  constructor(_url: string, { headers }: { headers: Record<string, string> }) {
    super();
    FakeSocket.keys.push(headers.Authorization);
    const spared = headers.Authorization === `Bearer ${SECOND}` && !FakeSocket.refuseEvery;
    this.refusal = spared ? undefined : FakeSocket.status;
    queueMicrotask(() => {
      if (this.refusal && FakeSocket.mode === 'upgrade') {
        const response = Object.assign(new EventEmitter(), { statusCode: this.refusal, headers: {} });
        this.emit('unexpected-response', {}, response);
        response.emit('data', Buffer.from(JSON.stringify({ error: REFUSALS[this.refusal] })));
        response.emit('end');
        return;
      }
      this.emit('open');
      this.emit('message', JSON.stringify({ type: 'session.created' }));
    });
  }

  send(data: string): void {
    const frame = JSON.parse(data) as { type?: string; response?: { metadata?: unknown } };
    queueMicrotask(() => {
      if (frame.type === 'session.update') {
        const refused = this.refusal && FakeSocket.mode === 'session';
        const event = refused ? { type: 'error', error: REFUSALS[this.refusal!] } : { type: 'session.updated' };
        this.emit('message', JSON.stringify(event));
      } else if (frame.type === 'response.create') {
        const id = 'resp_1';
        const metadata = frame.response?.metadata ?? null;
        const created = { type: 'response.created', response: { id, status: 'in_progress', metadata } };
        const audio = { type: 'response.output_audio.delta', response_id: id, delta: PCM.toString('base64') };
        const spoken = {
          type: 'response.output_audio_transcript.done',
          response_id: id,
          item_id: 'item_1',
          content_index: 0,
          transcript: 'Hello there.',
        };
        const done = (status: string, details: unknown) => ({
          type: 'response.done',
          response: { id, status, status_details: details, metadata },
        });
        const reply = this.refusal
          ? [
              created,
              ...(FakeSocket.mode === 'reply after audio' ? [audio] : []),
              done('failed', { type: 'failed', error: REFUSALS[this.refusal] }),
            ]
          : [created, audio, spoken, done('completed', null)];
        for (const event of reply) this.emit('message', JSON.stringify(event));
      }
    });
  }

  close(): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    FakeSocket.closed += 1;
    this.emit('close', 1000);
  }

  terminate(): void {
    this.close();
  }
}

// Use a hoisted factory to avoid loading ws or referencing the fake before initialization.
vi.mock('ws', () => ({
  default: new Proxy(class {}, {
    construct: (_target, args: ConstructorParameters<typeof FakeSocket>) => new FakeSocket(...args),
    get: (_target, prop) => Reflect.get(FakeSocket, prop),
  }),
}));

beforeEach(() => {
  refuseFetch();
  vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY_OPENAI', 'ordered');
  FakeSocket.keys = [];
  FakeSocket.status = undefined;
  FakeSocket.mode = 'upgrade';
  FakeSocket.refuseEvery = false;
  FakeSocket.closed = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** What a call rejected with, or `undefined` when it resolved. */
const failureOf = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (err: unknown) => err
  );

describe('OpenAIRealtimeBatchTTS with a list of keys', () => {
  it.each([
    ['upgrade', 429, 'billing'],
    ['upgrade', 401, 'auth'],
    ['session', 429, 'billing'],
    ['session', 401, 'auth'],
    // The key is taken at the setup, and the reply fails before any audio.
    ['reply', 429, 'billing'],
    ['reply', 401, 'auth'],
  ] as const)('speaks on the second key after %s refusal %s of the first', async (mode, status, kind) => {
    FakeSocket.mode = mode;
    FakeSocket.status = status;
    const failed = vi.spyOn(ApiKeyPool.prototype, 'markFailed');

    const clip = await new OpenAIRealtimeBatchTTS({ apiKey: KEYS }).synthesize('Hello there.');

    expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`]);
    expect(failed).toHaveBeenCalledWith(FIRST, kind, expect.objectContaining({ status }));
    expect(clip.format).toBe('wav');
    expect(clip.audio.subarray(44).equals(PCM)).toBe(true);
    expect(clip.spoken?.verdict.match).toBe(true);
  });

  it('remembers a refused key: the next call starts on the key that answered', async () => {
    FakeSocket.status = 401;
    const tts = new OpenAIRealtimeBatchTTS({ apiKey: KEYS });

    await tts.synthesize('Hello there.');
    await tts.synthesize('Hello there.');

    expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`, `Bearer ${SECOND}`]);
  });

  it.each([
    ['upgrade', 401, 'auth'],
    ['upgrade', 429, 'quota'],
    ['session', 401, 'auth'],
    ['session', 429, 'quota'],
    ['reply', 401, 'auth'],
    ['reply', 429, 'quota'],
  ] as const)('throws %s refusal %s as %s when every key is refused', async (mode, status, errorClass) => {
    FakeSocket.mode = mode;
    FakeSocket.status = status;
    FakeSocket.refuseEvery = true;

    const failure = await failureOf(new OpenAIRealtimeBatchTTS({ apiKey: KEYS }).synthesize('Hello there.'));

    expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`]);
    expect(failure).toBeInstanceOf(VoicePipelineError);
    expect(failure).toMatchObject({ kind: 'tts', provider: 'openai-realtime-batch', errorClass });
  });

  describe('a reply that fails', () => {
    it('before any audio, for a throttle, is read again by the next key, and the next call starts there', async () => {
      FakeSocket.mode = 'reply';
      FakeSocket.status = 'throttled';
      const failed = vi.spyOn(ApiKeyPool.prototype, 'markFailed');
      const tts = new OpenAIRealtimeBatchTTS({ apiKey: KEYS });

      const clip = await tts.synthesize('Hello there.');

      expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`]);
      expect(failed).toHaveBeenCalledExactlyOnceWith(FIRST, 'quota', expect.objectContaining({ status: 429 }));
      expect(clip.audio.subarray(44).equals(PCM)).toBe(true);
      expect(FakeSocket.closed).toBe(2);

      await tts.synthesize('Hello there.');

      expect(FakeSocket.keys.slice(2)).toEqual([`Bearer ${SECOND}`]);
    });

    it('after audio, for a spent key, is not read again: the call fails as quota and the next one starts on the next key', async () => {
      FakeSocket.mode = 'reply after audio';
      FakeSocket.status = 429;
      const failed = vi.spyOn(ApiKeyPool.prototype, 'markFailed');
      const tts = new OpenAIRealtimeBatchTTS({ apiKey: KEYS });

      const failure = await failureOf(tts.synthesize('Hello there.'));

      expect(failure).toBeInstanceOf(VoicePipelineError);
      expect(failure).toMatchObject({ errorClass: 'quota', message: 'You exceeded your current quota' });
      expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`]);
      expect(failed).toHaveBeenCalledExactlyOnceWith(FIRST, 'billing', expect.objectContaining({ status: 429 }));
      expect(FakeSocket.closed).toBe(1);

      await tts.synthesize('Hello there.');

      expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`]);
    });

    it.each(['reply', 'reply after audio'] as const)(
      "for a server error (%s) is not the key's fault: one attempt, and no key marked",
      async (mode) => {
        FakeSocket.mode = mode;
        FakeSocket.status = 'server';
        const failed = vi.spyOn(ApiKeyPool.prototype, 'markFailed');

        const failure = await failureOf(new OpenAIRealtimeBatchTTS({ apiKey: KEYS }).synthesize('Hello there.'));

        expect(failure).toMatchObject({ errorClass: 'service', retryable: true, message: 'The model failed' });
        expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`]);
        expect(failed).not.toHaveBeenCalled();
      }
    );

    it.each([
      [401, 'auth', false],
      [429, 'quota', true],
      ['throttled', 'quota', true],
      ['server', 'service', true],
    ] as const)('for %s keeps its class with a single key: %s', async (status, errorClass, retryable) => {
      FakeSocket.mode = 'reply';
      FakeSocket.status = status;

      const failure = await failureOf(new OpenAIRealtimeBatchTTS({ apiKey: FIRST }).synthesize('Hello there.'));

      expect(failure).toBeInstanceOf(VoicePipelineError);
      expect(failure).toMatchObject({ errorClass, retryable, message: REFUSALS[status].message });
      expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`]);
    });
  });

  it('speaks with a single key', async () => {
    const clip = await new OpenAIRealtimeBatchTTS({ apiKey: FIRST }).synthesize('Hello there.', { format: 'pcm' });

    expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`]);
    expect(clip.audio.equals(PCM)).toBe(true);
  });
});
