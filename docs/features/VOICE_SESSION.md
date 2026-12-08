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
- Pass `{ kind: 'device' }` in Node to talk through the machine's own microphone and speaker ([Command line](#command-line)).

## Command line

A program in Node passes `{ kind: 'device' }` as the transport. The session hears the microphone as 16 kHz mono frames and plays the agent on the speaker, with no browser, no key and no network of its own.

```ts
import { createVoiceSession } from '@framers/agentos/io/voice';

const session = await createVoiceSession({
  agent,
  transport: { kind: 'device' },
  turnHandling: { turnDetection: 'manual' },
});
// The user holds a key or clicks a button to talk:
session.startUserTurn();
// ...and lets go:
session.commitUserTurn();
```

- **Backend.** The default backend is Picovoice's PvRecorder for the microphone and PvSpeaker for the speaker, loaded only for this kind: `npm install @picovoice/pvrecorder-node @picovoice/pvspeaker-node`. Without them `createVoiceSession` rejects with an error naming both. `backend` takes a `NodeAudioBackend` of the program's own instead (`@framers/agentos/io/voice/node`: start and stop capture, play, drain, stop playback, release).
- **Capture.** The default backend reads the recorder one frame at a time and converts it to 16 kHz when the device runs at another rate. Frames are timed as Unix epoch milliseconds from the moment capture started, on the sample count. A read that fails while capture is on (the device lost) ends the capture and frees the device; the transport reports it as `error` and closes, so the session ends rather than listen to nothing.
- **Playback.** The transport keeps the agent's audio in its own queue and writes it to the backend at most `leadMs` (200 by default) ahead of the speaker. While more than `maxQueuedMs` (10,000 by default) waits unwritten, `sendAudio()` waits for the speaker to take some. A write that fails drops the rest of the reply and makes the playout wait reject. It is also reported as `error`, which ends the session, as a lost microphone does, so the program opens another session. A barge-in's `cancel` drops the queue, lets a write already in flight land, then stops the speaker, so nothing of the cancelled reply plays after it; a chunk of the next reply waits for the stop. A `pause` stops writing, so at most `leadMs` more plays, and `resume` writes the rest. The session stays `speaking` until the queue is written and the backend has drained.
- **The default speaker.** It writes into a ten-second buffer, writing again whatever the buffer could not take once it has room, and drains on a playout clock kept from the samples the speaker took and their rate. A block at another rate waits for the audio before it to play, then opens a speaker at its rate. Stopping it releases the device, which drops what it holds, and the next reply opens it again.
- **Manual turns.** `startUserTurn()` opens a user turn: a reply that is speaking or still being prepared is interrupted, what was heard toward the turn is discarded, and the microphone's audio is admitted, with a wake word armed or not. `commitUserTurn()` submits the turn and `clearUserTurn()` discards it.
- **Other messages.** The session's messages for its user (its state, transcripts) are emitted by the transport as `control` events for the program to show.

Push-to-talk on the terminal drives those manual turns from a key:

```ts
import { pushToTalk } from '@framers/agentos/io/voice/node';

const stop = pushToTalk(session, { key: ' ', mode: 'toggle' });
// stop() restores standard input; the session's close calls it too.
```

- **Modes.** `pushToTalk(session, options)` puts standard input in raw mode. In `'toggle'` mode (the default) the first press of `key` (the space bar by default) opens a turn with `startUserTurn()` and the next commits it. In `'hold'` mode the press opens the turn, the keyboard's auto-repeat keeps it open, and the turn is committed once no repeat has come for `releaseMs` (600 by default), since a terminal sends nothing when a key is let go.
- **Other keys.** Escape discards the open turn, or one let go and still waiting for a delayed commit. Several presses in one read each count. Ctrl+C restores the terminal and raises `SIGINT`, or calls `onInterrupt`.
- **Late words.** `commitDelayMs` waits before committing, for a recognizer whose last words arrive after the key is let go.

