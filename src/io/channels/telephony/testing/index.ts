/**
 * Test harness for telephony and IVR flows: fake calls on a mock carrier, fake carrier media-stream sockets that
 * press keys and echo playback checkpoints, and a fake LiveKit room whose SIP caller speaks, presses keys and hangs
 * up. Every identity in it is plainly fake; nothing reaches a network.
 *
 * @module @framers/agentos/io/channels/telephony/testing
 */

export { createFakeCall } from './createFakeCall.js';
export type { FakeCall, FakeCallEvent, FakeCallOptions, FakeSipCall } from './createFakeCall.js';
export { FakeCarrierSocket } from './FakeCarrierSocket.js';
export type { FakeCarrier, FakeCarrierSocketOptions, FakeCarrierWrite } from './FakeCarrierSocket.js';
export { FakeSipRoom } from './FakeSipRoom.js';
export type { FakeSipRoomAudio, FakeSipRoomOptions, FakeSipRoomRtc, FakeSipRoomText } from './FakeSipRoom.js';
export { MockVoiceProvider } from '../providers/mock.js';
export type { MockVoiceProviderOptions } from '../providers/mock.js';
