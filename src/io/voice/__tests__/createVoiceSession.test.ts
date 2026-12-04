import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createVoiceSession, registerVoiceProvider } from '../index.js';
import { agent, type AgentOptions } from '../../../api/agent.js';
import type { VoiceConfig } from '../../../api/types.js';
import { VoicePipelineOrchestrator } from '../../voice-pipeline/VoicePipelineOrchestrator.js';
import { HardCutBargeinHandler } from '../../voice-pipeline/HardCutBargeinHandler.js';
import { ManualEndpointDetector } from '../ManualEndpointDetector.js';
import type { IStreamTransport, StreamingSTTSession, StreamingTTSSession } from '../../voice-pipeline/types.js';
import type { RTCDataChannelLike, RTCPeerConnectionLike } from '../../voice-pipeline/WebRTCStreamTransport.js';
import {
  FakeAudioSource, FakeAudioStream, FakePublication, FakeRoom, FakeTrack, PARTICIPANT_KIND_STANDARD,
  capturedSamples, fakePublishingRtc, fakeRtc, rtcFrame,
} from '../../hearing/__tests__/livekit-fakes.js';

function fixture() {
  const sends: string[] = [];
  const stt = Object.assign(new EventEmitter(), {
    pushAudio: vi.fn(async () => {}),
    flush: vi.fn(async () => {}),
    close: vi.fn(),
  }) as StreamingSTTSession;
  const tts = Object.assign(new EventEmitter(), {
    pushTokens: (text: string) => sends.push(text),
    flush: async () => {
      tts.emit('audio', { audio: Buffer.alloc(640), format: 'pcm', durationMs: 20, sampleRate: 16000, text: '' });
      tts.emit('flush_complete');
    },
    cancel: vi.fn(),
    close: vi.fn(),
  }) as StreamingTTSSession;
  const sttLoad = vi.fn(async () => ({}));
  const ttsLoad = vi.fn(async () => ({}));
  const unregisterSTT = registerVoiceProvider({
    id: 'fixture-stt', kind: 'stt', local: true, load: sttLoad,
    create: () => ({ providerId: 'fixture-stt', isStreaming: true, startSession: async () => stt }),
  });
  const unregisterTTS = registerVoiceProvider({
    id: 'fixture-tts', kind: 'tts', local: true, load: ttsLoad,
    create: () => ({ providerId: 'fixture-tts', startSession: async () => tts }),
  });
  const agent = { sendText: vi.fn(async function* () { yield 'reply'; }) };
  const config = { agent, stt: ['fixture-stt'], tts: ['fixture-tts'] };
  return { stt, tts, sends, agent, config, sttLoad, ttsLoad, unregister: () => { unregisterSTT(); unregisterTTS(); } };
}

function transcript(stt: StreamingSTTSession, text: string) {
  stt.emit('transcript', { text, isFinal: true, confidence: 1, words: [] });
}

