/**
 * Joining a LiveKit room as the user from Node, on the LiveKit fakes (a room with an agent publishing audio) and a
 * fake microphone and speaker.
 */
import { describe, expect, it, vi } from 'vitest';
import { connectLiveKitDevice } from '../connectLiveKitDevice.js';
import { FakeAudioSource, FakeAudioStream, FakePublication, FakeRoom, FakeTrack, fakePublishingRtc, fakeRtc, rtcFrame } from '../../../hearing/__tests__/livekit-fakes.js';
import { fakeBackend } from './fakeBackend.js';

/** A published microphone track: its `close()`, and whether its source was already closed when it was called. */
function deviceTrack(source: FakeAudioSource) {
  const state: { sourceClosedFirst?: boolean } = {};
  const close = vi.fn(async (_closeSource?: boolean) => { state.sourceClosedFirst = source.closed; });
  return Object.assign(state, { close });
}

/**
 * rtc-node with a `Room` whose connection the test controls; the room made holds an agent publishing audio. `publish`
 * makes the microphone's publication fail, or the room disconnect while it is published.
 */
function rtcWithRoom(refuse = false, agentKind = false, publish?: 'reject' | 'disconnect') {
  const rooms: DeviceRoom[] = [];
  const tracks: ReturnType<typeof deviceTrack>[] = [];
  class DeviceRoom extends FakeRoom {
    connect = vi.fn(async (_url: string, _token: string, _options?: unknown) => { if (refuse) throw new Error('connection refused'); });
    disconnect = vi.fn(async () => {});
    constructor() {
      super();
      const agent = this.addParticipant('agent', new FakePublication(new FakeTrack('TR_AGENT')));
      if (agentKind) agent.kind = 4;
      if (publish === 'reject') this.localParticipant.publishTrack.mockRejectedValueOnce(new Error('publish refused'));
      if (publish === 'disconnect') {
        this.localParticipant.publishTrack.mockImplementationOnce(async () => {
          this.emit('disconnected');
          return { sid: 'TR_USER', waitForSubscription: async () => {} };
        });
      }
      rooms.push(this);
    }
  }
  const LocalAudioTrack = {
    createAudioTrack: (_name: string, source: FakeAudioSource) => {
      const track = deviceTrack(source);
      tracks.push(track);
      return track;
    },
  };
  const importer = vi.fn(async (_specifier: string) => ({ ...fakeRtc(), ...fakePublishingRtc(), LocalAudioTrack, Room: DeviceRoom }));
  return { importer, rooms, tracks };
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
    // The track it replaces leaves the speaker first, and what that track left queued there is dropped.
    await vi.waitFor(() => expect(f.backend.stopPlayback).toHaveBeenCalledOnce());
    expect(FakeAudioStream.opened[0]!.cancelled).toBe(true);

    await device.close();
    expect(FakeAudioStream.opened.every((stream) => stream.cancelled)).toBe(true);
    expect(f.backend.release).toHaveBeenCalledOnce();
    expect(room.disconnect).toHaveBeenCalledOnce();
    expect(FakeAudioSource.created[0]!.closed).toBe(true);
    // The published track is closed, before its source, and keeps the source for the teardown to close.
    expect(r.tracks).toHaveLength(1);
    expect(r.tracks[0]!.close).toHaveBeenCalledOnce();
    expect(r.tracks[0]!.close).toHaveBeenCalledWith(false);
    expect(r.tracks[0]!.sourceClosedFirst).toBe(false);
  });

  it('closes the microphone track and its source when the room refuses to publish it', async () => {
    FakeAudioSource.created.length = 0;
    const r = rtcWithRoom(false, false, 'reject'); const f = fakeBackend();
    await expect(connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, importer: r.importer })).rejects.toThrow('publish refused');
    expect(r.tracks).toHaveLength(1);
    expect(r.tracks[0]!.close).toHaveBeenCalledOnce();
    expect(r.tracks[0]!.close).toHaveBeenCalledWith(false);
    expect(r.tracks[0]!.sourceClosedFirst).toBe(false);
    expect(FakeAudioSource.created[0]!.closed).toBe(true);
    expect(f.backend.startCapture).not.toHaveBeenCalled();
    expect(r.rooms[0]!.disconnect).toHaveBeenCalledOnce();
  });

  it('reports a microphone frame the source refuses once, and closes the device', async () => {
    FakeAudioSource.created.length = 0;
    const r = rtcWithRoom(); const f = fakeBackend();
    const errors: string[] = [];
    const device = await connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, importer: r.importer, onError: (error) => errors.push(error.message) });
    const microphone = FakeAudioSource.created[0]!;
    vi.spyOn(microphone, 'captureFrame').mockRejectedValueOnce(new Error('queue full'));
    f.speak(new Int16Array(320)); f.speak(new Int16Array(320));
    await vi.waitFor(() => expect(r.rooms[0]!.disconnect).toHaveBeenCalledOnce());
    expect(errors).toEqual(['connectLiveKitDevice: the microphone could not be published: queue full']);
    expect(f.backend.release).toHaveBeenCalledOnce();
    expect(r.tracks[0]!.close).toHaveBeenCalledOnce();
    expect(microphone.closed).toBe(true);
    await device.close();
    expect(r.rooms[0]!.disconnect).toHaveBeenCalledOnce();
    expect(errors).toHaveLength(1);
  });

  it('reports nothing for a frame refused because the device is closing', async () => {
    FakeAudioSource.created.length = 0;
    const r = rtcWithRoom(); const f = fakeBackend();
    const errors: string[] = [];
    const device = await connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, importer: r.importer, onError: (error) => errors.push(error.message) });
    const microphone = FakeAudioSource.created[0]!;
    let admit!: () => void;
    microphone.gate = new Promise<void>((resolve) => { admit = resolve; });
    const capture = vi.spyOn(microphone, 'captureFrame');
    f.speak(new Int16Array(320));
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
    await device.close();
    // The frame in flight reaches a closed source, which refuses it.
    admit();
    await expect(capture.mock.results[0]!.value).rejects.toThrow('AudioSource is closed');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(errors).toEqual([]);
  });

  it('frees the devices when the room disconnects, and a later close() leaves it once', async () => {
    FakeAudioSource.created.length = 0;
    const r = rtcWithRoom(); const f = fakeBackend();
    const device = await connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, importer: r.importer });
    const room = r.rooms[0]!;
    // The server removed the participant.
    room.emit('disconnected');
    await vi.waitFor(() => expect(f.backend.release).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(room.disconnect).toHaveBeenCalledOnce());
    expect(r.tracks[0]!.close).toHaveBeenCalledOnce();
    expect(FakeAudioSource.created[0]!.closed).toBe(true);
    expect(room.listenerCount('disconnected')).toBe(0);
    expect(room.listenerCount('trackSubscribed')).toBe(0);
    // Capture has stopped: a frame from the microphone reaches no source.
    f.speak(new Int16Array(320));
    expect(FakeAudioSource.created[0]!.captured).toHaveLength(0);
    await device.close();
    expect(room.disconnect).toHaveBeenCalledOnce();
    expect(f.backend.release).toHaveBeenCalledOnce();
  });

  it('leaves the disconnect listener once on an explicit close', async () => {
    const r = rtcWithRoom(); const f = fakeBackend();
    const device = await connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, importer: r.importer });
    const room = r.rooms[0]!;
    expect(room.listenerCount('disconnected')).toBe(1);
    await device.close();
    expect(room.listenerCount('disconnected')).toBe(0);
    // rtc-node emits Disconnected as the room is left; the device has gone already.
    room.emit('disconnected');
    expect(room.disconnect).toHaveBeenCalledOnce();
    expect(f.backend.release).toHaveBeenCalledOnce();
  });

  it('frees a microphone whose start finishes after the room disconnected during the join', async () => {
    const r = rtcWithRoom(); const f = fakeBackend();
    const order: string[] = [];
    let finishStart!: () => void;
    // A backend whose release() does not cancel a start in flight: the start opens the microphone after the release.
    f.backend.startCapture.mockImplementationOnce(async () => { await new Promise<void>((resolve) => { finishStart = resolve; }); order.push('started'); });
    f.backend.release.mockImplementation(async () => { order.push('released'); });
    const join = connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, importer: r.importer });
    await vi.waitFor(() => expect(f.backend.startCapture).toHaveBeenCalledOnce());
    r.rooms[0]!.emit('disconnected');
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The teardown waits for the start before it frees the devices.
    expect(order).toEqual([]);
    finishStart();
    await expect(join).rejects.toThrow('connectLiveKitDevice: the room disconnected while the device joined');
    expect(order).toEqual(['started', 'released']);
    expect(r.rooms[0]!.disconnect).toHaveBeenCalledOnce();
  });

  it('fails the join without starting capture when the room disconnects while the microphone is published', async () => {
    const r = rtcWithRoom(false, false, 'disconnect'); const f = fakeBackend();
    await expect(connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, importer: r.importer }))
      .rejects.toThrow('connectLiveKitDevice: the room disconnected while the device joined');
    expect(f.backend.startCapture).not.toHaveBeenCalled();
    expect(f.backend.release).toHaveBeenCalledOnce();
    expect(r.rooms[0]!.disconnect).toHaveBeenCalledOnce();
    expect(r.tracks[0]!.close).toHaveBeenCalledOnce();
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

  it("plays an agent-kind participant's audio when no identity is named, and stops a track whose speaker write fails", async () => {
    FakeAudioStream.opened.length = 0;
    const r = rtcWithRoom(false, true); const f = fakeBackend();
    const errors: string[] = [];
    f.backend.play.mockRejectedValueOnce(new Error('speaker gone'));
    const device = await connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, importer: r.importer, onError: (error) => errors.push(error.message) });
    const room = r.rooms[0]!;
    // A standard participant is not the agent.
    room.subscribe(room.addParticipant('guest'), new FakePublication(undefined), new FakeTrack('TR_GUEST'));
    expect(FakeAudioStream.opened).toHaveLength(1);
    FakeAudioStream.opened[0]!.push(rtcFrame([1, 2], 48_000, 1));
    await vi.waitFor(() => expect(errors).toEqual(['connectLiveKitDevice: the speaker failed: speaker gone']));
    expect(FakeAudioStream.opened[0]!.cancelled).toBe(true);
    // The agent's next track plays.
    room.subscribe(room.remoteParticipants.get('agent')!, new FakePublication(undefined), new FakeTrack('TR_AGENT_2'));
    FakeAudioStream.opened[1]!.push(rtcFrame([3, 4], 48_000, 1));
    await vi.waitFor(() => expect(f.played).toEqual([{ samples: 2, sampleRate: 48_000 }]));
    await device.close();
  });

  it('leaves the room once when the microphone is lost, and every close() waits for the same teardown', async () => {
    const r = rtcWithRoom(); const f = fakeBackend();
    const errors: string[] = [];
    const device = await connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, importer: r.importer, onError: (error) => errors.push(error.message) });
    const room = r.rooms[0]!;
    let releasing!: () => void;
    f.backend.release.mockImplementationOnce(() => new Promise<void>((resolve) => { releasing = resolve; }));
    f.loseMicrophone(new Error('device unplugged'));
    expect(errors).toEqual(['connectLiveKitDevice: the microphone failed: device unplugged']);
    let second = false;
    void device.close().then(() => { second = true; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(second).toBe(false);
    releasing();
    await vi.waitFor(() => expect(second).toBe(true));
    expect(room.disconnect).toHaveBeenCalledOnce();
  });

  it('fails the join and leaves when the microphone is lost while capture starts', async () => {
    const r = rtcWithRoom(); const f = fakeBackend();
    f.backend.startCapture.mockImplementationOnce(async (_listener, options) => { options?.onError?.(new Error('device unplugged')); });
    await expect(connectLiveKitDevice({ url: 'wss://livekit.example.test', token: 'not-a-real-token', backend: f.backend, importer: r.importer, onError: () => {} }))
      .rejects.toThrow('the microphone failed while the device joined');
    expect(r.rooms[0]!.disconnect).toHaveBeenCalledOnce();
    expect(f.backend.release).toHaveBeenCalledOnce();
  });
});
