/**
 * A manager configured with a custom provider (`{ provider: 'custom', name }`), as a telephony pack's, uses the
 * provider registered under that name for a call placed without naming one, and reports a missing one by that name.
 */
import { describe, expect, it, vi } from 'vitest';
import { CallManager } from '../CallManager.js';
import type { IVoiceCallProvider } from '../IVoiceCallProvider.js';

/** A provider registered under a name of its own, answering every call request. */
function namedProvider(name: string): IVoiceCallProvider & { initiateCall: ReturnType<typeof vi.fn> } {
  return {
    name,
    verifyWebhook: () => ({ ok: true }),
    parseWebhookEvent: () => ({ events: [], statusCode: 200 }),
    initiateCall: vi.fn(async () => ({ providerCallId: 'SCL_00000000000000000001', success: true })),
    hangupCall: vi.fn(async () => undefined),
  } as unknown as IVoiceCallProvider & { initiateCall: ReturnType<typeof vi.fn> };
}

describe('a custom provider by name', () => {
  it('places a call through the provider registered under the configured name', async () => {
    const manager = new CallManager({ provider: { provider: 'custom', name: 'voice-livekit-sip' } });
    try {
      await expect(manager.initiateCall({ toNumber: '+15550000002', fromNumber: '+15550000001' })).rejects.toThrow('No provider registered for "voice-livekit-sip"');
      const provider = namedProvider('voice-livekit-sip');
      manager.registerProvider(provider);
      expect(manager.getProvider()).toBe(provider);
      const call = await manager.initiateCall({ toNumber: '+15550000002', fromNumber: '+15550000001' });
      expect(call.provider).toBe('voice-livekit-sip');
      expect(provider.initiateCall).toHaveBeenCalledOnce();
    } finally {
      manager.dispose();
    }
  });
});
