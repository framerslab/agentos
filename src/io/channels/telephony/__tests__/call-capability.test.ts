/**
 * The capability seam for phone packs, on a live call of the testing entry's mock carrier: a pack loaded into an
 * extension manager offers a call capability; `CallManager.hydrateFromExtensionManager` registers it without creating
 * it; the first `useCapability` creates it with the call's context and later ones reuse it; a capability for other
 * providers, other media paths or no pack at all is refused with `capability_unavailable`; the context speaks through
 * an attached media path, takes webhook keys, records content-free steps, refuses audio on a webhook call, and its
 * signal aborts as the call ends. A `voice-provider` descriptor is registered on the manager as its provider.
 */
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { ExtensionManager } from '../../../../extensions/ExtensionManager.js';
import { EXTENSION_KIND_CALL_CAPABILITY, EXTENSION_KIND_VOICE_CALL_PROVIDER } from '../../../../extensions/types.js';
import { CallManager } from '../CallManager.js';
import { InMemoryTelephonyCallStore } from '../TelephonyCallStore.js';
import { CallCapabilityUnavailableError, type CallAudioFrame, type CallCapabilityContext, type CallCapabilityPayload, type CallOutputAudioEvent } from '../capabilities.js';
import { createFakeCall, MockVoiceProvider } from '../testing/index.js';
import type { TransportDtmfEvent } from '../../../voice-pipeline/dtmf.js';
import { isCallControl, type CallControlCapability, type ICallControl } from '../ICallControl.js';
import type { ITelephonyCallStore } from '../types.js';
import type { AnswerCallInput, IVoiceCallProvider, RejectCallInput } from '../IVoiceCallProvider.js';

/** A pack offering `call-hold`, whose factory counts its calls and keeps the context it was given. */
function holdPack(options: Partial<CallCapabilityPayload> = {}) {
  const contexts: CallCapabilityContext[] = [];
  const create = vi.fn(async (context: CallCapabilityContext) => {
    contexts.push(context);
    return { hold: async () => context.record({ kind: 'hold', data: { music: false } }) };
  });
  const payload: CallCapabilityPayload = { capability: 'call-hold', package: '@example/call-hold', create, ...options };
  return { payload, create, contexts };
}

/** An extension manager holding the pack. */
async function extensionsWith(payload: CallCapabilityPayload): Promise<ExtensionManager> {
  const extensions = new ExtensionManager();
  await extensions.loadPackFromFactory({ name: 'call-hold-pack', descriptors: [{ id: 'call-hold', kind: EXTENSION_KIND_CALL_CAPABILITY, payload }] });
  return extensions;
}

