/**
 * The capability seam for phone packs, on a live call of the testing entry's mock carrier: a pack loaded into an
 * extension manager offers a call capability; `CallManager.hydrateFromExtensionManager` registers it without creating
 * it; the first `useCapability` creates it with the call's context and later ones reuse it; a capability for other
 * providers, other media paths or no pack at all is refused with `capability_unavailable`; the context speaks through
 * an attached media path, takes webhook keys, records content-free steps, refuses audio on a webhook call, and its
 * signal aborts as the call ends. A `voice-provider` descriptor is registered on the manager as its provider.
 */
import { describe, expect, it, vi } from 'vitest';
import { ExtensionManager } from '../../../../extensions/ExtensionManager.js';
import { EXTENSION_KIND_CALL_CAPABILITY, EXTENSION_KIND_VOICE_CALL_PROVIDER } from '../../../../extensions/types.js';
import { CallManager } from '../CallManager.js';
import { CallCapabilityUnavailableError, type CallCapabilityContext, type CallCapabilityPayload } from '../capabilities.js';
import { createFakeCall, MockVoiceProvider } from '../testing/index.js';
import type { TransportDtmfEvent } from '../../../voice-pipeline/dtmf.js';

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
      } finally {
        second.manager.dispose();
      }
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
