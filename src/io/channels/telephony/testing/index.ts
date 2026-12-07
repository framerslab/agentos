/**
 * Test harness for telephony and IVR flows: fake calls on a mock carrier, and fake carrier media-stream sockets that
 * press keys and echo playback checkpoints. Every identity in it is plainly fake; nothing reaches a network.
 *
 * @module @framers/agentos/io/channels/telephony/testing
 */

export { createFakeCall } from './createFakeCall.js';
export type { FakeCall, FakeCallEvent, FakeCallOptions } from './createFakeCall.js';
export { FakeCarrierSocket } from './FakeCarrierSocket.js';
export type { FakeCarrier, FakeCarrierSocketOptions, FakeCarrierWrite } from './FakeCarrierSocket.js';
export { MockVoiceProvider } from '../providers/mock.js';
export type { MockVoiceProviderOptions } from '../providers/mock.js';