describe('call capabilities', () => {
  it('creates a hydrated capability on first use only, and reuses it for the call', async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const pack = holdPack();
    const extensions = await extensionsWith(pack.payload);
    try {
      call.manager.hydrateFromExtensionManager(extensions);
      // Hydration registers the pack and creates nothing: its SDK loads on a call's first use.
      expect(pack.create).not.toHaveBeenCalled();

      const first = await call.manager.useCapability(call.callId, 'call-hold');
      const second = await call.manager.useCapability(call.callId, 'call-hold');
      expect(pack.create).toHaveBeenCalledOnce();
      expect(second).toBe(first);
      const [context] = pack.contexts;
      expect(context).toMatchObject({ callId: call.callId, provider: 'mock', transport: { kind: 'webhook' } });
      expect([...context.control.capabilities]).toEqual([]);

      // A step is recorded as a content-free call event.
      await (first as { hold(): Promise<void> }).hold();
      expect(call.events.filter(({ type }) => type === 'call:capability')).toEqual([
        { type: 'call:capability', data: expect.objectContaining({ kind: 'hold', data: { music: false } }) },
      ]);

      // The signal aborts as the call ends.
      expect(context.signal.aborted).toBe(false);
      await call.hangup();
      expect(context.signal.aborted).toBe(true);
      await expect(call.manager.useCapability(call.callId, 'call-hold')).rejects.toThrow(/not live/);
    } finally {
      call.manager.dispose();
      await extensions.shutdown();
    }
  });

  it('refuses a capability no pack offers, or whose pack does not work with the call', async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    try {
      await expect(call.manager.useCapability(call.callId, 'call-hold')).rejects.toMatchObject({ code: 'capability_unavailable', reason: 'not-installed', capability: 'call-hold' });

      const other = holdPack({ providers: ['telnyx'] });
      call.manager.registerCapability(other.payload);
      const refused = await call.manager.useCapability(call.callId, 'call-hold').catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(CallCapabilityUnavailableError);
      expect(refused).toMatchObject({ reason: 'unsupported-provider', package: '@example/call-hold' });

      const livekitOnly = holdPack({ transports: ['livekit'] });
      call.manager.registerCapability(livekitOnly.payload);
      await expect(call.manager.useCapability(call.callId, 'call-hold')).rejects.toMatchObject({ reason: 'unsupported-transport' });
      // With the call's LiveKit media attached, the same pack works.
      const detach = call.manager.attachCallMedia(call.callId, { kind: 'livekit', handle: 'room', participantIdentity: 'sip_caller' });
      await expect(call.manager.useCapability(call.callId, 'call-hold')).resolves.toBeDefined();
      expect(livekitOnly.contexts[0]?.transport).toEqual({ kind: 'livekit', handle: 'room', participantIdentity: 'sip_caller' });
      detach();
      expect(other.create).not.toHaveBeenCalled();
    } finally {
      call.manager.dispose();
    }
  });

  it("speaks and plays through an attached media path, takes webhook keys, and refuses audio on a webhook call", async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const pack = holdPack();
    call.manager.registerCapability(pack.payload);
    try {
      await call.manager.useCapability(call.callId, 'call-hold');
      const context = pack.contexts[0]!;
      await expect(context.playAudio('https://example.com/hold.mp3')).rejects.toMatchObject({ code: 'capability_unavailable', reason: 'unsupported-transport' });
      const keys: TransportDtmfEvent[] = [];
      const stop = context.onDtmf((event) => keys.push(event));
      await call.pressKeys('5', 'webhook');
      stop();
      await call.pressKeys('6', 'webhook');
      expect(keys).toEqual([{ digit: '5', source: 'webhook' }]);

      // A capability created on another call with media attached speaks and plays through it.
      const second = await createFakeCall({ carrier: 'telnyx' });
      try {
        second.manager.registerCapability(pack.payload);
        const media = { kind: 'carrier-stream' as const, handle: second.socket, say: vi.fn(async () => undefined), playAudio: vi.fn(async () => undefined) };
        second.manager.attachCallMedia(second.callId, media);
        await second.manager.useCapability(second.callId, 'call-hold');
        const streamed = pack.contexts[1]!;
        await streamed.say('Please hold.');
        await streamed.playAudio('https://example.com/hold.mp3', { loop: true });
        expect(media.say).toHaveBeenCalledWith('Please hold.');
        expect(media.playAudio).toHaveBeenCalledWith('https://example.com/hold.mp3', { loop: true });

        // A path attached without say refuses the line: the provider's speech would go around the stream.
        const playTts = vi.spyOn(second.provider, 'playTts');
        second.manager.attachCallMedia(second.callId, { kind: 'carrier-stream', handle: second.socket });
        await expect(streamed.say('Please hold.')).rejects.toMatchObject({ code: 'capability_unavailable', capability: 'say', reason: 'unsupported-transport' });
        expect(playTts).not.toHaveBeenCalled();
      } finally {
        second.manager.dispose();
      }
    } finally {
      call.manager.dispose();
    }
  });

  it('stops a call\'s capabilities on a terminal error, and reads the carrier call id and the media path as each step runs', async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const pack = holdPack();
    call.manager.registerCapability(pack.payload);
    try {
      await call.manager.useCapability(call.callId, 'call-hold');
      const context = pack.contexts[0]!;
      // ICallControl takes the carrier's call id.
      expect(context.providerCallId).toBe(call.providerCallId);

      // A path attached after the capability was created is the one its steps use; its speech joins the transcript.
      const media = { kind: 'livekit' as const, handle: 'room', say: vi.fn(async () => undefined) };
      call.manager.attachCallMedia(call.callId, media);
      expect(context.transport.kind).toBe('livekit');
      await context.say('One moment.');
      expect(media.say).toHaveBeenCalledWith('One moment.');
      expect(call.manager.getCall(call.callId)?.transcript.map((entry) => entry.speaker)).toContain('bot');
      expect(() => context.onInboundAudio!(() => undefined)).toThrow(CallCapabilityUnavailableError);

      // The carrier reports the call failed: a terminal error ends it as an end does.
      call.manager.processNormalizedEvent({ kind: 'call-failed', eventId: 'evt-failed-1', providerCallId: call.providerCallId, timestamp: Date.now(), reason: 'carrier failure' });
      expect(context.signal.aborted).toBe(true);
      expect(context.transport.kind).toBe('webhook');
      await expect(context.say('Still there?')).rejects.toThrow(/not live/);
      expect(media.say).toHaveBeenCalledOnce();
      // A path that arrives after the call ended is not kept.
      call.manager.attachCallMedia(call.callId, media);
      expect(context.transport.kind).toBe('webhook');
    } finally {
      call.manager.dispose();
    }
  });

  it("stops a capability's audio taps at the call's end, whether or not the capability removes them", async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const pack = holdPack();
    call.manager.registerCapability(pack.payload);
    try {
      const inbound = new Set<(frame: CallAudioFrame) => void>();
      const outbound = new Set<(event: CallOutputAudioEvent) => void>();
      call.manager.attachCallMedia(call.callId, {
        kind: 'carrier-stream',
        handle: 'stream',
        // The path's own unsubscribe of the caller's audio throws: the call's end goes on, and stops every other tap.
        onInboundAudio: (listener) => {
          inbound.add(listener);
          return () => {
            inbound.delete(listener);
            throw new Error('unsubscribe failed');
          };
        },
        onOutboundAudio: (listener) => {
          outbound.add(listener);
          return () => { outbound.delete(listener); };
        },
      });
      await call.manager.useCapability(call.callId, 'call-hold');
      const context = pack.contexts[0]!;
      const stopInbound = context.onInboundAudio!(() => undefined);
      context.onOutboundAudio!(() => undefined);
      expect([inbound.size, outbound.size]).toEqual([1, 1]);
      // A tap the capability stops is removed, once; the path's throw stays with the path.
      expect(() => stopInbound()).not.toThrow();
      stopInbound();
      expect(inbound.size).toBe(0);
      context.onInboundAudio!(() => undefined);

      // The call ends: every tap still subscribed stops, and none can be added.
      expect(() => call.manager.processNormalizedEvent({ kind: 'call-failed', eventId: 'evt-failed-taps', providerCallId: call.providerCallId, timestamp: Date.now(), reason: 'carrier failure' })).not.toThrow();
      expect(context.signal.aborted).toBe(true);
      expect([inbound.size, outbound.size]).toEqual([0, 0]);
      expect(() => context.onInboundAudio!(() => undefined)).toThrow(/not live/);
    } finally {
      call.manager.dispose();
    }
  });

  it('stops capabilities as a hangup ends the call, while the carrier is still asked to hang up, with or without a store', async () => {
    for (const durable of [false, true]) {
      const call = await createFakeCall({ carrier: 'twilio' });
      const pack = holdPack();
      call.manager.registerCapability(pack.payload);
      const store = new InMemoryTelephonyCallStore();
      try {
        if (durable) await call.manager.persistCall(call.callId, store);
        await call.manager.useCapability(call.callId, 'call-hold');
        const context = pack.contexts[0]!;
        let finish!: () => void;
        const carrier = vi.spyOn(call.provider, 'hangupCall').mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
        const hanging = durable ? call.manager.hangupCall(call.callId, store) : call.manager.hangupCall(call.callId);
        await vi.waitFor(() => expect(carrier).toHaveBeenCalledOnce());
        // The carrier request is still pending: the call has ended, and its capabilities have stopped.
        expect(context.signal.aborted).toBe(true);
        finish();
        await hanging;
      } finally {
        call.manager.dispose();
      }
    }
  });

  it('lets a capability hang up from its abort listener: its hangup joins the one under way, and the carrier is asked once', async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const pack = holdPack();
    call.manager.registerCapability(pack.payload);
    try {
      await call.manager.useCapability(call.callId, 'call-hold');
      const context = pack.contexts[0]!;
      const carrier = vi.spyOn(call.provider, 'hangupCall').mockResolvedValue(undefined);
      let nested: Promise<void> | undefined;
      context.signal.addEventListener('abort', () => {
        nested = context.hangup('the capability stops');
      });
      await call.manager.hangupCall(call.callId);
      expect(nested).toBeDefined();
      await nested;
      expect(carrier).toHaveBeenCalledOnce();
    } finally {
      call.manager.dispose();
    }
  });

  it('returns the API a call created whatever media is attached since, and shares a creation a factory starts again', async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const pack = holdPack({ transports: ['livekit'] });
    call.manager.registerCapability(pack.payload);
    try {
      const detach = call.manager.attachCallMedia(call.callId, { kind: 'livekit', handle: 'room' });
      const first = await call.manager.useCapability(call.callId, 'call-hold');
      detach();
      // The webhook path the call is left with is not one the pack works with; the call keeps the API it has.
      await expect(call.manager.useCapability(call.callId, 'call-hold')).resolves.toBe(first);
      expect(pack.create).toHaveBeenCalledOnce();
    } finally {
      call.manager.dispose();
    }

    const again = await createFakeCall({ carrier: 'twilio' });
    let inner: Promise<unknown> | undefined;
    const create = vi.fn((_context: CallCapabilityContext) => {
      // An event the factory triggers asks for the same capability before the factory returns.
      inner ??= again.manager.useCapability(again.callId, 'call-hold');
      return Promise.resolve({ hold: async () => undefined });
    });
    again.manager.registerCapability({ capability: 'call-hold', package: '@example/call-hold', create });
    try {
      const outer = await again.manager.useCapability(again.callId, 'call-hold');
      expect(create).toHaveBeenCalledOnce();
      await expect(inner).resolves.toBe(outer);
    } finally {
      again.manager.dispose();
    }
  });

  it("gives a webhook key's duration to the context's key listeners, and keeps a line that finished after the call ended", async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const pack = holdPack();
    call.manager.registerCapability(pack.payload);
    try {
      await call.manager.useCapability(call.callId, 'call-hold');
      const context = pack.contexts[0]!;
      const keys: TransportDtmfEvent[] = [];
      const stop = context.onDtmf((event) => keys.push(event));
      call.manager.processNormalizedEvent({ kind: 'call-dtmf', eventId: 'evt-key-1', providerCallId: call.providerCallId, timestamp: Date.now(), digit: '7', durationMs: 120 });
      call.manager.processNormalizedEvent({ kind: 'call-dtmf', eventId: 'evt-key-2', providerCallId: call.providerCallId, timestamp: Date.now(), digit: '8' });
      stop();
      expect(keys).toEqual([{ digit: '7', source: 'webhook', durationMs: 120 }, { digit: '8', source: 'webhook' }]);

      // A line the media path is still playing as the call fails joins the transcript once it has played.
      let played!: () => void;
      const media = { kind: 'livekit' as const, handle: 'room', say: vi.fn(() => new Promise<void>((resolve) => { played = resolve; })) };
      call.manager.attachCallMedia(call.callId, media);
      const saying = context.say('Goodbye.');
      await vi.waitFor(() => expect(media.say).toHaveBeenCalledOnce());
      const speaking = call.events.filter(({ type }) => type === 'call:speaking').length;
      call.manager.processNormalizedEvent({ kind: 'call-failed', eventId: 'evt-failed-2', providerCallId: call.providerCallId, timestamp: Date.now(), reason: 'carrier failure' });
      played();
      await saying;
      const record = call.manager.getCall(call.callId);
      expect(record?.state).toBe('failed');
      expect(record?.transcript.filter((entry) => entry.speaker === 'bot').map((entry) => entry.text)).toContain('Goodbye.');
      expect(call.events.filter(({ type }) => type === 'call:speaking')).toHaveLength(speaking);
    } finally {
      call.manager.dispose();
    }
  });

  it('gives a call the first of several packs offering one capability that works with it', async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const telnyxOnly = holdPack({ providers: ['telnyx'], package: '@example/hold-telnyx' });
    const anyProvider = holdPack({ package: '@example/hold-any' });
    // A second pack that works with the call, registered later: the first registered that works wins.
    const later = holdPack({ providers: ['mock'], package: '@example/hold-later' });
    call.manager.registerCapability(telnyxOnly.payload);
    call.manager.registerCapability(anyProvider.payload);
    call.manager.registerCapability(later.payload);
    // Registering one again changes nothing.
    call.manager.registerCapability(telnyxOnly.payload);
    try {
      await call.manager.useCapability(call.callId, 'call-hold');
      expect(telnyxOnly.create).not.toHaveBeenCalled();
      expect(anyProvider.create).toHaveBeenCalledOnce();
      expect(later.create).not.toHaveBeenCalled();
    } finally {
      call.manager.dispose();
    }
  });

  it('registers a voice-provider descriptor as the manager’s provider', async () => {
    const provider = new MockVoiceProvider({ ringMs: 0, answerMs: 0 });
    const extensions = new ExtensionManager();
    await extensions.loadPackFromFactory({ name: 'mock-carrier', descriptors: [{ id: 'mock', kind: EXTENSION_KIND_VOICE_CALL_PROVIDER, payload: provider }] });
    const manager = new CallManager({ provider: { provider: 'mock' } });
    try {
      expect(manager.getProvider('mock')).toBeUndefined();
      manager.hydrateFromExtensionManager(extensions);
      expect(manager.getProvider('mock')).toBe(provider);
      // Without the provider registered the manager throws here: the call goes through the hydrated one.
      const placed = await manager.initiateCall({ toNumber: '+15550000002', fromNumber: '+15550000001', providerName: 'mock' });
      expect(placed.provider).toBe('mock');
      expect(manager.getCall(placed.callId)).toBeDefined();
    } finally {
      manager.dispose();
      await extensions.shutdown();
    }
  });
});

