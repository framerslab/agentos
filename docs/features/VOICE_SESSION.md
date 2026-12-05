# Voice sessions

`createVoiceSession` starts streaming recognition, turn detection, agent responses and synthesis on a connected transport. Use `@framers/agentos/io/voice` on the host that owns the connection.

## LiveKit room

Inside a connected room job, pass the room and an agent session. The session publishes one audio track, links the first standard or SIP participant, and closes when that participant leaves. It accepts `lk.chat` text and writes `lk.transcription` streams for the linked participant.

```ts
import { agent } from '@framers/agentos';
import { createVoiceSession } from '@framers/agentos/io/voice';
import { AgentSessionVoiceAdapter } from '@framers/agentos/io/voice-pipeline';

const conversation = agent({ /* model and instructions */ }).session();
const session = await createVoiceSession({
  agent: new AgentSessionVoiceAdapter(conversation),
  transport: { kind: 'livekit', room: ctx.room },
  stt: ['deepgram-streaming'],
  tts: ['elevenlabs-streaming-tts'],
});
session.once('close', () => { void conversation.close(); });
await session.say('How can I help?');
```

The native LiveKit peer is required only for the LiveKit transport. Give `participant` to link a specific identity, or `closeOnDisconnect: false` to keep the transport open for a participant rejoining under the same identity. Set `playout: 'participant'` when the linked client handles playback receipts on the room's `agentos.voice` topic. The session waits for both the native queue and the linked client's receipt.

## Browser, phone and CLI connections

- Pass `{ kind: 'websocket', socket }` for the server's accepted browser WebSocket. The default wire input is 16 kHz mono Float32 PCM. Use `config.inboundEncoding: 'linear16'` for signed 16-bit PCM input. A host with an existing WebRTC signaling flow can pass `{ kind: 'webrtc', peerConnection }`.
- Pass `{ kind: 'telephony', socket, carrier, authorizeStart }` for a verified carrier media upgrade. Use its `authorizeStart` callback to bind the start message to the already authenticated call. The session can admit the start while speech providers open. Recognition begins when the session is listening. The application owns webhook verification, admissions and carrier call control.
- Pass `{ kind: 'transport', transport }` to supply an `IStreamTransport` from a CLI or other host.

## Browser call client

A LiveKit page uses `createLiveKitVoiceClient(room, options)` from `@framers/agentos/io/voice-pipeline/browser` beside `livekit-client`; a page that talks to a call served by `WebSocketCallServer` uses `VoiceCallClient`, the client half of `agentos.voice.v1`.

```ts
import { Room } from 'livekit-client';
import { createLiveKitVoiceClient } from '@framers/agentos/io/voice-pipeline/browser';

const room = new Room();
await room.connect(url, token);
const voice = createLiveKitVoiceClient(room, {
  onMessage: (message) => render(message),
  // Optional: lines from an on-device recognizer, such as a MoonshineBrowserSTT session.
  transcripts: sttSession,
});
// On leaving:
voice.close();
await room.disconnect();
```

- The agent's audio tracks are attached to the `element` option, or to an audio element the helper adds to the document; `element: false` leaves them to the page. The agent is `agentIdentity` when given, else the remote participant whose `isAgent` is true. Only the agent's streams on the topic are read, and receipts and transcripts go to it alone; while no agent is known, nothing is read or sent.
- In native playout, the transport's default, the agent announces nothing and the helper sends no receipt: the track plays as any LiveKit track does.
- In participant playout (`playout: 'participant'` on the agent's publisher, or the page's `agentos.playout` attribute set to `participant`), the agent announces each chunk on `agentos.voice`. The helper keeps a playout clock: a chunk starts when the one before it ends, or when it is announced if the clock is idle, and its `playback` receipt goes to the agent once its duration plus `playoutDelayMs` (0 by default) has passed. A page cannot see when each chunk of a remote track plays, so the clock is its account, and the agent's playback wait also waits for its own track to drain. A `clear` drops the receipts still owed for its generation, and for any earlier one of the same worker and transport epoch, and is answered with `cleared` at once; an announcement of such a generation read after the clear is never answered.
- Each `transcript` event of `transcripts` that carries an `itemId` goes to the agent as a client line (`toClientTranscriptMessage()`). Messages go to the agent one at a time; an interim line still waiting is replaced by the same line's newer one. A message longer than the 4,096 bytes the agent's transport reads on the topic is reported to `onError` and not sent, since the transport would close on it. Other messages on the topic reach `onMessage`; a failed send, a failed read or a message that is not JSON reaches `onError`.
- `close()` unregisters the topic (the room keeps one handler a topic, so a page makes one helper a room), drops the receipts still owed, stops sending transcripts and detaches the tracks.

A call served by `WebSocketCallServer`:

```ts
import { VoiceCallClient, WebAudioCallAudio } from '@framers/agentos/io/voice-pipeline/browser';

// In the call button's click handler, so the audio context may start.
const context = new AudioContext();
await context.resume();
const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
// The host's API answers the media connection (WebCallConnection): url, callId, token, transportEpoch.
const connection = await (await fetch('/api/calls/connect', { method: 'POST' })).json();

const client = new VoiceCallClient({
  url: connection.url,
  callId: connection.callId,
  credential: { token: connection.token, transportEpoch: connection.transportEpoch },
  audio: new WebAudioCallAudio({ context, stream, captureModuleUrl: '/voice/capture-worklet.js' }),
});
// The page owns the microphone and the context: it lets them go when the call ends or fails to start.
const release = () => { stream.getTracks().forEach((track) => track.stop()); void context.close(); };
client.on('message', (message) => render(message));
client.on('close', ({ code }) => { release(); showEnded(code); });
try { await client.connect(); } catch (error) { release(); throw error; }

muteButton.onclick = () => (client.isMuted ? client.unmute() : client.mute());
hangUpButton.onclick = () => { void client.stop(); };
```

