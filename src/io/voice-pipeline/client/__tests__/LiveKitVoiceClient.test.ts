/**
 * The LiveKit page helper against the library's own `LiveKitStreamTransport`: the agent's room is the LiveKit fakes'
 * `FakeRoom`, the page's a structural `livekit-client` room, and each side's text streams on a topic reach the other's
 * handler, as a LiveKit server would carry them. The transport's publisher runs in participant playout or native
 * playout as each test sets it.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveKitStreamTransport } from '../../livekit.js';
import { FakeAudioSource, FakePublication, FakeRoom, FakeTrack, fakePublishingRtc, fakeRtc, textReader } from '../../../hearing/__tests__/livekit-fakes.js';
import { isClientTranscriptMessage } from '../../clientTranscript.js';
import type { EncodedAudioChunk, TranscriptEvent, VoiceGeneration } from '../../types.js';
import {
  createLiveKitVoiceClient,
  type LiveKitClientParticipantLike,
  type LiveKitClientRoomLike,
  type LiveKitClientTextStreamReaderLike,
  type LiveKitClientTrackLike,
} from '../LiveKitVoiceClient.js';

type Handler = (reader: LiveKitClientTextStreamReaderLike, participant: { identity: string }) => void;
type TrackListener = (track: LiveKitClientTrackLike, publication: unknown, participant: LiveKitClientParticipantLike) => void;

/** The page's room, as `livekit-client` gives one: what it sent, its handlers and its participants. */
class PageRoom implements LiveKitClientRoomLike {
  readonly sent: { text: string; topic: string; destinationIdentities?: string[] }[] = [];
  readonly handlers = new Map<string, Handler>();
  readonly remoteParticipants = new Map<string, LiveKitClientParticipantLike>();
  private readonly events = new EventEmitter();
  /** Carries what the page sends to the agent's room. */
  deliver?: (text: string, topic: string) => void;
  readonly localParticipant = {
    sendText: async (text: string, options: { topic: string; destinationIdentities?: string[] }) => {
      this.sent.push({ text, ...options });
      this.deliver?.(text, options.topic);
      return {};
    },
  };

  registerTextStreamHandler(topic: string, handler: Handler): void {
    if (this.handlers.has(topic)) throw new Error(`A text stream handler for topic "${topic}" has already been set.`);
    this.handlers.set(topic, handler);
  }

  unregisterTextStreamHandler(topic: string): void { this.handlers.delete(topic); }

  on(event: 'trackSubscribed', listener: TrackListener): this { this.events.on(event, listener); return this; }

  off(event: 'trackSubscribed', listener: TrackListener): this { this.events.off(event, listener); return this; }

  /** A track subscribed, as `livekit-client` reports one. */
  subscribe(track: LiveKitClientTrackLike, participant: LiveKitClientParticipantLike): void { this.events.emit('trackSubscribed', track, {}, participant); }

  /** A text stream from a remote participant on a topic. */
  receive(topic: string, text: string, from: string): void { this.handlers.get(topic)?.({ readAll: async () => text }, { identity: from }); }

  /** The messages the page sent, parsed. */
  messages(): { type: string; [key: string]: unknown }[] { return this.sent.map(({ text }) => JSON.parse(text)); }
}

/** A remote track whose attachments the test reads. */
function track(kind: string) {
  return { kind, attach: vi.fn((element?: unknown) => element as never), detach: vi.fn() };
}

/** The fences the call starts with. */
const generation: VoiceGeneration = { workerGeneration: 1, inferenceGeneration: 1, transportEpoch: 1 };

/** A chunk of 16 kHz PCM16 of `ms` milliseconds, as a call profile's playback queue sends it. */
function chunk(sequence: number, ms = 20): EncodedAudioChunk {
  return { scopeId: 'scope-a', callId: 'call-a', generation: { ...generation }, sequence, audio: Buffer.alloc(ms * 32), format: 'pcm', container: 'raw', sampleRate: 16_000, durationMs: ms, text: '' };
}

