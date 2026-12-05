/**
 * Joining a LiveKit room as the user from Node, on the LiveKit fakes (a room with an agent publishing audio) and a
 * fake microphone and speaker.
 */
import { describe, expect, it, vi } from 'vitest';
import { connectLiveKitDevice } from '../connectLiveKitDevice.js';
import { FakeAudioSource, FakeAudioStream, FakePublication, FakeRoom, FakeTrack, fakePublishingRtc, fakeRtc, rtcFrame } from '../../../hearing/__tests__/livekit-fakes.js';
import { fakeBackend } from './fakeBackend.js';

/** rtc-node with a `Room` whose connection the test controls; the room made holds an agent publishing audio. */
function rtcWithRoom(refuse = false) {
  const rooms: DeviceRoom[] = [];
  class DeviceRoom extends FakeRoom {
    connect = vi.fn(async (_url: string, _token: string, _options?: unknown) => { if (refuse) throw new Error('connection refused'); });
    disconnect = vi.fn(async () => {});
    constructor() {
      super();
      this.addParticipant('agent', new FakePublication(new FakeTrack('TR_AGENT')));
      rooms.push(this);
    }
  }
  const importer = vi.fn(async (_specifier: string) => ({ ...fakeRtc(), ...fakePublishingRtc(), Room: DeviceRoom }));
  return { importer, rooms };
}

describe('connectLiveKitDevice', () => {
  it("publishes the microphone, plays the agent's audio, and leaves the room on close", async () => {
    FakeAudioSource.created.length = 0; FakeAudioStream.opened.length = 0;
    const r = rtcWithRoom(); const f = fakeBackend();
    const device = await connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, agentIdentity: 'agent', importer: r.importer });
    const room = r.rooms[0]!;
    expect(r.importer).toHaveBeenCalledWith('@livekit/rtc-node');
    expect(room.connect).toHaveBeenCalledWith('wss://livekit.example.test', 'not-a-real-token', { autoSubscribe: true });
    expect(room.localParticipant.publishTrack).toHaveBeenCalledOnce();
    expect(room.localParticipant.publishTrack.mock.calls[0]![1]).toMatchObject({ source: 2 });
    expect(device.room).toBe(room);

    // The microphone's frames are captured on the published track's source, in order.
    f.speak(new Int16Array(320).fill(5)); f.speak(new Int16Array(160).fill(6));
    await vi.waitFor(() => expect(FakeAudioSource.created[0]!.captured).toHaveLength(2));
    expect(FakeAudioSource.created[0]!.captured.map((frame) => [frame.samplesPerChannel, frame.sampleRate, frame.data[0]])).toEqual([[320, 16_000, 5], [160, 16_000, 6]]);

    // The agent's track, already subscribed, plays on the speaker.
    expect(FakeAudioStream.opened).toHaveLength(1);
    FakeAudioStream.opened[0]!.push(rtcFrame([100, -100, 50], 48_000, 1));
    await vi.waitFor(() => expect(f.played).toEqual([{ samples: 3, sampleRate: 48_000 }]));

    // Another participant's audio does not; a later track of the agent's does.
    const guest = room.addParticipant('guest');
    room.subscribe(guest, new FakePublication(undefined), new FakeTrack('TR_GUEST'));
    expect(FakeAudioStream.opened).toHaveLength(1);
    room.subscribe(room.remoteParticipants.get('agent')!, new FakePublication(undefined), new FakeTrack('TR_AGENT_2'));
    expect(FakeAudioStream.opened).toHaveLength(2);

    await device.close();
    expect(FakeAudioStream.opened.every((stream) => stream.cancelled)).toBe(true);
    expect(f.backend.release).toHaveBeenCalledOnce();
    expect(room.disconnect).toHaveBeenCalledOnce();
    expect(FakeAudioSource.created[0]!.closed).toBe(true);
  });

  it('frees the devices and leaves when the room refuses the connection', async () => {
    const r = rtcWithRoom(true); const f = fakeBackend();
    await expect(connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, importer: r.importer })).rejects.toThrow('connection refused');
    expect(f.backend.startCapture).not.toHaveBeenCalled();
    expect(f.backend.release).toHaveBeenCalledOnce();
    expect(r.rooms[0]!.disconnect).toHaveBeenCalledOnce();
  });

  it('says which package is missing when rtc-node is not installed', async () => {
    const f = fakeBackend();
    await expect(connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, importer: async () => { throw new Error('Cannot find package'); } })).rejects.toThrow(/@livekit\/rtc-node/);
  });
});
