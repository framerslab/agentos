import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAIRealtimeTranscriptionSTT } from '../../../io/voice-pipeline/providers/OpenAIRealtimeTranscriptionSTT.js';
import { OpenAIRealtimeTTS } from '../../../io/voice-pipeline/providers/OpenAIRealtimeTTS.js';
import { readUpgradeRefusal } from '../../../io/voice-pipeline/providers/openAIRealtimeRefusal.js';
import { VoicePipelineError } from '../../../io/voice-pipeline/VoicePipelineError.js';
import { ApiKeyPool } from '../ApiKeyPool.js';
import { OpenAIConnectionRefusal } from '../OpenAIKeyPool.js';

const FIRST = 'sk-test-first';
const SECOND = 'sk-test-second';
const KEYS = `${FIRST},${SECOND}`;
const REFUSALS = {
  400: { type: 'invalid_request_error', code: 'invalid_value', message: 'Invalid input' },
  401: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'Incorrect API key' },
  429: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'You exceeded your current quota' },
};

type Mode = 'upgrade' | 'upgrade body error' | 'session';
type Status = keyof typeof REFUSALS;

class FakeSocket extends EventEmitter {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static keys: string[] = [];
  static status: Status | undefined;
  static mode: Mode = 'upgrade';
  readyState = FakeSocket.OPEN;
  private readonly refusal: Status | undefined;

  constructor(_url: string, { headers }: { headers: Record<string, string> }) {
    super();
    FakeSocket.keys.push(headers.Authorization);
    this.refusal = headers.Authorization === `Bearer ${SECOND}` ? undefined : FakeSocket.status;
    queueMicrotask(() => {
      if (this.refusal && FakeSocket.mode !== 'session') {
        const response = Object.assign(new EventEmitter(), { statusCode: this.refusal, headers: {} });
        if (!this.emit('unexpected-response', {}, response)) {
          this.emit('error', new Error(`Unexpected server response: ${this.refusal}`));
          return;
        }
        if (FakeSocket.mode === 'upgrade body error') {
          response.emit('error', new Error('Upgrade response body interrupted'));
        } else {
          response.emit('data', Buffer.from(JSON.stringify({ error: REFUSALS[this.refusal] })));
          response.emit('end');
        }
        return;
      }
      this.emit('open');
      this.emit('message', JSON.stringify({ type: 'session.created' }));
    });
  }

  send(data: string): void {
    if (JSON.parse(data).type !== 'session.update') return;
    queueMicrotask(() => {
      const event = this.refusal
        ? { type: 'error', error: REFUSALS[this.refusal] }
        : { type: 'session.updated' };
      this.emit('message', JSON.stringify(event));
    });
  }

  close(): void {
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
  vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY_OPENAI', 'ordered');
  FakeSocket.keys = [];
  FakeSocket.status = undefined;
  FakeSocket.mode = 'upgrade';
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each([
  { name: 'Realtime TTS', start: (apiKey: string) => new OpenAIRealtimeTTS({ apiKey }).startSession() },
  { name: 'Realtime transcription', start: (apiKey: string) => new OpenAIRealtimeTranscriptionSTT({ apiKey }).startSession() },
])('$name', ({ start }) => {
  it.each([
    ['upgrade', 429, 'billing'],
    ['upgrade', 401, 'auth'],
    ['upgrade body error', 429, 'quota'],
    ['upgrade body error', 401, 'auth'],
    ['session', 429, 'billing'],
    ['session', 401, 'auth'],
  ] as const)('fails over after %s refusal %s', async (mode, status, kind) => {
    FakeSocket.mode = mode;
    FakeSocket.status = status;
    const failed = vi.spyOn(ApiKeyPool.prototype, 'markFailed');

    const session = await start(KEYS);
    session.close();

    expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`]);
    expect(failed).toHaveBeenCalledWith(FIRST, kind, expect.objectContaining({ status }));
  });

  it.each(['upgrade', 'session'] as const)('returns bad request after one %s attempt', async (mode) => {
    FakeSocket.mode = mode;
    FakeSocket.status = 400;
    const failed = vi.spyOn(ApiKeyPool.prototype, 'markFailed');

    await expect(start(KEYS)).rejects.toThrow(/400|Invalid input/);
    expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`]);
    expect(failed).not.toHaveBeenCalled();
  });

  it('opens a session with a single configured key', async () => {
    const session = await start(FIRST);
    session.close();
    expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`]);
  });

  it.each([[401, 'auth'], [429, 'quota']] as const)('classes a session refused with %s as %s', async (status, errorClass) => {
    FakeSocket.mode = 'session';
    FakeSocket.status = status;

    const error = await start(FIRST).then(() => undefined, (err: unknown) => err);
    expect(VoicePipelineError.classifyError(error, { kind: 'stt', provider: 'openai' }).errorClass).toBe(errorClass);
  });

  it('keeps the status of a refused upgrade whose body is interrupted', async () => {
    FakeSocket.mode = 'upgrade body error';
    FakeSocket.status = 401;

    const error = await start(FIRST).then(() => undefined, (err: unknown) => err as Error);
    expect(error?.message).toMatch(/\b401\b/);
    expect(VoicePipelineError.classifyError(error, { kind: 'stt', provider: 'openai' }).errorClass).toBe('auth');
    expect(FakeSocket.keys).toEqual([`Bearer ${FIRST}`]);
  });
});

it('keeps a bounded part of a refused upgrade body', async () => {
  const response = Object.assign(new EventEmitter(), { statusCode: 429, headers: {} });
  const refused = new Promise<Error>((resolve) => {
    readUpgradeRefusal(response as never, (status) => `Unexpected server response: ${status}`, resolve);
  });
  for (let chunk = 0; chunk < 64; chunk++) response.emit('data', Buffer.alloc(64 * 1024, 'x'));
  response.emit('end');

  const error = await refused;
  expect(error).toBeInstanceOf(OpenAIConnectionRefusal);
  const { refusal } = error as OpenAIConnectionRefusal;
  expect(refusal.status).toBe(429);
  expect(refusal.body?.length).toBeLessThanOrEqual(8 * 1024);
});