/** The agent's speaking transport in a room bridged to the page's. */
function bridged(playout: 'participant' | 'native') {
  const agentRoom = new FakeRoom();
  agentRoom.addParticipant('user-1', new FakePublication(new FakeTrack('TR_1')));
  const page = new PageRoom();
  page.remoteParticipants.set('agent', { identity: 'agent', isAgent: true });
  agentRoom.localParticipant.sendText.mockImplementation(async (text: string, options?: unknown) => {
    page.receive((options as { topic: string }).topic, text, 'agent');
    return {};
  });
  page.deliver = (text, topic) => { agentRoom.textHandlers.get(topic)?.(textReader(text), { identity: 'user-1' }); };
  const transport = new LiveKitStreamTransport({
    room: agentRoom,
    participantIdentity: 'user-1',
    sampleRate: 16_000,
    rtc: fakeRtc(),
    publisher: {
      ...(playout === 'participant' ? { playout } : {}),
      scopeId: 'scope-a', callId: 'call-a', generation: () => generation, sampleRate: 48_000 as const, maxBytes: 256_000, maxDurationMs: 2_000, receiptTimeoutMs: 2_000,
      rtc: fakePublishingRtc(),
    },
  });
  return { agentRoom, page, transport };
}

/** The agent's newest audio source. */
function source(): FakeAudioSource {
  return FakeAudioSource.created[FakeAudioSource.created.length - 1]!;
}

const transports: LiveKitStreamTransport[] = [];
afterEach(async () => {
  for (const transport of transports.splice(0)) { transport.close(); await transport.whenClosed(); }
});