A wake word gates the microphone instead: pass a `WakeWordProvider` (for example the keyless openWakeWord pack's) as `wake`.

```ts
const session = await createVoiceSession({ agent, transport: { kind: 'device', wake: wakeWordProvider } });
```

- The session hears nothing until the provider detects its word: frames go to `detect()` one at a time, in order, and none reaches the recognizer. A frame that comes while earlier frames wait for the detector goes behind them, so the frames after the word reach the session in order. While about a second of frames waits for a slow detector, newer frames are dropped; when the word's own frame is among those still waiting, frames spoken just after the word can be dropped too, so a slow detector can cut the start of the request.
- The detection opens a user turn (`startUserTurn()`), and the frames that follow reach the session. A word heard while the session is still starting opens the turn once it has started.
- A turn opened by hand (`startUserTurn()`, or a push-to-talk key) is heard without the word, at the session's start or while the transport waits for it: the frames that follow reach the session at once, and the frames still waiting for the detector, heard before the turn opened, are dropped. `NodeAudioDeviceTransport.disarmWake()` opens the microphone this way.
- Once a reply has ended on its own (played out, or ended with nothing to say), the transport waits for the word again, whether the microphone's audio is enabled or not. A reply the user cut leaves the microphone open for the user's turn: one the user's speech cut (a `barge_in` `cancel` with `cause: 'speech'`, including a paused reply cancelled once the user's words came in and a hard cut measured at 0 ms) or one a turn opened by hand cut. A reply cancelled with `cause: 'other'`, by a synthesis failure (also after an interruption that was ignored or resumed from) or by the host's `interrupt()`, is not the user's cut: the transport waits for the word again. `NodeAudioDeviceTransport.armWake()` re-arms it by hand.

A program can also join a LiveKit room as the user, to talk to an agent running there (a LiveKit Agents job, or a session with `{ kind: 'livekit' }`):

```ts
import { connectLiveKitDevice, loadNodeAudioBackend } from '@framers/agentos/io/voice/node';

const device = await connectLiveKitDevice({ url, token, backend: await loadNodeAudioBackend(), agentIdentity: 'agent' });
// ...
await device.close();
```