- `connect()` opens the socket with `agentos.voice.v1` as its only subprotocol and nothing in the URL's query, sends the token in the authentication frame, waits for the server's `ready` (at most `connectTimeoutMs`, 10 seconds by default) and then starts the microphone. It rejects when the server closes the socket first, as it does for a refused token.
- The microphone goes up as 16 kHz mono PCM16 in frames of at most the `maxAudioBytes` the `ready` names, each headed by the worker generation, the transport epoch and a sequence from 1. A frame the socket cannot take (more than 256 KiB unsent) is dropped and its sequence spent, so the server counts the gap. `mute()` holds the microphone back, drops what it captures and sends the `mute` control; `unmute()` sends `unmute` and resumes.
- Each agent chunk is played after the ones before it. Its `playback` receipt is sent only once the chunk has played (`agent_audio` fires then), never when it arrives. A `clear` drops every queued and playing sample of the generation it names, is answered with `cleared` (`cleared` fires), and a chunk of that generation that arrives later is dropped unplayed and unacknowledged.
- `sendText(text)` sends what the user typed as `text_input`; it throws a `RangeError` for text `isClientTextInputMessage()` refuses. `stop()` stops the microphone, sends `stop` and resolves when the server has closed the socket, closing it itself after three seconds.
- Other server messages (the session's own) arrive as `message`; `error` reports a failed socket or a server message outside the protocol, after which the client closes the socket.

`WebAudioCallAudio` captures through `AudioWorkletCapture`, so the page serves `dist/io/hearing/capture-worklet.js` from its own origin and passes its URL. Captured audio is converted from the context's rate to 16 kHz by linear interpolation, and each agent chunk to the context's rate, then scheduled as a buffer source; a chunk counts as played when its source has ended. A suspended context plays nothing, so no receipt leaves and the call's playback wait runs out rather than count audio nobody heard: resume the context in the click that starts the call. In Node, or with a device of the host's own, pass `socket` and any `VoiceCallAudio`. `WebSocketCallServer` refuses an upgrade with no `Origin` header and the `ws` package sends none by default, so a Node host sets one the host allows for the call: `socket: (url, protocol) => new WebSocket(url, protocol, { origin: allowedOrigin })`. `WebAudioCallAudio` disconnects its nodes on close but leaves the stream and the context to the page, which stops the stream's tracks and closes the context.

## Provider and turn options

| Setting | Behavior |
| --- | --- |
| `stt`, `tts` | Ordered streaming catalogue or host provider IDs, with an optional `:model` suffix. Explicit local entries follow remote entries. Omitted lists select a platform-local provider for the respective direction. |
| `voice`, `language` | Synthesis voice ID and BCP-47 language. The language is supplied to recognition and synthesis. |
| `turnHandling.turnDetection` | `heuristic` uses speech edges and recognized words. `acoustic` uses silence timing. `stt` follows the recognition provider's speech end. `manual` waits for `commitUserTurn()`. `semantic` uses a configured endpoint detector or the optional pack with `classifyEndpoint`. The session logs a fallback to heuristic detection when no detector can load or the supplied classifier rejects. |
| `turnHandling.endpointing` | Silence bounds for classical endpointing. |
| `turnHandling.interruption` | `soft-fade` by default, or `hard-cut` or `off`. |
| `extensionManager`, `importer`, `logger` | Optional extension registry, module importer and library logger. |

Register a streaming provider with `registerVoiceProvider` to supply a host-specific ID or a local default. The returned function removes the registration for future sessions. On a host without a bundled local streaming provider for a direction, install or register a local provider, or specify an available provider explicitly.

When the configured providers cannot be resolved, selection tries the local default and logs a content-free fallback. An unavailable direction rejects with `VoiceProviderUnavailableError`. An open session can switch to another configured recognition provider. Synthesis may retry on another provider before any audio is emitted. After emitted audio, a failed reply is interrupted and no text from that reply is replayed on the backup.

## Turn and playback controls

- `say(text, { allowInterruptions })` speaks a host prompt while the session is listening and waits for playback to finish or be interrupted. An explicit `false` holds the floor through playback. A failed synthesis rejects the prompt promise.
- `interrupt()` sends the transport's cancel control for active playback.
- `commitUserTurn()` submits the finalized words accumulated for the current turn while the session listens.
- `clearUserTurn()` drops the pending turn. If that speech had paused a reply, playback resumes, and recognition waits for a fresh start when it discarded speech in progress.
- `setAudioEnabled(false)` pauses recognition of transport audio and reports the listening agent as idle. Set it to `true` to accept audio again.
- `close(reason?)` stops the session and releases its transport. Use the session's typed events to track speech, transcripts, conversation items and session errors.

An agent created with `voice: { enabled: true }` can also open this session through `agent.voiceSession({ transport })`. The agent's configured speech IDs, voice, language and turn settings supply defaults. For calls that need scope, budgets and reconnection, configure `voice.session` with a scoped factory and pass a scoped call request to `agent.voiceSession`. See [Voice platform runtime](VOICE_PLATFORM.md).