describe('createLiveKitVoiceClient', () => {
  it('answers participant playout with one receipt per chunk once its time has played, and the agent counts it played', async () => {
    const { page, transport } = bridged('participant'); transports.push(transport);
    const voice = createLiveKitVoiceClient(page, { element: false });
    await transport.readyForPlayback();
    expect(transport.playout).toBe('participant');
    const announced = Date.now();
    await transport.sendAudio(chunk(1, 100));
    const playback = transport.waitForPlayback(generation, 1, new AbortController().signal);
    source().playOut();
    expect(await playback).toMatchObject({ sequence: 1, playedSamples: 1600, sampleRate: 16_000 });
    // The receipt left once the chunk's 100 ms had passed on the page's playout clock.
    expect(Date.now() - announced).toBeGreaterThanOrEqual(90);
    expect(page.sent.map(({ topic, destinationIdentities }) => ({ topic, destinationIdentities }))).toEqual([{ topic: 'agentos.voice', destinationIdentities: ['agent'] }]);
    expect(page.messages()).toEqual([{ type: 'playback', generation, sequence: 1, playedSamples: 1600, sampleRate: 16_000 }]);
    expect(voice.agentIdentity).toBe('agent');
    voice.close();
  });

  it('sends no receipt in native playout, where the agent announces nothing', async () => {
    const { page, transport } = bridged('native'); transports.push(transport);
    const voice = createLiveKitVoiceClient(page, { element: false });
    await transport.readyForPlayback();
    expect(transport.playout).toBe('native');
    await transport.sendAudio(chunk(1));
    const playback = transport.waitForPlayback(generation, 1, new AbortController().signal);
    source().playOut();
    expect(await playback).toMatchObject({ sequence: 1, playedSamples: 320 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(page.sent).toEqual([]);
    voice.close();
  });

  it('answers a clear at once and drops the receipt it owed for the cleared generation', async () => {
    const { page, transport } = bridged('participant'); transports.push(transport);
    const voice = createLiveKitVoiceClient(page, { element: false });
    await transport.readyForPlayback();
    await transport.sendAudio(chunk(1, 1_000));
    // The clear completes only once the page has answered it.
    await transport.clearPlayback(generation);
    expect(page.messages()).toEqual([{ type: 'cleared', generation, clearId: expect.any(Number) }]);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(page.messages().filter((message) => message.type === 'playback')).toEqual([]);
    voice.close();
  });

  it("sends the page's transcripts to the agent as client lines", async () => {
    const { page, transport } = bridged('participant'); transports.push(transport);
    const lines: unknown[] = []; transport.on('message', (message: unknown) => lines.push(message));
    const stt = new EventEmitter();
    const voice = createLiveKitVoiceClient(page, { element: false, transcripts: stt as never });
    await transport.readyForPlayback();
    const event: TranscriptEvent = { text: 'book a table', confidence: 0.9, words: [], isFinal: true, itemId: 'line-1' };
    stt.emit('transcript', event);
    // A line with no item id has nothing to key it by, and is not sent.
    stt.emit('transcript', { ...event, itemId: undefined });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(isClientTranscriptMessage(lines[0])).toBe(true);
    expect(lines[0]).toMatchObject({ type: 'transcript', text: 'book a table', itemId: 'line-1', isFinal: true });
    voice.close();
    stt.emit('transcript', { ...event, itemId: 'line-2' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lines).toHaveLength(1);
  });

  it("attaches the agent's audio tracks, and only the agent's, and lets them go on close", () => {
    const page = new PageRoom();
    const existing = track('audio');
    page.remoteParticipants.set('agent', { identity: 'agent', isAgent: true, trackPublications: new Map([['PUB_0', { track: existing }]]) });
    page.remoteParticipants.set('user-2', { identity: 'user-2' });
    const element = { id: 'agent-audio' } as unknown as HTMLMediaElement;
    const voice = createLiveKitVoiceClient(page, { element });
    expect(existing.attach).toHaveBeenCalledWith(element);
    const later = track('audio'); const video = track('video'); const someoneElse = track('audio');
    page.subscribe(later, page.remoteParticipants.get('agent')!);
    page.subscribe(video, page.remoteParticipants.get('agent')!);
    page.subscribe(someoneElse, page.remoteParticipants.get('user-2')!);
    expect(later.attach).toHaveBeenCalledWith(element);
    expect(video.attach).not.toHaveBeenCalled();
    expect(someoneElse.attach).not.toHaveBeenCalled();
    expect(() => createLiveKitVoiceClient(page, { element })).toThrow(/already been set/);
    voice.close();
    expect(existing.detach).toHaveBeenCalledWith(element);
    expect(later.detach).toHaveBeenCalledWith(element);
    expect(page.handlers.size).toBe(0);
    page.subscribe(track('audio'), page.remoteParticipants.get('agent')!);
  });
});

describe('createLiveKitVoiceClient trust and fences', () => {
  /** An audio announcement of a 20 ms chunk of `generation`. */
  const announcement = JSON.stringify({ type: 'audio', scopeId: 'scope-a', callId: 'call-a', generation, sequence: 1, samples: 320, sampleRate: 16_000, encoding: 'pcm16le', channels: 1 });

  it("reads only the agent's streams, and reads and sends nothing while no agent is known", async () => {
    const page = new PageRoom();
    page.remoteParticipants.set('agent', { identity: 'agent', isAgent: true });
    page.remoteParticipants.set('guest', { identity: 'guest' });
    const messages: unknown[] = [];
    const voice = createLiveKitVoiceClient(page, { element: false, onMessage: (message) => messages.push(message) });
    // A guest's stream on the topic cannot pass for the agent's.
    page.receive('agentos.voice', announcement, 'guest');
    page.receive('agentos.voice', JSON.stringify({ type: 'agent_thinking' }), 'guest');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(page.sent).toEqual([]);
    expect(messages).toEqual([]);
    page.receive('agentos.voice', JSON.stringify({ type: 'agent_thinking' }), 'agent');
    await vi.waitFor(() => expect(messages).toEqual([{ type: 'agent_thinking' }]));
    voice.close();

    // No participant is marked an agent and none is named: nothing is read, and no transcript leaves.
    const unmarked = new PageRoom();
    unmarked.remoteParticipants.set('someone', { identity: 'someone' });
    const stt = new EventEmitter();
    const quiet = createLiveKitVoiceClient(unmarked, { element: false, transcripts: stt as never, onMessage: (message) => messages.push(message) });
    unmarked.receive('agentos.voice', announcement, 'someone');
    stt.emit('transcript', { text: 'my card number', confidence: 1, words: [], isFinal: true, itemId: 'line-1' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(unmarked.sent).toEqual([]);
    expect(quiet.agentIdentity).toBeUndefined();
    quiet.close();
  });

  it('never answers an announcement of a cleared generation that is read after its clear', async () => {
    const page = new PageRoom();
    page.remoteParticipants.set('agent', { identity: 'agent', isAgent: true });
    const voice = createLiveKitVoiceClient(page, { element: false });
    let finishRead!: (text: string) => void;
    const slowRead = new Promise<string>((resolve) => { finishRead = resolve; });
    // The announcement's stream is still being read when the clear of its generation arrives.
    page.handlers.get('agentos.voice')!({ readAll: () => slowRead }, { identity: 'agent' });
    page.receive('agentos.voice', JSON.stringify({ type: 'clear', generation, clearId: 1 }), 'agent');
    await vi.waitFor(() => expect(page.messages()).toEqual([{ type: 'cleared', generation, clearId: 1 }]));
    finishRead(announcement);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(page.messages().filter((message) => message.type === 'playback')).toEqual([]);
    // The next generation is answered as before.
    page.receive('agentos.voice', announcement.replace('"inferenceGeneration":1', '"inferenceGeneration":2'), 'agent');
    await vi.waitFor(() => expect(page.messages().filter((message) => message.type === 'playback')).toHaveLength(1));
    voice.close();
  });

  it('sends one message at a time and only the newest interim line of a burst', async () => {
    const page = new PageRoom();
    page.remoteParticipants.set('agent', { identity: 'agent', isAgent: true });
    const send = page.localParticipant.sendText;
    let inFlight = 0; let most = 0;
    page.localParticipant.sendText = async (text, options) => {
      inFlight += 1; most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return send(text, options);
    };
    const stt = new EventEmitter();
    const voice = createLiveKitVoiceClient(page, { element: false, transcripts: stt as never });
    const line = (text: string, isFinal: boolean): TranscriptEvent => ({ text, confidence: 1, words: [], isFinal, itemId: 'line-1' });
    for (const text of ['b', 'bo', 'boo', 'book', 'book a']) stt.emit('transcript', line(text, false));
    stt.emit('transcript', line('book a table', true));
    await vi.waitFor(() => expect(page.sent).toHaveLength(3));
    expect(page.messages().map((message) => [message.text, message.isFinal])).toEqual([['b', false], ['book a', false], ['book a table', true]]);
    expect(most).toBe(1);
    voice.close();
  });

  it("reports a transcript too long for the agent's transport instead of sending it", async () => {
    const page = new PageRoom();
    page.remoteParticipants.set('agent', { identity: 'agent', isAgent: true });
    const errors: string[] = [];
    const stt = new EventEmitter();
    const voice = createLiveKitVoiceClient(page, { element: false, transcripts: stt as never, onError: (error) => errors.push(error.message) });
    stt.emit('transcript', { text: '\u4f60'.repeat(1500), confidence: 1, words: [], isFinal: true, itemId: 'line-1' });
    stt.emit('transcript', { text: 'short', confidence: 1, words: [], isFinal: true, itemId: 'line-2' });
    await vi.waitFor(() => expect(page.sent).toHaveLength(1));
    expect(page.messages()[0]).toMatchObject({ text: 'short', itemId: 'line-2' });
    expect(errors).toEqual([expect.stringContaining('too long')]);
    voice.close();
  });

  it('keeps the fence of an early cleared generation through many later clears', async () => {
    const page = new PageRoom();
    page.remoteParticipants.set('agent', { identity: 'agent', isAgent: true });
    const voice = createLiveKitVoiceClient(page, { element: false });
    let finishRead!: (text: string) => void;
    page.handlers.get('agentos.voice')!({ readAll: () => new Promise<string>((resolve) => { finishRead = resolve; }) }, { identity: 'agent' });
    for (let inference = 1; inference <= 17; inference += 1) {
      page.receive('agentos.voice', JSON.stringify({ type: 'clear', generation: { ...generation, inferenceGeneration: inference }, clearId: inference }), 'agent');
    }
    await vi.waitFor(() => expect(page.messages().filter((message) => message.type === 'cleared')).toHaveLength(17));
    finishRead(announcement);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(page.messages().filter((message) => message.type === 'playback')).toEqual([]);
    voice.close();
  });
});