`connectLiveKitDevice` loads `@livekit/rtc-node` and connects with automatic subscription. It publishes the microphone as the participant's audio track at 16 kHz, captured frame by frame in order. It plays the agent's audio on the speaker one track at a time. A newer track replaces the one before once that one has left the speaker, and what it left queued there is dropped. The agent is `agentIdentity` when given, else a participant of rtc-node's agent kind.
- **Failures.** `onError` hears of a speaker write that failed, of a lost microphone, and of a microphone frame the room's audio source refused. After a failed write that track stops and the agent's next track plays. A lost microphone or a refused frame closes the device; a frame refused because the device is already closing is not reported.
- **Leaving.** `close()` ends the track reader, frees the devices, closes the published track and then its source, and leaves the room, and every caller waits for that one teardown. A microphone still starting is freed once its start has settled, so a backend whose release does not cancel a start leaves no microphone open. The room disconnecting (the server removed the participant, or the connection was lost) runs the same teardown. A refused connection, a refused publication, or a disconnect or lost microphone while the device joins does the same before the join rejects.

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
| `call`, `capabilities` | The phone call the session carries and the capability packs it loads ([Phone capabilities](#phone-capabilities)). |

Register a streaming provider with `registerVoiceProvider` to supply a host-specific ID or a local default. The returned function removes the registration for future sessions. On a host without a bundled local streaming provider for a direction, install or register a local provider, or specify an available provider explicitly.

When the configured providers cannot be resolved, selection tries the local default and logs a content-free fallback. An unavailable direction rejects with `VoiceProviderUnavailableError`. An open session can switch to another configured recognition provider. Synthesis may retry on another provider before any audio is emitted. After emitted audio, a failed reply is interrupted and no text from that reply is replayed on the backup.

## Turn and playback controls

- `say(text, { allowInterruptions })` speaks a host prompt while the session is listening and waits for playback to finish or be interrupted. An explicit `false` holds the floor through playback. A failed synthesis rejects the prompt promise.
- `interrupt()` sends the transport's cancel control for active playback, a prompt that holds the floor included. A reply still being prepared is abandoned before it speaks, and the session listens again: its agent request is aborted when the agent supports `abort()`. A prompt that holds the floor is left as it is while it is still being prepared.
- `commitUserTurn()` submits the finalized words accumulated for the current turn while the session listens.
- `clearUserTurn()` drops the pending turn. If that speech had paused a reply, playback resumes, and recognition waits for a fresh start when it discarded speech in progress.
- `setAudioEnabled(false)` pauses recognition of transport audio and reports the listening agent as idle. Set it to `true` to accept audio again.
- `captureTurns(onTurn)` hands the session's user turns to one owner, as an IVR menu gathering keys or a spoken PIN does. Until the returned capture's `release()`, each turn the endpoint detector completes and each typed text goes to `onTurn` as a `CapturedTurn` (`transcript`, `confidence`, `durationMs`, `reason`, `source`, and `language` when the transcriber named one), and never to the agent or the conversation. `turn_complete` and `user_input_transcribed` are still emitted. A reply the agent is preparing or speaking is cut as the capture begins; a `say()` prompt is not. A second owner, or a capture on a session that is closed or, under a call profile, still starting, throws. `release()` gives the turns back and drops what was heard toward a turn not yet complete, so a final that comes late for it does not reach the agent where the session can tell it from new speech (below): with a transcriber that reports speech edges, recognition waits for the next speech start, speech over a prompt that was held back while its floor was decided is not replayed, and a prompt that speech paused goes on, as after `clearUserTurn()`. A recognition failover (`reportRecognitionFailover()`) ends that wait: the backup reports speech edges of its own or none. Typed text goes to the owner that held the turns as the text was admitted, or that captures them while it waits (behind other messages, or for a cut reply to unwind): a capture released meanwhile gets nothing, and the text does not reach the agent. A final is told from new speech by an item the transcriber named for that speech while the capture held it (in a speech edge or a transcript), or by the speech start that new speech brings: with a transcriber that reports neither, or that names an item first in the late final itself, a final that comes late for speech said during the capture, after the next audio frame, is taken as new speech. An owner that releases while it is handed a turn keeps that turn from the agent too. A throw in `onTurn`, or the rejection of an async `onTurn`, is reported as `'error'` and a recoverable `session_error`, which carry the thrown value as it is; with no `'error'` listener, the console warning names its type alone. A session started with a call profile (`startSession(transport, agent, { callProfile })`) captures its turns the same way, and moves its recognition to a new turn after each captured turn and at the release, or, for a release while the call prepares or speaks a reply or a prompt or resets its input after one has played, once it listens again; a reply whose turn is still changing its generation as the capture begins is cut once the change completes, before the agent is asked, and a cut whose fence fails fails the call (`provider_failure`). The move to a new turn drops the language a final of the turn it leaves gave.
- `close(reason?)` stops the session and releases its transport. Use the session's typed events to track speech, transcripts, conversation items and session errors.
- `state` is the pipeline's state of the moment, and `userState` what the user is doing (`listening`, `speaking` or `away`), as the last `user_state_changed` reported it.

An agent created with `voice: { enabled: true }` can also open this session through `agent.voiceSession({ transport })`. The agent's configured speech IDs, voice, language and turn settings supply defaults. For calls that need scope, budgets and reconnection, configure `voice.session` with a scoped factory and pass a scoped call request to `agent.voiceSession`. See [Voice platform runtime](VOICE_PLATFORM.md).

## Phone capabilities

A session that carries a phone call gives the call's capabilities (call transfer, hold, voicemail, recording) through `capability(name)`. Name the call as the host's `CallManager` holds it, and the packs to use:

```ts
import { createVoiceSession } from '@framers/agentos/io/voice';

const session = await createVoiceSession({
  agent, transport: { kind: 'livekit', room: ctx.room },
  call: { manager, callId },
  capabilities: ['call-hold', '@example/call-recording'],
  extensionManager,
});
const hold = await session.capability('call-hold');
```

- While it is open, the session is the call's media path (`CallManager.attachCallMedia`): its `kind` is `livekit` for a `livekit` transport and `carrier-stream` for a `telephony` one, its `handle` is the session's transport, and its participant identity is the SIP participant the LiveKit transport linked. A capability speaks through the session's `say()`, so a line is refused while the session is not listening and joins the call's transcript once played, and it hears the caller's keys from the session's transport. Its `onInboundAudio` hears the caller's audio, each frame the transport delivers, on the session's timeline ([Audio taps](VOICE_PIPELINE.md#audio-taps)); its `onOutboundAudio` is refused with `capability_unavailable`, since the session plays its replies with no acknowledgement per chunk and so cannot say which of the agent's audio was heard. A session on another transport, a host `transport` among them, is attached when `call.media` names its kind. Closing the session detaches it, and the call is a `webhook` call again.
- `capabilities` lists packs by package name, or by capability name for its curated package (`call-hold` is `@framers/agentos-ext-call-hold`). They load through `extensionManager` on the first `capability()` call, one at a time and once each, never while the session opens. A pack that does not load is logged with its package name and skipped. With no `extensionManager` given, the session makes one for the packs and shuts it down once the session has closed and the call has ended (a capability made from its packs is the call's until then), after a load still under way; a host's own manager is left to the host.
- Each `capability(name)` registers the call capabilities the extension manager holds active, the host's own packs included, then returns `CallManager.useCapability(callId, name)`: the capability is created on its first use and kept for the call. It rejects with `CallCapabilityUnavailableError` (`code: 'capability_unavailable'`): `reason: 'not-installed'` when no installed pack offers it, naming the listed package for it (the one whose name ends with the capability's) when that package did not load; `unsupported-provider` or `unsupported-transport` when its pack does not work with the call; `unsupported-transport` on a session with no `call`. It rejects once the session is closed, a session that closes while the capability is created included (the call keeps the capability), or when the call is not live.

See [Call control and phone capability packs](TELEPHONY_PROVIDERS.md#call-control-and-phone-capability-packs) for the context a capability is given and how a pack is written.
