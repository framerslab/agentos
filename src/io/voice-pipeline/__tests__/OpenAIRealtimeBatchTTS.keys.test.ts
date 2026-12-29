/**
 * @module voice-pipeline/__tests__/OpenAIRealtimeBatchTTS.keys
 *
 * The one-shot Realtime provider with a list of keys: a key refused at the upgrade or at the session's setup gives way
 * to the next, as the streaming provider's own failover test holds it
 * (`src/core/providers/__tests__/openai-realtime-key-failover.test.ts`). `ws` is replaced by a socket that reads the
 * key each upgrade carries, and `fetch` sends nothing, so no test here opens a network socket or calls the vendor.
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
const REFUSALS = {
  401: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'Incorrect API key' },
  429: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'You exceeded your current quota' },
};
/** The reply's audio: 480 bytes, 10 ms at 24 kHz. */
const PCM = Buffer.alloc(480, 0x2a);

type Mode = 'upgrade' | 'session';
type Status = keyof typeof REFUSALS;

class FakeSocket extends EventEmitter {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  /** The `Authorization` header of each upgrade, in order. */
  static keys: string[] = [];
  /** The status a refused key is answered with; with none, no key is refused. */
  static status: Status | undefined;
  static mode: Mode = 'upgrade';
  /** Whether the second key is refused too. */
  static refuseEvery = false;
  readyState = FakeSocket.OPEN;
  private readonly refusal: Status | undefined;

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
        const event = this.refusal ? { type: 'error', error: REFUSALS[this.refusal] } : { type: 'session.updated' };
        this.emit('message', JSON.stringify(event));
      } else if (frame.type === 'response.create') {
        const id = 'resp_1';
        const metadata = frame.response?.metadata ?? null;
        const reply = [
          { type: 'response.created', response: { id, status: 'in_progress', metadata } },
          { type: 'response.output_audio.delta', response_id: id, delta: PCM.toString('base64') },
          {
            type: 'response.output_audio_transcript.done',
            response_id: id,
            item_id: 'item_1',
            content_index: 0,
            transcript: 'Hello there.',
          },
          { type: 'response.done', response: { id, status: 'completed', status_details: null, metadata } },
        ];
        for (const event of reply) this.emit('message', JSON.stringify(event));
      }
    });
  }

  close(): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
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
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('OpenAIRealtimeBatchTTS with a list of keys', () => {
  it.each([
    ['upgrade', 429, 'billing'],
    ['upgrade', 401, 'auth'],
    ['session', 429, 'billing'],
    ['session', 401, 'auth'],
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
    [401, 'auth'],
    [429, 'quota'],
  ] as const)('throws the %s refusal as %s when every key is refused', async (status, errorClass) => {
    FakeSocket.status = status;
    FakeSocket.refuseEvery = true;

    const failure = await new OpenAIRealtimeBatchTTS({ apiKey: KEYS }).synthesize('Hello there.').then(
      () => undefined,
      (err: unknown) => err
    );

    expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`]);
    expect(failure).toBeInstanceOf(VoicePipelineError);
    expect(failure).toMatchObject({ kind: 'tts', provider: 'openai-realtime-batch', errorClass });
  });

  it('speaks with a single key', async () => {
    const clip = await new OpenAIRealtimeBatchTTS({ apiKey: FIRST }).synthesize('Hello there.', { format: 'pcm' });

    expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`]);
    expect(clip.audio.equals(PCM)).toBe(true);
  });
});