describe('a capability across its call\'s end', () => {
  it('refuses the API of a capability whose call ended while it was created', async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    let finish!: (api: unknown) => void;
    const create = vi.fn(() => new Promise<unknown>((resolve) => { finish = resolve; }));
    call.manager.registerCapability({ capability: 'call-hold', package: '@example/call-hold', create });
    try {
      const using = call.manager.useCapability(call.callId, 'call-hold');
      call.manager.processNormalizedEvent({ kind: 'call-completed', eventId: 'evt-ended-1', providerCallId: call.providerCallId, timestamp: Date.now() });
      finish({ hold: async () => undefined });
      await expect(using).rejects.toThrow(/not live/);
    } finally {
      call.manager.dispose();
    }
  });

  it('removes the key listeners a capability added when its call ends, on the media path and on webhooks', async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const pack = holdPack();
    call.manager.registerCapability(pack.payload);
    const pathRemoved = vi.fn();
    const removals: Array<ReturnType<typeof vi.fn>> = [];
    const on = call.manager.on.bind(call.manager);
    vi.spyOn(call.manager, 'on').mockImplementation((handler) => {
      const remove = vi.fn(on(handler));
      removals.push(remove);
      return remove;
    });
    try {
      await call.manager.useCapability(call.callId, 'call-hold');
      const context = pack.contexts[0]!;
      context.onDtmf(vi.fn());
      const detach = call.manager.attachCallMedia(call.callId, { kind: 'livekit', handle: 'room', onDtmf: () => pathRemoved });
      context.onDtmf(vi.fn());
      expect(removals).toHaveLength(1);
      expect(removals[0]).not.toHaveBeenCalled();
      detach();
      call.manager.processNormalizedEvent({ kind: 'call-completed', eventId: 'evt-ended-2', providerCallId: call.providerCallId, timestamp: Date.now() });
      expect(removals[0]).toHaveBeenCalledOnce();
      expect(pathRemoved).toHaveBeenCalledOnce();
      // A listener added after the end hears nothing and holds nothing.
      context.onDtmf(vi.fn())();
      expect(removals).toHaveLength(1);
    } finally {
      call.manager.dispose();
    }
  });

  it('keeps a line that settles after the call ended out of a record the manager has let go of', async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const pack = holdPack();
    call.manager.registerCapability(pack.payload);
    const inner = new InMemoryTelephonyCallStore();
    let holdSaves = false;
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const store: ITelephonyCallStore = {
      withProvider: async (name, work) => {
        const hold = holdSaves;
        return inner.withProvider(name, async (tx) => {
          if (hold) await released;
          return work(tx);
        });
      },
    };
    try {
      await call.manager.persistCall(call.callId, store);
      await call.manager.useCapability(call.callId, 'call-hold');
      const context = pack.contexts[0]!;
      let played!: () => void;
      call.manager.attachCallMedia(call.callId, { kind: 'livekit', handle: 'room', say: () => new Promise<void>((resolve) => { played = resolve; }) });
      const line = context.say('One moment.');
      vi.useFakeTimers();
      // The carrier reports the call over while the line plays; the manager lets go of the ended call 30 s later.
      call.manager.processNormalizedEvent({ kind: 'call-completed', eventId: 'evt-ended-3', providerCallId: call.providerCallId, timestamp: Date.now() });
      holdSaves = true;
      played();
      await line;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(call.manager.getCall(call.callId)).toBeUndefined();
      vi.useRealTimers();
      // The save of the line commits after that: the line reaches the store, and the record is not brought back.
      release();
      await vi.waitFor(async () => {
        const stored = await inner.withProvider('mock', (tx) => tx.get(call.callId));
        expect(stored?.transcript.map((entry) => entry.text)).toContain('One moment.');
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(call.manager.getCall(call.callId)).toBeUndefined();
    } finally {
      vi.useRealTimers();
      call.manager.dispose();
    }
  });

  it('rejects every use waiting on a creation that never settles once the call ends', async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    call.manager.registerCapability({ capability: 'call-hold', create: () => new Promise<unknown>(() => undefined) });
    try {
      // Each use's outcome is held before the call ends: the end rejects them at once.
      const first = call.manager.useCapability(call.callId, 'call-hold').catch((error: unknown) => error);
      const shared = call.manager.useCapability(call.callId, 'call-hold').catch((error: unknown) => error);
      await call.hangup();
      expect(await first).toMatchObject({ message: expect.stringMatching(/not live/) });
      expect(await shared).toMatchObject({ message: expect.stringMatching(/not live/) });
    } finally {
      call.manager.dispose();
    }
  });

  it("removes a failed creation's key listeners, so the capability created again hears each key once", async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const keys: string[] = [];
    let attempts = 0;
    call.manager.registerCapability({
      capability: 'call-hold',
      create: async (context) => {
        attempts += 1;
        const attempt = attempts;
        context.onDtmf((event) => keys.push(`${attempt}:${event.digit}`));
        if (attempt === 1) throw new Error('the pack failed to start');
        return { hold: async () => undefined };
      },
    });
    try {
      await expect(call.manager.useCapability(call.callId, 'call-hold')).rejects.toThrow('the pack failed to start');
      await call.pressKeys('4', 'webhook');
      expect(keys).toEqual([]);
      await call.manager.useCapability(call.callId, 'call-hold');
      await call.pressKeys('7', 'webhook');
      expect(keys).toEqual(['2:7']);
    } finally {
      call.manager.dispose();
    }
  });

  it('lets a key listener hang up without costing a later observer the key, and stops a path listener the hangup ends as it subscribes', async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const pack = holdPack();
    call.manager.registerCapability(pack.payload);
    try {
      await call.manager.useCapability(call.callId, 'call-hold');
      const context = pack.contexts[0]!;
      context.onDtmf(() => {
        void context.hangup();
      });
      const heard: string[] = [];
      call.manager.on((event) => {
        if (event.type === 'call:dtmf') heard.push((event.data as { digit: string }).digit);
      });
      await call.pressKeys('5', 'webhook');
      expect(heard).toEqual(['5']);
      expect(call.manager.getCall(call.callId)?.state).toBe('hangup-bot');
    } finally {
      call.manager.dispose();
    }

    // A media path that delivers a held key as the listener subscribes: the listener hangs up before the subscription
    // returns, and the path's subscription still stops.
    const second = await createFakeCall({ carrier: 'telnyx' });
    try {
      second.manager.registerCapability(pack.payload);
      const removals: string[] = [];
      second.manager.attachCallMedia(second.callId, {
        kind: 'carrier-stream',
        handle: second.socket,
        onDtmf: (listener) => {
          listener({ digit: '1', source: 'stream' });
          return () => {
            removals.push('stream');
          };
        },
      });
      await second.manager.useCapability(second.callId, 'call-hold');
      const streamed = pack.contexts[1]!;
      streamed.onDtmf(() => {
        void streamed.hangup();
      });
      expect(streamed.signal.aborted).toBe(true);
      expect(removals).toEqual(['stream']);
    } finally {
      second.manager.dispose();
    }
  });

  it('keeps the end of a call that ended while its speech was being saved: the save does not make it live again', async () => {
    const call = await createFakeCall({ carrier: 'twilio' });
    const pack = holdPack();
    call.manager.registerCapability(pack.payload);
    const inner = new InMemoryTelephonyCallStore();
    let holdSaves = false;
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const store: ITelephonyCallStore = {
      withProvider: async (name, work) => {
        const hold = holdSaves;
        return inner.withProvider(name, async (tx) => {
          if (hold) await released;
          return work(tx);
        });
      },
    };
    try {
      await call.manager.persistCall(call.callId, store);
      await call.manager.useCapability(call.callId, 'call-hold');
      const context = pack.contexts[0]!;
      call.manager.attachCallMedia(call.callId, { kind: 'livekit', handle: 'room', say: async () => undefined });
      holdSaves = true;
      // The line is recorded at once; its save waits on the store.
      await context.say('One moment.');
      call.manager.processNormalizedEvent({ kind: 'call-completed', eventId: 'evt-ended-4', providerCallId: call.providerCallId, timestamp: Date.now() });
      expect(call.manager.getCall(call.callId)?.state).toBe('completed');
      // The save commits within the 30 s the manager keeps the ended call.
      release();
      await vi.waitFor(async () => {
        const stored = await inner.withProvider('mock', (tx) => tx.get(call.callId));
        expect(stored?.transcript.map((entry) => entry.text)).toContain('One moment.');
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(call.manager.getCall(call.callId)?.state).toBe('completed');
      await expect(call.manager.useCapability(call.callId, 'call-hold')).rejects.toThrow(/not live/);
    } finally {
      call.manager.dispose();
    }
  });
});

