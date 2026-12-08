/**
 * Phone capabilities on a voice session: a session that carries a call of the host's `CallManager` attaches itself to
 * the call as its media path, loads the capability packs it names on its first `capability()` call (never while it
 * opens), and creates each capability for the call through the manager, once. A capability listed by name loads from
 * its curated package; a pack that is not installed is named in the `capability_unavailable` error; a session that
 * carries no call has none. LiveKit SIP first, then a carrier media stream.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createVoiceSession, registerVoiceProvider } from '../index.js';
import { ExtensionManager } from '../../../extensions/ExtensionManager.js';
import { EXTENSION_KIND_CALL_CAPABILITY } from '../../../extensions/types.js';
import { CallCapabilityUnavailableError, type CallAudioFrame, type CallCapabilityContext, type CallCapabilityPayload } from '../../channels/telephony/capabilities.js';
import { TelephonyStreamTransport } from '../../channels/telephony/TelephonyStreamTransport.js';
import { TwilioMediaStreamParser } from '../../channels/telephony/parsers/TwilioMediaStreamParser.js';
import { createFakeCall } from '../../channels/telephony/testing/index.js';
import type { TransportDtmfEvent } from '../../voice-pipeline/dtmf.js';
import type { IStreamTransport, StreamingSTTSession, StreamingTTSSession } from '../../voice-pipeline/types.js';

/** Local speech providers whose synthesis records the lines it is given. */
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
  const unregisterSTT = registerVoiceProvider({
    id: 'capability-stt', kind: 'stt', local: true, load: async () => ({}),
    create: () => ({ providerId: 'capability-stt', isStreaming: true, startSession: async () => stt }),
  });
  const unregisterTTS = registerVoiceProvider({
    id: 'capability-tts', kind: 'tts', local: true, load: async () => ({}),
    create: () => ({ providerId: 'capability-tts', startSession: async () => tts }),
  });
  const agent = { sendText: vi.fn(async function* () { yield 'reply'; }) };
  const config = { agent, stt: ['capability-stt'], tts: ['capability-tts'], turnHandling: { turnDetection: 'manual' as const } };
  return { sends, config, unregister: () => { unregisterSTT(); unregisterTTS(); } };
}

/** A pack offering `call-hold`, whose factory counts its calls and keeps the context it was given. */
function holdPack() {
  const contexts: CallCapabilityContext[] = [];
  const create = vi.fn(async (context: CallCapabilityContext) => {
    contexts.push(context);
    return { hold: async () => undefined };
  });
  const payload: CallCapabilityPayload = { capability: 'call-hold', package: '@example/agentos-call-hold', create };
  return { payload, create, contexts };
}

/**
 * An extension manager whose package loads are recorded: a package given a payload loads as a pack offering it, one
 * marked `missing` fails as a package that is not installed does, and any other takes the real import.
 */
function extensionsServing(packages: Record<string, CallCapabilityPayload | 'missing'>) {
  const extensions = new ExtensionManager();
  const loads: string[] = [];
  const load = extensions.loadPackFromPackage.bind(extensions);
  vi.spyOn(extensions, 'loadPackFromPackage').mockImplementation(async (name: string) => {
    loads.push(name);
    const served = packages[name];
    if (served === undefined) return load(name);
    if (served === 'missing') {
      return { loaded: false as const, skipped: false as const, reason: 'failed' as const, error: new Error(`Cannot find package '${name}'`), sourceName: name };
    }
    await extensions.loadPackFromFactory({ name, descriptors: [{ id: served.capability, kind: EXTENSION_KIND_CALL_CAPABILITY, payload: served }] });
    return { loaded: true as const, key: name, pack: { name } };
  });
  return { extensions, loads };
}

/** A transport that carries nothing: a session on it is not a phone call. */
function loopbackTransport(): IStreamTransport {
  return Object.assign(new EventEmitter(), {
    id: 'loopback', state: 'open' as const, sendAudio: vi.fn(async () => {}), sendControl: vi.fn(async () => {}), close: vi.fn(),
  });
}

