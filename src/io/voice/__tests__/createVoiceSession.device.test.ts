/**
 * A voice session on the machine's microphone and speaker (`{ kind: 'device' }`), over a fake backend: a full turn,
 * manual turns opened with `startUserTurn()`, an interruption that stops the speaker, the error a program gets when the
 * default backend's packages are missing, and the wake word: when it gates the microphone, and when a turn or a cut
 * leaves the microphone open.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createVoiceSession, registerVoiceProvider } from '../index.js';
import type { StreamingSTTSession, StreamingTTSSession } from '../../voice-pipeline/types.js';
import { fakeBackend } from '../node/__tests__/fakeBackend.js';

/** Speech providers the test drives, registered for the session, and an agent that answers each turn. */
function providers() {
  const said: string[] = [];
  let tokens = 0;
  const stt = Object.assign(new EventEmitter(), { pushAudio: vi.fn(async () => {}), flush: vi.fn(async () => {}), close: vi.fn() }) as StreamingSTTSession;
  const tts = Object.assign(new EventEmitter(), {
    pushTokens: (text: string) => { said.push(text); tokens += 1; },
    flush: async () => {
      // Half a second of 16 kHz speech for each reply that had something to say.
      if (tokens > 0) tts.emit('audio', { audio: Buffer.alloc(16_000), format: 'pcm', durationMs: 500, sampleRate: 16_000, text: '' });
      tokens = 0;
      tts.emit('flush_complete');
    },
    cancel: vi.fn(),
    close: vi.fn(),
  }) as StreamingTTSSession;
  const off = [
    registerVoiceProvider({ id: 'device-stt', kind: 'stt', local: true, load: async () => ({}), create: () => ({ providerId: 'device-stt', isStreaming: true, startSession: async () => stt }) }),
    registerVoiceProvider({ id: 'device-tts', kind: 'tts', local: true, load: async () => ({}), create: () => ({ providerId: 'device-tts', startSession: async () => tts }) }),
  ];
  const agent = { sendText: vi.fn(async function* () { yield 'reply'; }) };
  return { stt, tts, said, agent, unregister: () => off.forEach((undo) => undo()) };
}