describe('call control beside the provider contract', () => {
  it('reads capabilities structurally, so a read-only wrapper of a set is call control', () => {
    const inner = new Set<CallControlCapability>(['transfer']);
    const wrapper: ReadonlySet<CallControlCapability> = {
      get size() { return inner.size; },
      has: (value) => inner.has(value),
      forEach: (callback, thisArg) => inner.forEach((value) => callback.call(thisArg, value, value, wrapper)),
      entries: () => inner.entries(),
      keys: () => inner.keys(),
      values: () => inner.values(),
      [Symbol.iterator]: () => inner.values(),
    } as ReadonlySet<CallControlCapability>;
    expect(isCallControl({ capabilities: wrapper })).toBe(true);
    expect(isCallControl({ capabilities: ['transfer'] })).toBe(false);
    // A map has `has` and an iterator too, but yields pairs, not capability names.
    expect(isCallControl({ capabilities: new Map([['transfer', 'transfer']]) })).toBe(false);
    expect(isCallControl({ capabilities: undefined })).toBe(false);
  });

  it('takes the provider contract\'s answer and reject inputs, so one provider object serves both', () => {
    // The manager hands a provider that carries `capabilities` to a capability as its `control`: the same method
    // answers for both contracts, so its input is the same type.
    expectTypeOf<Parameters<NonNullable<ICallControl['answerCall']>>[0]>().toEqualTypeOf<AnswerCallInput>();
    expectTypeOf<Parameters<NonNullable<IVoiceCallProvider['answerCall']>>[0]>().toEqualTypeOf<AnswerCallInput>();
    expectTypeOf<Parameters<NonNullable<ICallControl['rejectCall']>>[0]>().toEqualTypeOf<RejectCallInput & { reason?: 'busy' | 'rejected' }>();
  });
});
