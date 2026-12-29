import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { refuseFetch } from '../../voice-pipeline/__tests__/no-network.js';
import type {
  ScriptedRealtimeSocket,
  ScriptedReply,
} from '../../voice-pipeline/__tests__/scripted-realtime-socket.js';
import type { OpenAIRealtimeSpeechResponse } from '../providers/OpenAIRealtimeTextToSpeechProvider.js';
import { SpeechRuntime } from '../SpeechRuntime.js';

/**
 * SpeechRuntime speaking through its own `openai-realtime`, with nothing replaced but the socket: the runtime loads the
 * real provider, which opens the real Realtime session, and `ws` is a class that plays a scripted reply. The speech
 * endpoint is a stubbed `fetch`; a test that stubs none refuses every request.
 */
const wire = vi.hoisted(() => ({
  /** What every socket answers a `response.create` with. */
  reply: {} as ScriptedReply,
  /** The sockets opened, in order, and the `Authorization` header each was opened with. */
  sockets: [] as ScriptedRealtimeSocket[],
  authorizations: [] as string[],
}));

vi.mock('ws', async () => {
  const { ScriptedRealtimeSocket: Scripted } = await import('../../voice-pipeline/__tests__/scripted-realtime-socket.js');
  class RuntimeSocket extends Scripted {
    static readonly OPEN = 1;

    constructor(url: string, options: { headers: Record<string, string> }) {
      super(url, wire.reply);
      wire.sockets.push(this);
      wire.authorizations.push(options.headers.Authorization);
    }
  }
  return { default: RuntimeSocket };
});

/** The first millisecond of the day OpenAI shuts down the speech endpoint's models, as the retirement table holds it. */
const SHUTDOWN = Date.parse('2027-01-06T00:00:00Z');
/** The reply's audio: 4,800 bytes, a tenth of a second at 24 kHz. */
const PCM = Buffer.alloc(4800, 0x2a);

/** Stubs the speech endpoint, which answers every request with `mp3 bytes`. */
function stubSpeechEndpoint(): Mock<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>> {
  const fetchStub = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('mp3 bytes'));
  vi.stubGlobal('fetch', fetchStub);
  return fetchStub;
}

describe('SpeechRuntime speaking through openai-realtime over a scripted socket', () => {
  beforeEach(() => {
    refuseFetch();
    wire.reply = { frames: [PCM], transcript: 'Hello there.' };
    wire.sockets.length = 0;
    wire.authorizations.length = 0;
  });
  afterEach(() => vi.unstubAllGlobals());

  it('speaks for a host that sets only OPENAI_API_KEY', async () => {
    const runtime = new SpeechRuntime({ env: { OPENAI_API_KEY: 'fixture-key' } });

    const clip = await runtime.createSession().speak('Hello there.');

    expect(clip.mimeType).toBe('audio/wav');
    expect(clip.audioBuffer.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(clip.audioBuffer.subarray(44).equals(PCM)).toBe(true);
    expect(clip.durationSeconds).toBe(0.1);
    expect(clip.usage?.modelUsed).toBe('gpt-realtime-2.1-mini');
    expect(clip.providerResponse).toEqual({
      model: 'gpt-realtime-2.1-mini',
      spoken: { transcript: 'Hello there.', verdict: { match: true, ratio: 1 } },
      sampleRateHz: 24_000,
    });

    expect(wire.sockets).toHaveLength(1);
    const [socket] = wire.sockets;
    expect(socket!.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    expect(wire.authorizations).toEqual(['Bearer fixture-key']);
    expect(socket!.sentOf('session.update')[0]!.session.audio.output.voice).toBe('marin');
    expect(socket!.sentOf('response.create')[0]!.response.instructions).toContain('Hello there.');
    expect(socket!.closes).toBe(1);
  });

  it('reports the failure of a reply to the session that asked for it', async () => {
    wire.reply = { status: 'failed', statusDetails: { type: 'failed', error: { type: 'server_error', message: 'The model failed' } } };
    const session = new SpeechRuntime({ env: { OPENAI_API_KEY: 'fixture-key' } }).createSession();
    const errors: string[] = [];
    session.on('error', ({ error }) => errors.push(error.message));

    await expect(session.speak('Hello there.')).rejects.toThrow('The model failed');

    expect(errors).toEqual(['The model failed']);
    expect(wire.sockets[0]!.closes).toBe(1);
  });

  it('speaks a call that names a speech-endpoint model from the shutdown date, and says which model spoke', async () => {
    const fetchStub = stubSpeechEndpoint();
    let at = SHUTDOWN - 1;
    const runtime = new SpeechRuntime({ env: { OPENAI_API_KEY: 'fixture-key' }, now: () => at });
    const speak = () => [
      runtime.createSession().speak('Hello there.', { model: 'tts-1' }),
      runtime.getTTS()!.synthesize('Hello there.', { model: 'tts-1' }),
    ];

    for (const clip of await Promise.all(speak())) {
      expect(clip.audioBuffer.toString()).toBe('mp3 bytes');
      expect(clip.mimeType).toBe('audio/mpeg');
      expect(clip.usage?.modelUsed).toBe('tts-1');
    }
    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect(wire.sockets).toEqual([]);

    // The same runtime, on the day the model ends.
    at = SHUTDOWN;

    for (const clip of await Promise.all(speak())) {
      expect(clip.mimeType).toBe('audio/wav');
      expect(clip.usage?.modelUsed).toBe('gpt-realtime-2.1-mini');
      const response = clip.providerResponse as OpenAIRealtimeSpeechResponse;
      expect(response.model).toBe('gpt-realtime-2.1-mini');
      expect(response.requestedModel).toBe('tts-1');
    }
    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect(wire.sockets).toHaveLength(2);
  });
});