describe('createVoiceSession', () => {
  it('links the first participant, answers on a native track and closes when the participant leaves', async () => {
    FakeAudioSource.created.length = 0;
    FakeAudioStream.opened.length = 0;
    const f = fixture();
    const room = new FakeRoom();
    const importer = vi.fn(async () => ({ ...fakeRtc(), ...fakePublishingRtc() }));
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'livekit', room }, importer, turnHandling: { turnDetection: 'manual' },
      });
      try {
        expect(importer.mock.calls).toEqual([['@livekit/rtc-node']]);
        room.join('caller', PARTICIPANT_KIND_STANDARD, new FakePublication(new FakeTrack('microphone')));
        await vi.waitFor(() => expect(FakeAudioStream.opened).toHaveLength(1));
        FakeAudioStream.opened[0]!.push(rtcFrame([100, -100], 16000, 1));
        await vi.waitFor(() => expect(f.stt.pushAudio).toHaveBeenCalledOnce());
        const events: string[] = [];
        session.on('user_input_transcribed', () => events.push('transcript'));
        session.on('speech_created', () => events.push('speech'));
        transcript(f.stt, 'caller turn');
        session.commitUserTurn();
        await vi.waitFor(() => expect(capturedSamples()).toBeGreaterThan(0));
        expect(session.state).toBe('speaking');
        expect(events).toEqual(['transcript', 'speech']);
        FakeAudioSource.created[0]!.playOut();
        await vi.waitFor(() => expect(session.state).toBe('listening'));
        const prompt = session.say('menu');
        await vi.waitFor(() => expect(f.sends).toEqual(['reply', 'menu']));
        await session.interrupt();
        await prompt;
        expect(session.state).toBe('listening');
        room.leave('caller');
        await vi.waitFor(() => expect(session.state).toBe('closed'));
      } finally { await session.close(); }
    } finally { f.unregister(); }
  });

  it('waits for the linked participant receipt when explicit room playout requests it', async () => {
    FakeAudioSource.created.length = 0;
    const f = fixture();
    const room = new FakeRoom();
    room.join('listener', PARTICIPANT_KIND_STANDARD);
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'livekit', room, playout: 'participant' },
        importer: async () => ({ ...fakeRtc(), ...fakePublishingRtc() }),
      });
      try {
        const prompt = session.say('wait for receipt');
        const announcement = () => room.sentOn('agentos.voice')
          .map(({ text }) => JSON.parse(text))
          .find((message) => message.type === 'audio');
        await vi.waitFor(() => expect(announcement()).toBeDefined());
        const { generation, sequence, sampleRate, samples } = announcement();
        FakeAudioSource.created[0]!.playOut();
        expect(session.state).toBe('speaking');
        const receipt = JSON.stringify({ type: 'playback', generation, sequence, sampleRate, playedSamples: samples });
        room.textHandlers.get('agentos.voice')!({
          readAll: async () => receipt,
          async *[Symbol.asyncIterator]() { yield receipt; },
        }, { identity: 'listener' });
        await prompt;
        expect(session.state).toBe('listening');
      } finally { await session.close(); }
    } finally { f.unregister(); }
  });

  it('sends pause before resume when a participant clear takes time', async () => {
    FakeAudioSource.created.length = 0;
    const f = fixture();
    const room = new FakeRoom();
    room.join('listener', PARTICIPANT_KIND_STANDARD);
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'livekit', room, playout: 'participant' },
        importer: async () => ({ ...fakeRtc(), ...fakePublishingRtc() }),
      });
      try {
        const prompt = session.say('menu');
        const messages = () => room.sentOn('agentos.voice').map(({ text }) => JSON.parse(text));
        await vi.waitFor(() => expect(messages().some(message => message.type === 'audio')).toBe(true));
        const pause = session.transport.sendControl({ type: 'barge_in', action: { type: 'pause', fadeMs: 100 } });
        const resume = session.transport.sendControl({ type: 'barge_in', action: { type: 'resume' } });
        const clear = () => messages().find((message) => message.type === 'clear');
        await vi.waitFor(() => expect(clear()).toBeDefined());
        const { generation, clearId } = clear();
        const receipt = JSON.stringify({ type: 'cleared', generation, clearId });
        room.textHandlers.get('agentos.voice')!({
          readAll: async () => receipt,
          async *[Symbol.asyncIterator]() { yield receipt; },
        }, { identity: 'listener' });
        await Promise.all([pause, resume, prompt]);
        const actions = messages().filter(message => message.type === 'barge_in').map(message => message.action.type);
        expect(actions).toEqual(['pause', 'resume']);
      } finally { await session.close(); }
    } finally { f.unregister(); }
  });

  it('plays a standalone prompt and keeps its floor until the transport reports playout', async () => {
    const f = fixture();
    let played!: () => void;
    const transport = Object.assign(new EventEmitter(), {
      id: 'test', state: 'open' as const, playbackFormat: 'pcm' as const,
      sendAudio: vi.fn(async () => {}), sendControl: vi.fn(async () => {}), close: vi.fn(),
      waitForPlayout: vi.fn(() => new Promise<void>(resolve => { played = resolve; })),
    }) satisfies IStreamTransport;
    try {
      const session = await createVoiceSession({ ...f.config, transport: { kind: 'transport', transport } });
      try {
        const speech = vi.fn();
        session.on('speech_created', speech);
        const saying = session.say('menu', { allowInterruptions: false });
        await vi.waitFor(() => expect(transport.waitForPlayout).toHaveBeenCalledOnce());
        expect(session.state).toBe('speaking');
        transport.emit('message', { type: 'text_input', text: 'interrupt the prompt' });
        expect(f.agent.sendText).not.toHaveBeenCalled();
        played();
        await saying;
        expect(session.state).toBe('listening');
        expect(speech).toHaveBeenCalledWith(expect.objectContaining({ source: 'say' }));
        expect(transport.sendAudio).toHaveBeenCalledOnce();
        expect(f.sends).toEqual(['menu']);
      } finally { await session.close(); }
    } finally { f.unregister(); }
  });

  it('opens on a WebSocket, gates PCM and commits or discards recognised words explicitly', async () => {
    const f = fixture();
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1, send: vi.fn((_data: unknown, done?: () => void) => done?.()), close: vi.fn(), bufferedAmount: 0,
    });
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'websocket', socket }, turnHandling: { turnDetection: 'manual' },
      });
      try {
        expect(f.sttLoad).toHaveBeenCalledOnce();
        expect(f.ttsLoad).toHaveBeenCalledOnce();
        const states = vi.fn();
        session.on('agent_state_changed', states);
        session.setAudioEnabled(false);
        socket.emit('message', Buffer.alloc(320), true);
        expect(f.stt.pushAudio).not.toHaveBeenCalled();
        expect(states).toHaveBeenLastCalledWith(expect.objectContaining({ newState: 'idle' }));
        session.setAudioEnabled(true);
        socket.emit('message', Buffer.alloc(320), true);
        await vi.waitFor(() => expect(f.stt.pushAudio).toHaveBeenCalledOnce());
        transcript(f.stt, 'discard');
        session.clearUserTurn();
        f.stt.emit('speech_end');
        socket.emit('message', Buffer.alloc(320), true);
        transcript(f.stt, 'keep');
        f.stt.emit('speech_end');
        expect(f.agent.sendText).not.toHaveBeenCalled();
        session.commitUserTurn();
        await vi.waitFor(() => expect(f.agent.sendText).toHaveBeenCalledWith('keep', expect.any(Object)));
      } finally { await session.close(); }
    } finally { f.unregister(); }
  });

  it('opens an agent configured with speech IDs without starting a scoped call', async () => {
    const f = fixture();
    const a = agent({ voice: { enabled: true, stt: 'fixture-stt', tts: 'fixture-tts' } });
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1, send: vi.fn((_data: unknown, done?: () => void) => done?.()), close: vi.fn(),
    });
    try {
      expect(f.sttLoad).not.toHaveBeenCalled();
      const session = await a.voiceSession({ transport: { kind: 'websocket', socket } });
      expect(session.state).toBe('listening');
      expect(f.sttLoad).toHaveBeenCalledOnce();
      await session.close();
    } finally { await a.close(); f.unregister(); }
  });

  it('opens a typed agent configuration using the documented streaming equivalent of a legacy ID', async () => {
    const f = fixture();
    const configured = vi.fn(async () => f.stt);
    const unregister = registerVoiceProvider({
      id: 'deepgram-streaming', kind: 'stt', local: true, load: async () => ({}),
      create: () => ({ providerId: 'deepgram-streaming', isStreaming: true, startSession: configured }),
    });
    const voice: VoiceConfig = { enabled: true, stt: 'deepgram', tts: 'fixture-tts' };
    const options: AgentOptions = { voice };
    const a = agent(options);
    const transport = Object.assign(new EventEmitter(), {
      id: 'voice-ids', state: 'open' as const, sendAudio: vi.fn(async () => {}),
      sendControl: vi.fn(async () => {}), close: vi.fn(),
    }) satisfies IStreamTransport;
    try {
      const session = await a.voiceSession!({ transport: { kind: 'transport', transport } });
      try {
        expect(configured).toHaveBeenCalledOnce();
        expect(f.sttLoad).not.toHaveBeenCalled();
      } finally { await session.close(); }
    } finally { await a.close(); unregister(); f.unregister(); }
  });

  it('resolves the orchestrator configuration IDs when provider instances are omitted', async () => {
    const f = fixture();
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1, send: vi.fn((_data: unknown, done?: () => void) => done?.()), close: vi.fn(),
    });
    const { WebSocketStreamTransport } = await import('../../voice-pipeline/WebSocketStreamTransport.js');
    const { snapshotVoiceProviders } = await import('../registry.js');
    const pipeline = new VoicePipelineOrchestrator({ stt: 'fixture-stt', tts: 'fixture-tts' });
    try {
      const session = await pipeline.startSession(new WebSocketStreamTransport(socket, { sampleRate: 16000 }), f.agent, {
        providerContext: { registry: snapshotVoiceProviders() },
        endpointDetector: new ManualEndpointDetector(), bargeinHandler: new HardCutBargeinHandler(),
      });
      expect(session.state).toBe('listening');
      expect(f.sttLoad).toHaveBeenCalledOnce();
      expect(f.ttsLoad).toHaveBeenCalledOnce();
      await session.close();
    } finally { f.unregister(); }
  });

  it('uses a local provider when a named provider is unavailable', async () => {
    const f = fixture();
    const transport = Object.assign(new EventEmitter(), {
      id: 'fallback', state: 'open' as const, sendAudio: vi.fn(async () => {}),
      sendControl: vi.fn(async () => {}), close: vi.fn(),
    }) satisfies IStreamTransport;
    try {
      const session = await createVoiceSession({ ...f.config, stt: ['unavailable-test-stt'], transport: { kind: 'transport', transport } });
      try { expect(f.sttLoad).toHaveBeenCalledOnce(); } finally { await session.close(); }
    } finally { f.unregister(); }
  });

  it('commits each client transcript line once under manual turn handling', async () => {
    const f = fixture();
    const transport = Object.assign(new EventEmitter(), {
      id: 'client-lines', state: 'open' as const, sendAudio: vi.fn(async () => {}),
      sendControl: vi.fn(async () => {}), close: vi.fn(),
    }) satisfies IStreamTransport;
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'transport', transport }, turnHandling: { turnDetection: 'manual' },
      });
      try {
        const transcribed = vi.fn();
        session.on('user_input_transcribed', transcribed);
        transport.emit('message', { type: 'transcript', itemId: 'first', text: 'hello', isFinal: true });
        transport.emit('message', { type: 'transcript', itemId: 'second', text: 'world', isFinal: true });
        await vi.waitFor(() => expect(transcribed).toHaveBeenCalledTimes(2));
        session.commitUserTurn();
        expect(f.agent.sendText).toHaveBeenCalledWith('hello world', expect.any(Object));
      } finally { await session.close(); }
    } finally { f.unregister(); }
  });

  it('waits for the matching finals when two keyed recognition items end before either final', async () => {
    const f = fixture();
    const transport = Object.assign(new EventEmitter(), {
      id: 'keyed', state: 'open' as const, sendAudio: vi.fn(async () => {}),
      sendControl: vi.fn(async () => {}), close: vi.fn(),
    }) satisfies IStreamTransport;
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'transport', transport }, turnHandling: { turnDetection: 'stt' },
      });
      try {
        f.stt.emit('speech_end', { itemId: 'first' });
        f.stt.emit('speech_end', { itemId: 'second' });
        f.stt.emit('transcript', { text: 'world', isFinal: true, confidence: 1, words: [], itemId: 'second' });
        expect(f.agent.sendText).not.toHaveBeenCalled();
        f.stt.emit('transcript', { text: 'hello', isFinal: true, confidence: 1, words: [], itemId: 'first' });
        await vi.waitFor(() => expect(f.agent.sendText).toHaveBeenCalledWith('hello world', expect.any(Object)));
      } finally { await session.close(); }
    } finally { f.unregister(); }
  });

  it('tries separately configured models that share one provider ID', async () => {
    const f = fixture();
    const opened: unknown[] = [];
    const unregister = registerVoiceProvider({
      id: 'model-choice', kind: 'stt', local: true, load: async () => ({}),
      create: (_module, { model }) => ({
        providerId: 'same-provider', isStreaming: true,
        async startSession() {
          opened.push(model);
          if (model === 'unavailable') throw new Error('fixture unavailable');
          return f.stt;
        },
      }),
    });
    const transport = Object.assign(new EventEmitter(), {
      id: 'model-choice', state: 'open' as const, sendAudio: vi.fn(async () => {}),
      sendControl: vi.fn(async () => {}), close: vi.fn(),
    }) satisfies IStreamTransport;
    try {
      const session = await createVoiceSession({
        ...f.config, stt: ['model-choice:unavailable', 'model-choice:backup'], transport: { kind: 'transport', transport },
      });
      try { expect(opened).toEqual(['unavailable', 'backup']); } finally { await session.close(); }
    } finally { unregister(); f.unregister(); }
  });

  it('uses heuristic detection with one warning when the semantic module is absent', async () => {
    const f = fixture();
    const warn = vi.fn();
    const sendControl = vi.fn(async () => {});
    const transport = Object.assign(new EventEmitter(), {
      id: 'endpoint', state: 'open' as const, sendAudio: vi.fn(async () => {}),
      sendControl, close: vi.fn(),
    }) satisfies IStreamTransport;
    const importer = vi.fn(async () => { throw new Error('module unavailable'); });
    try {
      const session = await createVoiceSession({
        ...f.config, logger: { info: vi.fn(), warn, error: vi.fn() }, importer,
        transport: { kind: 'transport', transport },
        turnHandling: { turnDetection: 'semantic', classifyEndpoint: async () => 'COMPLETE' },
      });
      try {
        f.stt.emit('speech_start');
        transcript(f.stt, 'A complete choice.');
        f.stt.emit('speech_end');
        await vi.waitFor(() => expect(f.agent.sendText).toHaveBeenCalledWith('A complete choice.', expect.any(Object)));
        expect(importer.mock.calls).toEqual([['@framers/agentos-ext-endpoint-semantic']]);
        expect(warn.mock.calls).toEqual([['Semantic endpoint unavailable, using heuristic detection']]);
      } finally { await session.close(); }
    } finally { f.unregister(); }
  });

  it('cuts a partially emitted reply and uses the backup only for the next prompt', async () => {
    const f = fixture();
    const backupTokens: string[] = [];
    const backup = Object.assign(new EventEmitter(), {
      pushTokens: (text: string) => backupTokens.push(text),
      cancel: vi.fn(), close: vi.fn(),
      flush: async () => { backup.emit('flush_complete'); },
    });
    const unregister = registerVoiceProvider({
      id: 'fixture-tts-backup', kind: 'tts', local: true, load: async () => ({}),
      create: () => ({ providerId: 'fixture-tts-backup', startSession: async () => backup }),
    });
    const transport = Object.assign(new EventEmitter(), {
      id: 'synthesis', state: 'open' as const, playbackFormat: 'pcm' as const,
      sendAudio: vi.fn(async () => {}), sendControl: vi.fn(async () => {}), close: vi.fn(),
    }) satisfies IStreamTransport;
    vi.spyOn(f.tts, 'flush').mockImplementationOnce(async () => {
      f.tts.emit('audio', { audio: Buffer.alloc(320), format: 'pcm', durationMs: 10, sampleRate: 16000, text: '' });
      f.tts.emit('error', new Error('fixture voice provider failed'));
    });
    try {
      const session = await createVoiceSession({
        ...f.config, tts: ['fixture-tts', 'fixture-tts-backup'], transport: { kind: 'transport', transport },
      });
      try {
        const errors = vi.fn();
        session.on('session_error', errors);
        await expect(session.say('partially played')).rejects.toThrow('Partial synthesis');
        expect(errors).toHaveBeenCalledWith(expect.objectContaining({ source: 'tts', recoverable: true }));
        expect(transport.sendAudio).toHaveBeenCalledOnce();
        expect(backupTokens).toEqual([]);
        await session.say('new prompt');
        expect(backupTokens).toEqual(['new prompt']);
      } finally { await session.close(); }
    } finally { unregister(); f.unregister(); }
  });

  it('admits a carrier media stream before recognizing audio and writing a reply', async () => {
    const f = fixture();
    const send = vi.fn((_data: unknown, callback?: () => void) => callback?.());
    const socket = Object.assign(new EventEmitter(), { readyState: 1, send, close: vi.fn() });
    const authorizeStart = vi.fn(({ callSid }: { callSid: string }) => callSid === 'test-call');
    const streamSid = 'test-stream';
    const media = {
      event: 'media', streamSid, media: { track: 'inbound', payload: Buffer.alloc(80, 255).toString('base64') },
    };
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'telephony', socket, carrier: 'twilio', authorizeStart },
        turnHandling: { turnDetection: 'manual' },
      });
      try {
        socket.emit('message', JSON.stringify(media));
        expect(f.stt.pushAudio).not.toHaveBeenCalled();
        socket.emit('message', JSON.stringify({
          event: 'start', streamSid, start: {
            callSid: 'test-call', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
          },
        }));
        expect(authorizeStart).toHaveBeenCalledOnce();
        socket.emit('message', JSON.stringify(media));
        await vi.waitFor(() => expect(f.stt.pushAudio).toHaveBeenCalledOnce());
        transcript(f.stt, 'keypad menu');
        session.commitUserTurn();
        await vi.waitFor(() => expect(send.mock.calls.some(([data]) => typeof data === 'string' && JSON.parse(data).event === 'media')).toBe(true));
      } finally { await session.close(); }
    } finally { f.unregister(); }
  });

  it('retains a carrier start frame delivered while provider selection is pending', async () => {
    const f = fixture();
    let ready!: () => void;
    const loading = new Promise<void>(resolve => { ready = resolve; });
    f.sttLoad.mockImplementationOnce(async () => { await loading; return {}; });
    const authorizeStart = vi.fn(() => true);
    const socket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() });
    const streamSid = 'early-carrier';
    try {
      const opening = createVoiceSession({
        ...f.config, transport: { kind: 'telephony', socket, carrier: 'twilio', authorizeStart },
      });
      socket.emit('message', JSON.stringify({
        event: 'start', streamSid, start: {
          callSid: 'test-call', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
        },
      }));
      ready();
      const session = await opening;
      try {
        expect(authorizeStart).toHaveBeenCalledOnce();
        expect(session.transport.state).toBe('open');
      } finally { await session.close(); }
    } finally { ready(); f.unregister(); }
  });

  it('ignores the cleared recognition item after a fresh audio frame arrives', async () => {
    const f = fixture();
    const transport = Object.assign(new EventEmitter(), {
      id: 'clear-turn', state: 'open' as const, sendAudio: vi.fn(async () => {}),
      sendControl: vi.fn(async () => {}), close: vi.fn(),
    }) satisfies IStreamTransport;
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'transport', transport }, turnHandling: { turnDetection: 'manual' },
      });
      try {
        f.stt.emit('speech_start', { itemId: 'cleared' });
        session.clearUserTurn();
        transport.emit('audio', { samples: new Float32Array(160), sampleRate: 16000, timestamp: 0 });
        f.stt.emit('transcript', { text: 'old words', itemId: 'cleared', isFinal: true, confidence: 1, words: [] });
        f.stt.emit('speech_start', { itemId: 'fresh' });
        f.stt.emit('transcript', { text: 'new words', itemId: 'fresh', isFinal: true, confidence: 1, words: [] });
        session.commitUserTurn();
        expect(f.agent.sendText).toHaveBeenCalledWith('new words', expect.any(Object));
      } finally { await session.close(); }
    } finally { f.unregister(); }
  });

  it('fences an anonymous interruption and resumes the held reply when the host clears the turn', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const transport = Object.assign(new EventEmitter(), {
      id: 'interrupted-turn', state: 'open' as const, sendAudio: vi.fn(async () => {}),
      sendControl: vi.fn(async () => {}), close: vi.fn(),
    }) satisfies IStreamTransport;
    vi.spyOn(f.tts, 'flush').mockResolvedValueOnce(undefined);
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'transport', transport }, turnHandling: { turnDetection: 'manual' },
      });
      try {
        const states = vi.fn();
        session.on('user_state_changed', states);
        const prompt = session.say('menu');
        f.stt.emit('speech_start');
        await vi.advanceTimersByTimeAsync(200);
        expect(transport.sendControl).toHaveBeenCalledWith(expect.objectContaining({ action: expect.objectContaining({ type: 'pause' }) }));
        session.clearUserTurn();
        expect(states).toHaveBeenLastCalledWith(expect.objectContaining({ newState: 'listening' }));
        transport.emit('audio', { samples: new Float32Array(160), sampleRate: 16000, timestamp: 0 });
        f.stt.emit('transcript', { text: 'old words', itemId: 'first-result', isFinal: true, confidence: 1, words: [] });
        f.stt.emit('speech_end');
        await vi.advanceTimersByTimeAsync(2200);
        expect(transport.sendControl).toHaveBeenCalledWith(expect.objectContaining({ action: { type: 'resume' } }));
        expect(transport.sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ action: { type: 'cancel' } }));
        f.tts.emit('flush_complete');
        await prompt;
        session.commitUserTurn();
        expect(f.agent.sendText).not.toHaveBeenCalled();
      } finally { await session.close(); }
    } finally { f.unregister(); vi.useRealTimers(); }
  });

  it('admits a start before a slow recognition session opens', async () => {
    vi.useFakeTimers();
    const f = fixture();
    let ready!: () => void;
    const blocked = new Promise<void>(resolve => { ready = resolve; });
    const startSession = vi.fn(async () => { await blocked; return f.stt; });
    const unregister = registerVoiceProvider({
      id: 'slow-stt', kind: 'stt', local: true, load: async () => ({}),
      create: () => ({ providerId: 'slow-stt', isStreaming: true, startSession }),
    });
    const authorizeStart = vi.fn(() => true);
    const socket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() });
    try {
      const opening = createVoiceSession({
        ...f.config, stt: ['slow-stt'], transport: { kind: 'telephony', socket, carrier: 'twilio', authorizeStart },
      });
      void opening.catch(() => {});
      await vi.waitFor(() => expect(startSession).toHaveBeenCalledOnce());
      socket.emit('message', JSON.stringify({
        event: 'start', streamSid: 'early-carrier', start: {
          callSid: 'test-call', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
        },
      }));
      await vi.advanceTimersByTimeAsync(11000);
      ready();
      const session = await opening;
      try {
        expect(authorizeStart).toHaveBeenCalledOnce();
        expect(session.transport.state).toBe('open');
      } finally { await session.close(); }
    } finally { ready(); unregister(); f.unregister(); vi.useRealTimers(); }
  });

  it('only finalizes text that playout can vouch for', async () => {
    vi.useFakeTimers();
    FakeAudioSource.created.length = 0;
    const f = fixture();
    const room = new FakeRoom();
    room.join('listener', PARTICIPANT_KIND_STANDARD);
    vi.spyOn(f.tts, 'flush').mockImplementationOnce(async () => {
      for (const [segmentId, text, start, end] of [['first', 'menu', 0, 4], ['second', ' later', 4, 10]] as const) {
        f.tts.emit('audio', {
          audio: Buffer.alloc(640), format: 'pcm', durationMs: 20, sampleRate: 16000, text,
          textBoundary: { segmentId, start, end, text, final: true },
        });
      }
      f.tts.emit('flush_complete');
    });
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'livekit', room, playout: 'participant' },
        importer: async () => ({ ...fakeRtc(), ...fakePublishingRtc() }),
      });
      try {
        const prompt = session.say('menu later');
        const audio = () => room.sentOn('agentos.voice').map(({ text }) => JSON.parse(text)).filter(message => message.type === 'audio');
        await vi.waitFor(() => expect(capturedSamples()).toBeGreaterThan(0));
        const { generation, sequence, sampleRate, samples } = audio()[0];
        const receipt = JSON.stringify({ type: 'playback', generation, sequence, sampleRate, playedSamples: samples });
        room.textHandlers.get('agentos.voice')!({
          readAll: async () => receipt,
          async *[Symbol.asyncIterator]() { yield receipt; },
        }, { identity: 'listener' });
        FakeAudioSource.created[0]!.playOut();
        await vi.waitFor(() => expect(audio()).toHaveLength(2));
        await vi.advanceTimersByTimeAsync(5500);
        await prompt;
        const finals = room.sentOn('lk.transcription').filter(message => message.attributes?.['lk.transcription_final'] === 'true');
        expect(finals.map(({ text }) => text)).toEqual(['menu']);
      } finally { await session.close(); }
    } finally { f.unregister(); vi.useRealTimers(); }
  });

  it('opens an injected WebRTC peer and runs an audio turn on the created channels', async () => {
    const f = fixture();
    const channels = new Map<string, RTCDataChannelLike>();
    const peer: RTCPeerConnectionLike = {
      connectionState: 'connected', addIceCandidate: async () => {}, close: vi.fn(),
      onicecandidate: null, onconnectionstatechange: null, ondatachannel: null,
      createDataChannel(label) {
        const channel = {
          label, readyState: 'open', binaryType: '', send: vi.fn(), close: vi.fn(),
          onopen: null, onclose: null, onerror: null, onmessage: null,
        };
        channels.set(label, channel);
        return channel;
      },
    };
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'webrtc', peerConnection: peer }, turnHandling: { turnDetection: 'manual' },
      });
      try {
        const audio = channels.get('audio')!;
        audio.onmessage?.({ data: new Float32Array(160).buffer });
        await vi.waitFor(() => expect(f.stt.pushAudio).toHaveBeenCalledOnce());
        transcript(f.stt, 'room menu');
        session.commitUserTurn();
        await vi.waitFor(() => expect(audio.send).toHaveBeenCalledOnce());
      } finally { await session.close(); }
      expect(peer.close).toHaveBeenCalledOnce();
    } finally { f.unregister(); }
  });
});