describe('createVoiceSession capabilities', () => {
  it('attaches a LiveKit SIP session to its call and creates a named pack\'s capability once, on the first capability() call', async () => {
    const f = fixture();
    const call = await createFakeCall({ carrier: 'livekit-sip' });
    const pack = holdPack();
    const { extensions, loads } = extensionsServing({ '@example/agentos-call-hold': pack.payload });
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'livekit', room: call.room.room }, importer: async () => call.room.rtc,
        call: { manager: call.manager, callId: call.callId }, capabilities: ['@example/agentos-call-hold'], extensionManager: extensions,
      });
      try {
        // Opening the session loads no pack.
        expect(loads).toEqual([]);
        const api = await session.capability('call-hold');
        expect(await session.capability('call-hold')).toBe(api);
        expect(loads).toEqual(['@example/agentos-call-hold']);
        expect(pack.create).toHaveBeenCalledOnce();

        // The capability's media path is the session, with the SIP participant it linked.
        const context = pack.contexts[0]!;
        expect(context).toMatchObject({ callId: call.callId, provider: 'mock' });
        expect(context.transport).toMatchObject({ kind: 'livekit', participantIdentity: 'sip_caller' });
        // The path's handle is the transport, as the path's contract has it.
        expect(context.transport.handle).toBe(session.transport);

        // It speaks through the session, and the line joins the call's transcript as the agent's speech.
        await context.say('Please hold.');
        expect(f.sends).toContain('Please hold.');
        expect(call.manager.getCall(call.callId)?.transcript.filter(({ speaker }) => speaker === 'bot').map(({ text }) => text)).toContain('Please hold.');

        // It hears the caller's keys from the room.
        const keys: TransportDtmfEvent[] = [];
        const stop = context.onDtmf((event) => keys.push(event));
        await call.pressKeys('7');
        stop();
        await call.pressKeys('8');
        expect(keys.map(({ digit, source }) => [digit, source])).toEqual([['7', 'room']]);

        // A closed session is no longer the call's media path, and gives no capability.
        await session.close();
        expect(context.transport.kind).toBe('webhook');
        await expect(session.capability('call-hold')).rejects.toThrow(/closed/);
      } finally { await session.close(); }
    } finally {
      call.manager.dispose();
      await extensions.shutdown();
      f.unregister();
    }
  });

  it('loads a capability listed by name from its curated package, names a pack that is not installed, and tries each package once', async () => {
    const f = fixture();
    const call = await createFakeCall({ carrier: 'twilio' });
    const transport = new TelephonyStreamTransport(call.socket, new TwilioMediaStreamParser({ protocol: 'carrier' }), {
      protocol: 'carrier', authorizeStart: () => true,
    });
    const { extensions, loads } = extensionsServing({ '@framers/agentos-ext-call-hold': 'missing' });
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'transport', transport },
        call: { manager: call.manager, callId: call.callId, media: 'carrier-stream' },
        // The second takes the real import, which fails: no such package is installed.
        capabilities: ['call-hold', '@example/missing-call-recording'], extensionManager: extensions,
      });
      try {
        call.socket.start();
        const refused = await session.capability('call-hold').catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(CallCapabilityUnavailableError);
        expect(refused).toMatchObject({ code: 'capability_unavailable', reason: 'not-installed', capability: 'call-hold', package: '@framers/agentos-ext-call-hold' });
        expect(loads).toEqual(['@framers/agentos-ext-call-hold', '@example/missing-call-recording']);
        await expect(session.capability('call-recording')).rejects.toMatchObject({ reason: 'not-installed', package: '@example/missing-call-recording' });

        // A capability no listed package is named for is refused without a package.
        const unnamed = await session.capability('voicemail').catch((error: unknown) => error);
        expect(unnamed).toMatchObject({ code: 'capability_unavailable', reason: 'not-installed', capability: 'voicemail' });
        expect((unnamed as CallCapabilityUnavailableError).package).toBeUndefined();
        expect(loads).toHaveLength(2);

        // A pack the host loads into the extension manager later is found, with the carrier stream as the media path.
        const pack = holdPack();
        await extensions.loadPackFromFactory({ name: 'hold', descriptors: [{ id: 'call-hold', kind: EXTENSION_KIND_CALL_CAPABILITY, payload: pack.payload }] });
        await session.capability('call-hold');
        const context = pack.contexts[0]!;
        expect(context.transport.kind).toBe('carrier-stream');
        expect(context.transport.handle).toBe(transport);
        const keys: TransportDtmfEvent[] = [];
        const stop = context.onDtmf((event) => keys.push(event));
        await call.pressKeys('5');
        stop();
        expect(keys.map(({ digit, source }) => [digit, source])).toEqual([['5', 'stream']]);
        expect(loads).toHaveLength(2);
      } finally { await session.close(); }
    } finally {
      call.manager.dispose();
      await extensions.shutdown();
      f.unregister();
    }
  });

  it("hands a capability the caller's audio on the session's timeline, and refuses the agent's audio on a session with no call profile", async () => {
    const f = fixture();
    const call = await createFakeCall({ carrier: 'twilio' });
    const transport = new TelephonyStreamTransport(call.socket, new TwilioMediaStreamParser({ protocol: 'carrier' }), {
      protocol: 'carrier', authorizeStart: () => true,
    });
    const pack = holdPack();
    const { extensions } = extensionsServing({ '@example/agentos-call-hold': pack.payload });
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'transport', transport },
        call: { manager: call.manager, callId: call.callId, media: 'carrier-stream' },
        capabilities: ['@example/agentos-call-hold'], extensionManager: extensions,
      });
      try {
        call.socket.start();
        await session.capability('call-hold');
        const context = pack.contexts[0]!;
        const frames: CallAudioFrame[] = [];
        const stop = context.onInboundAudio!((frame) => frames.push(frame));

        // 60 ms of the caller, sent as three 20 ms media frames, reach the capability as the session's frames.
        call.speak(new Int16Array(480).fill(4000), 8000);
        await vi.waitFor(() => expect(frames).toHaveLength(3));
        expect(frames.map(({ sequence, sampleRate, pcm }) => [sequence, sampleRate, pcm.length])).toEqual([[1, 16000, 320], [2, 16000, 320], [3, 16000, 320]]);
        expect(frames.every(({ pcm }) => pcm instanceof Int16Array && pcm.some((sample) => sample !== 0))).toBe(true);
        // One timeline, each frame 20 ms (960 samples at 48 kHz) after the one before it.
        expect(frames.map(({ startSample }) => startSample - frames[0]!.startSample)).toEqual([0, 960, 1920]);
        expect(new Set(frames.map(({ timelineId }) => timelineId)).size).toBe(1);

        // The session plays its replies with no acknowledgement per chunk, so the agent's audio is not offered.
        expect(() => context.onOutboundAudio!(() => undefined)).toThrow(CallCapabilityUnavailableError);

        // A stopped tap hears nothing more: the transport's next frame passes it by.
        stop();
        const next = new Promise((resolve) => transport.once('audio', resolve));
        call.speak(new Int16Array(160).fill(4000), 8000);
        await next;
        expect(frames).toHaveLength(3);
      } finally { await session.close(); }
    } finally {
      call.manager.dispose();
      await extensions.shutdown();
      f.unregister();
    }
  });

  it('refuses a capability whose creation finishes after the session closed', async () => {
    const f = fixture();
    const call = await createFakeCall({ carrier: 'livekit-sip' });
    let finish!: (api: unknown) => void;
    const create = vi.fn(() => new Promise<unknown>((resolve) => { finish = resolve; }));
    const { extensions } = extensionsServing({ '@example/agentos-call-hold': { capability: 'call-hold', create } });
    try {
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'livekit', room: call.room.room }, importer: async () => call.room.rtc,
        call: { manager: call.manager, callId: call.callId }, capabilities: ['@example/agentos-call-hold'], extensionManager: extensions,
      });
      const pending = session.capability('call-hold').catch((error: unknown) => error);
      await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
      await session.close();
      finish({ hold: async () => undefined });
      expect(await pending).toMatchObject({ message: expect.stringMatching(/closed/) });
    } finally {
      call.manager.dispose();
      await extensions.shutdown();
      f.unregister();
    }
  });

  it('shuts down the extension manager it made for its packs once the session has closed and the call has ended', async () => {
    const f = fixture();
    const call = await createFakeCall({ carrier: 'livekit-sip' });
    const pack = holdPack();
    const load = vi.spyOn(ExtensionManager.prototype, 'loadPackFromPackage').mockImplementation(async function (this: ExtensionManager, name: string) {
      await this.loadPackFromFactory({ name, descriptors: [{ id: 'call-hold', kind: EXTENSION_KIND_CALL_CAPABILITY, payload: pack.payload }] });
      return { loaded: true as const, key: name, pack: { name } };
    });
    const shutdown = vi.spyOn(ExtensionManager.prototype, 'shutdown');
    try {
      // No extension manager given: the session makes its own for the packs it lists.
      const session = await createVoiceSession({
        ...f.config, transport: { kind: 'livekit', room: call.room.room }, importer: async () => call.room.rtc,
        call: { manager: call.manager, callId: call.callId }, capabilities: ['@example/agentos-call-hold'],
      });
      await session.capability('call-hold');
      expect(load).toHaveBeenCalledOnce();
      await session.close();
      // The call goes on: the capability made from the pack is the call's until it ends.
      expect(shutdown).not.toHaveBeenCalled();
      await call.hangup();
      await vi.waitFor(() => expect(shutdown).toHaveBeenCalledOnce());
    } finally {
      load.mockRestore();
      shutdown.mockRestore();
      call.manager.dispose();
      f.unregister();
    }
  });

  it('refuses a capability on a session that carries no call', async () => {
    const f = fixture();
    try {
      const session = await createVoiceSession({ ...f.config, transport: { kind: 'transport', transport: loopbackTransport() } });
      try {
        await expect(session.capability('call-hold')).rejects.toMatchObject({
          code: 'capability_unavailable', reason: 'unsupported-transport', capability: 'call-hold',
        });
      } finally { await session.close(); }
    } finally { f.unregister(); }
  });
});