describe('createVoiceSession on the device', () => {
  it('hears the microphone, answers on the speaker, and returns to listening once the reply has played', async () => {
    const p = providers(); const f = fakeBackend();
    try {
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend }, turnHandling: { turnDetection: 'manual' } });
      try {
        expect(f.backend.startCapture).toHaveBeenCalledOnce();
        const release = f.holdDrain();
        session.startUserTurn();
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalled());
        p.stt.emit('transcript', { text: 'what time is it', isFinal: true, confidence: 1, words: [] });
        session.commitUserTurn();
        await vi.waitFor(() => expect(f.playedSamples()).toBeGreaterThan(0));
        expect(p.agent.sendText).toHaveBeenCalledOnce();
        // The speaker has not finished: the session holds the floor.
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(session.state).toBe('speaking');
        release();
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        expect(f.playedSamples()).toBe(8_000);
      } finally { await session.close(); }
      expect(f.backend.release).toHaveBeenCalled();
    } finally { p.unregister(); }
  });

  it('interrupts a reply that is speaking when the user opens a turn, and stops the speaker', async () => {
    const p = providers(); const f = fakeBackend();
    try {
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend }, turnHandling: { turnDetection: 'manual' } });
      try {
        f.holdDrain();
        const prompt = session.say('a long welcome');
        await vi.waitFor(() => expect(f.playedSamples()).toBeGreaterThan(0));
        expect(session.state).toBe('speaking');
        session.startUserTurn();
        await prompt;
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        expect(f.backend.stopPlayback).toHaveBeenCalled();
        // The opened turn takes what the user says next.
        f.speak(new Int16Array(320).fill(1_000));
        p.stt.emit('transcript', { text: 'skip it', isFinal: true, confidence: 1, words: [] });
        session.commitUserTurn();
        await vi.waitFor(() => expect(p.agent.sendText).toHaveBeenCalledOnce());
      } finally { await session.close(); }
    } finally { p.unregister(); }
  });

  it('abandons a reply still being prepared when the user opens a turn, and takes the new turn', async () => {
    const p = providers(); const f = fakeBackend();
    // The first request takes its time; the test lets it end before the session closes.
    let endFirst: (() => void) | undefined;
    p.agent.sendText.mockImplementationOnce(async function* () { await new Promise<void>((resolve) => { endFirst = resolve; }); });
    try {
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend }, turnHandling: { turnDetection: 'manual' } });
      try {
        session.startUserTurn();
        f.speak(new Int16Array(320).fill(1_000));
        p.stt.emit('transcript', { text: 'first question', isFinal: true, confidence: 1, words: [] });
        session.commitUserTurn();
        await vi.waitFor(() => expect(p.agent.sendText).toHaveBeenCalledOnce());
        expect(session.state).not.toBe('listening');
        session.startUserTurn();
        expect(session.state).toBe('listening');
        f.speak(new Int16Array(320).fill(1_000));
        p.stt.emit('transcript', { text: 'never mind, second question', isFinal: true, confidence: 1, words: [] });
        session.commitUserTurn();
        await vi.waitFor(() => expect(p.agent.sendText).toHaveBeenCalledTimes(2), { timeout: 5_000 });
        await vi.waitFor(() => expect(f.playedSamples()).toBeGreaterThan(0), { timeout: 5_000 });
      } finally { endFirst?.(); await session.close(); }
    } finally { p.unregister(); }
  });

  it('names the packages to install when the default backend is missing', async () => {
    const p = providers();
    try {
      await expect(createVoiceSession({
        agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device' },
        importer: async (specifier) => { if (specifier.startsWith('@picovoice/')) throw new Error('Cannot find package'); return {}; },
      })).rejects.toThrow('@picovoice/pvrecorder-node and @picovoice/pvspeaker-node');
    } finally { p.unregister(); }
  });

  it('hears nothing until the wake word, which opens a turn, and waits for it again after the reply', async () => {
    const p = providers(); const f = fakeBackend();
    let heard = 0;
    const wake = { id: 'fake-wake', detect: vi.fn(async () => (++heard === 3 ? { keyword: 'hey agent' } : null)) };
    try {
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend, wake } });
      try {
        for (let i = 0; i < 3; i += 1) f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledTimes(3));
        expect(p.stt.pushAudio).not.toHaveBeenCalled();
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalledOnce());
        const reply = session.say('yes?');
        await reply;
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        // After the reply the word is needed again: this frame goes to the detector, not to the recognizer.
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledTimes(4));
        expect(p.stt.pushAudio).toHaveBeenCalledOnce();
      } finally { await session.close(); }
    } finally { p.unregister(); }
  });

  it('does not wait for the word again when the user cuts the reply', async () => {
    const p = providers(); const f = fakeBackend();
    let heard = 0;
    const wake = { id: 'fake-wake', detect: vi.fn(async () => (++heard === 1 ? { keyword: 'hey agent' } : null)) };
    try {
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend, wake }, turnHandling: { turnDetection: 'manual' } });
      try {
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledOnce());
        const release = f.holdDrain();
        const prompt = session.say('a long answer');
        await vi.waitFor(() => expect(session.state).toBe('speaking'), { timeout: 5_000 });
        // The user cuts the reply and keeps talking: the microphone stays open.
        session.startUserTurn();
        release();
        await prompt;
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalled());
        expect(wake.detect).toHaveBeenCalledOnce();
      } finally { await session.close(); }
    } finally { p.unregister(); }
  });

  it('waits for the word again after a reply with nothing to say', async () => {
    const p = providers(); const f = fakeBackend();
    let heard = 0;
    const wake = { id: 'fake-wake', detect: vi.fn(async () => (++heard === 1 ? { keyword: 'hey agent' } : null)) };
    p.agent.sendText.mockImplementationOnce(async function* () { /* nothing to say */ });
    try {
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend, wake }, turnHandling: { turnDetection: 'manual' } });
      try {
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledOnce());
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalled());
        p.stt.emit('transcript', { text: 'thanks', isFinal: true, confidence: 1, words: [] });
        session.commitUserTurn();
        await vi.waitFor(() => expect(p.agent.sendText).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        const before = vi.mocked(p.stt.pushAudio).mock.calls.length;
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledTimes(2));
        expect(vi.mocked(p.stt.pushAudio).mock.calls.length).toBe(before);
      } finally { await session.close(); }
    } finally { p.unregister(); }
  });

  it('hears a turn opened by hand without the wake word, and waits for the word again once its reply has ended', async () => {
    const p = providers(); const f = fakeBackend();
    const wake = { id: 'fake-wake', detect: vi.fn(async () => null) };
    try {
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend, wake }, turnHandling: { turnDetection: 'manual' } });
      try {
        // At the session's start the word is armed; a turn opened by hand is heard without it.
        session.startUserTurn();
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalledOnce());
        expect(wake.detect).not.toHaveBeenCalled();
        p.stt.emit('transcript', { text: 'what time is it', isFinal: true, confidence: 1, words: [] });
        session.commitUserTurn();
        await vi.waitFor(() => expect(f.playedSamples()).toBe(8_000), { timeout: 5_000 });
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        // The reply ended on its own: the word is needed again.
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledOnce());
        expect(p.stt.pushAudio).toHaveBeenCalledOnce();
        // A turn opened while the transport waits for the word is heard too.
        session.startUserTurn();
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalledTimes(2));
        expect(wake.detect).toHaveBeenCalledOnce();
      } finally { await session.close(); }
    } finally { p.unregister(); }
  });

  it('waits for the word again after the reply to a turn that cut a muted reply being prepared', async () => {
    const p = providers(); const f = fakeBackend();
    let heard = 0;
    const wake = { id: 'fake-wake', detect: vi.fn(async () => (++heard === 1 ? { keyword: 'hey agent' } : null)) };
    let endFirst: (() => void) | undefined;
    p.agent.sendText.mockImplementationOnce(async function* () { await new Promise<void>((resolve) => { endFirst = resolve; }); });
    try {
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend, wake }, turnHandling: { turnDetection: 'manual' } });
      try {
        const agentStates: string[] = [];
        session.on('agent_state_changed', ({ newState }) => agentStates.push(newState));
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledOnce());
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalledOnce());
        p.stt.emit('transcript', { text: 'first question', isFinal: true, confidence: 1, words: [] });
        session.commitUserTurn();
        await vi.waitFor(() => expect(p.agent.sendText).toHaveBeenCalledOnce());
        // The reply is being prepared: the agent thinks, with no word of it yet.
        expect(agentStates.at(-1)).toBe('thinking');
        // With the microphone's audio off, the reply being prepared ends `idle` as the turn cuts it.
        session.setAudioEnabled(false);
        session.startUserTurn();
        expect(agentStates.slice(-2)).toEqual(['idle', 'listening']);
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalledTimes(2));
        p.stt.emit('transcript', { text: 'second question', isFinal: true, confidence: 1, words: [] });
        session.commitUserTurn();
        await vi.waitFor(() => expect(p.agent.sendText).toHaveBeenCalledTimes(2), { timeout: 5_000 });
        await vi.waitFor(() => expect(f.playedSamples()).toBe(8_000), { timeout: 5_000 });
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        // That reply ended on its own: the word is needed again.
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledTimes(2));
        expect(p.stt.pushAudio).toHaveBeenCalledTimes(2);
      } finally { endFirst?.(); await session.close(); }
    } finally { p.unregister(); }
  });

  it("keeps the microphone open when the user's words cancel a reply their speech paused", async () => {
    const p = providers(); const f = fakeBackend();
    let heard = 0;
    const wake = { id: 'fake-wake', detect: vi.fn(async () => (++heard === 1 ? { keyword: 'hey agent' } : null)) };
    try {
      // Manual turns and the default soft fade: speech over the reply pauses it, and a final with words cancels it.
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend, wake }, turnHandling: { turnDetection: 'manual' } });
      try {
        const actions: string[] = [];
        session.on('barge_in', ({ action }) => actions.push(action));
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledOnce());
        const release = f.holdDrain();
        const prompt = session.say('a long answer');
        await vi.waitFor(() => expect(session.state).toBe('speaking'), { timeout: 5_000 });
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalledOnce());
        p.stt.emit('speech_start');
        await new Promise((resolve) => setTimeout(resolve, 300));
        await vi.waitFor(() => expect(actions).toEqual(['pause']));
        p.stt.emit('transcript', { text: 'wait, one more thing', isFinal: true, confidence: 1, words: [] });
        p.stt.emit('speech_end');
        await vi.waitFor(() => expect(actions).toEqual(['pause', 'cancel']), { timeout: 5_000 });
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        release();
        await prompt;
        // The rest of the user's turn reaches the recognizer, not the detector.
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalledTimes(2));
        expect(wake.detect).toHaveBeenCalledOnce();
      } finally { await session.close(); }
    } finally { p.unregister(); }
  });

  it('keeps the microphone open when a hard cut measures the user\'s speech at 0 ms', async () => {
    const p = providers(); const f = fakeBackend();
    let heard = 0;
    const wake = { id: 'fake-wake', detect: vi.fn(async () => (++heard === 1 ? { keyword: 'hey agent' } : null)) };
    try {
      const session = await createVoiceSession({
        agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend, wake },
        turnHandling: { turnDetection: 'manual', interruption: { mode: 'hard-cut', minSpeechMs: 0 } },
      });
      try {
        const cuts: string[] = [];
        session.on('barge_in', ({ action, speechDurationMs, cause }) => { if (action === 'cancel') cuts.push(`${speechDurationMs} ${cause}`); });
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledOnce());
        const release = f.holdDrain();
        const prompt = session.say('a long answer');
        await vi.waitFor(() => expect(session.state).toBe('speaking'), { timeout: 5_000 });
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalledOnce());
        // The speech starts and ends in the same millisecond, before the handler's answer cuts the reply.
        const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
        try {
          p.stt.emit('speech_start');
          p.stt.emit('speech_end');
          await vi.waitFor(() => expect(cuts).toEqual(['0 speech']), { timeout: 5_000 });
        } finally { now.mockRestore(); }
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        release();
        await prompt;
        // The rest of the user's turn reaches the recognizer, not the detector.
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalledTimes(2));
        expect(wake.detect).toHaveBeenCalledOnce();
      } finally { await session.close(); }
    } finally { p.unregister(); }
  });

  it('waits for the word again after a synthesis failure cuts a reply whose short interruption was ignored', async () => {
    const p = providers(); const f = fakeBackend();
    let heard = 0;
    const wake = { id: 'fake-wake', detect: vi.fn(async () => (++heard === 1 ? { keyword: 'hey agent' } : null)) };
    try {
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend, wake }, turnHandling: { turnDetection: 'manual' } });
      try {
        const actions: string[] = [];
        session.on('barge_in', ({ action, cause }) => actions.push(`${action} ${cause}`));
        session.on('session_error', () => {});
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledOnce());
        const release = f.holdDrain();
        const prompt = session.say('a long answer').catch(() => {});
        await vi.waitFor(() => expect(session.state).toBe('speaking'), { timeout: 5_000 });
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalledOnce());
        // Speech shorter than the soft fade's floor: the handler ignores it, and the interruption ends with no resume.
        const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
        try {
          p.stt.emit('speech_start');
          p.stt.emit('speech_end');
          await new Promise((resolve) => setTimeout(resolve, 50));
        } finally { now.mockRestore(); }
        expect(actions).toEqual([]);
        expect(session.state).toBe('speaking');
        // Then the synthesis provider fails partway: that cancel is not the user's cut.
        p.tts.emit('warning', Object.assign(new Error('synthesis stopped'), { name: 'PartialSynthesisError' }));
        await vi.waitFor(() => expect(actions).toEqual(['cancel other']), { timeout: 5_000 });
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        release();
        await prompt;
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledTimes(2));
        expect(p.stt.pushAudio).toHaveBeenCalledOnce();
      } finally { await session.close(); }
    } finally { p.unregister(); }
  });

  it('waits for the word again after a synthesis failure cuts a reply nobody spoke over', async () => {
    const p = providers(); const f = fakeBackend();
    let heard = 0;
    const wake = { id: 'fake-wake', detect: vi.fn(async () => (++heard === 1 ? { keyword: 'hey agent' } : null)) };
    try {
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend, wake }, turnHandling: { turnDetection: 'manual' } });
      try {
        const actions: string[] = [];
        session.on('barge_in', ({ action }) => actions.push(action));
        session.on('session_error', () => {});
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledOnce());
        const release = f.holdDrain();
        const prompt = session.say('a long answer').catch(() => {});
        await vi.waitFor(() => expect(session.state).toBe('speaking'), { timeout: 5_000 });
        // The synthesis provider fails partway: the reply is cancelled with no speech over it.
        p.tts.emit('warning', Object.assign(new Error('synthesis stopped'), { name: 'PartialSynthesisError' }));
        await vi.waitFor(() => expect(actions).toEqual(['cancel']), { timeout: 5_000 });
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        release();
        await prompt;
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledTimes(2));
        expect(p.stt.pushAudio).not.toHaveBeenCalled();
      } finally { await session.close(); }
    } finally { p.unregister(); }
  });

  it('waits for the word again after a synthesis failure cuts a reply that a false interruption paused and resumed', async () => {
    const p = providers(); const f = fakeBackend();
    let heard = 0;
    const wake = { id: 'fake-wake', detect: vi.fn(async () => (++heard === 1 ? { keyword: 'hey agent' } : null)) };
    try {
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend, wake }, turnHandling: { turnDetection: 'manual' } });
      try {
        const actions: string[] = [];
        session.on('barge_in', ({ action }) => actions.push(action));
        session.on('session_error', () => {});
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledOnce());
        const release = f.holdDrain();
        const prompt = session.say('a long answer').catch(() => {});
        await vi.waitFor(() => expect(session.state).toBe('speaking'), { timeout: 5_000 });
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(p.stt.pushAudio).toHaveBeenCalledOnce());
        // A false interruption: speech pauses the reply, and an empty final resumes it.
        p.stt.emit('speech_start');
        await new Promise((resolve) => setTimeout(resolve, 300));
        await vi.waitFor(() => expect(actions).toEqual(['pause']));
        p.stt.emit('transcript', { text: '', isFinal: true, confidence: 1, words: [] });
        p.stt.emit('speech_end');
        await vi.waitFor(() => expect(actions).toEqual(['pause', 'resume']), { timeout: 5_000 });
        expect(session.state).toBe('speaking');
        // Then the synthesis provider fails partway: that cancel is not the user's cut.
        p.tts.emit('warning', Object.assign(new Error('synthesis stopped'), { name: 'PartialSynthesisError' }));
        await vi.waitFor(() => expect(actions).toEqual(['pause', 'resume', 'cancel']), { timeout: 5_000 });
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        release();
        await prompt;
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledTimes(2));
        expect(p.stt.pushAudio).toHaveBeenCalledOnce();
      } finally { await session.close(); }
    } finally { p.unregister(); }
  });

  it("waits for the word again after the host's own interrupt() cuts a reply", async () => {
    const p = providers(); const f = fakeBackend();
    let heard = 0;
    const wake = { id: 'fake-wake', detect: vi.fn(async () => (++heard === 1 ? { keyword: 'hey agent' } : null)) };
    try {
      const session = await createVoiceSession({ agent: p.agent, stt: ['device-stt'], tts: ['device-tts'], transport: { kind: 'device', backend: f.backend, wake }, turnHandling: { turnDetection: 'manual' } });
      try {
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledOnce());
        const release = f.holdDrain();
        const prompt = session.say('a long answer');
        await vi.waitFor(() => expect(session.state).toBe('speaking'), { timeout: 5_000 });
        await session.interrupt();
        release();
        await prompt;
        await vi.waitFor(() => expect(session.state).toBe('listening'), { timeout: 5_000 });
        f.speak(new Int16Array(320).fill(1_000));
        await vi.waitFor(() => expect(wake.detect).toHaveBeenCalledTimes(2));
        expect(p.stt.pushAudio).not.toHaveBeenCalled();
      } finally { await session.close(); }
    } finally { p.unregister(); }
  });
});
