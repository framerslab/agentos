import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createVoiceSession, registerVoiceProvider } from '../index.js';
import { agent } from '../../../api/agent.js';
import { VoicePipelineOrchestrator } from '../../voice-pipeline/VoicePipelineOrchestrator.js';
import { HardCutBargeinHandler } from '../../voice-pipeline/HardCutBargeinHandler.js';
import { ManualEndpointDetector } from '../ManualEndpointDetector.js';
import type { IStreamTransport, StreamingSTTSession, StreamingTTSSession } from '../../voice-pipeline/types.js';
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
      tts.emit('audio', { data: new Uint8Array(320), format: 'pcm', durationMs: 10, sampleRate: 16000 });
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
});
