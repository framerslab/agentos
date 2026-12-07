# Voice platform runtime

The voice platform module manages a scoped spoken call over the existing voice pipeline. It owns call state, connection intervals, credentials, generations, bounded audio delivery and cleanup. The host supplies authentication, authorized scope, durable stores, provider registrations, reservations and commercial policy. Library availability does not imply a hosted service or a deployed phone offering.

## Entry points

| Import | Use |
| --- | --- |
| `@framers/agentos/io/voice-platform` | Node runtime with scoped session creation, call and credential management, WebSocket admission, and in-memory and SQL stores. |
| `@framers/agentos/io/voice-platform/contracts` | Browser-safe request and event schemas, inferred types, and the OpenAPI builder. |

`VoiceSessionFactory.startSession(request)` prepares one reserved call from its immutable `VoiceAgent` revision and `VoiceScopeContext`. Preparation validates provider manifests and policy and acquires scope and host capacity. It makes no model request. Authenticated transport admission starts the pipeline. Repeated preparation of the same call shares its operation; changing the captured request is refused.

The lightweight `agent()` exposes the scoped factory through `voiceSession()` when constructed with `voice: { enabled: true, session: { factory, agent: revision } }`. Its request has the factory request's `scope`, `funding` and `slot`. The configured revision is supplied internally. For a direct session on a host-supplied transport, see [Voice sessions](VOICE_SESSION.md). Ordinary text methods do not start audio, and the full runtime's voice flag remains deferred. GMI refuses this configured-session option.

The complete factory configuration and lifecycle are exercised in `src/io/voice-platform/__tests__/VoiceSessionFactory.test.ts`. The local and hosted own-endpoint files in `examples/voice-platform/` are integration samples: each exports a `run(options)` function for a host to call. The host passes the voice scope, the endpoint registered for it, the attempt limits, the text, the prompt and the resolver's functions, and the hosted sample also takes a credit store with its hold and the sealing keys with the store of sealed credentials. Each sample builds its endpoint registry from `options.endpoint`, and neither discovers a tenant from environment variables. They are executable CI fixtures: `src/io/voice-platform/__tests__/own-endpoint-examples.test.ts` transpiles each file and calls its `run(options)` with fixture scopes, endpoints and credentials, and `scripts/examples-run-from-clone.test.mjs` checks that their package imports resolve to the build. The [examples guide](../getting-started/EXAMPLES.md#integration-samples) lists what each takes.

## Contracts and authority

Runtime schemas in `src/io/voice-platform/contracts/` are canonical closed v1 objects. TypeScript types are inferred from those schemas. CI regenerates OpenAPI 3.1 and compares it with `docs/api/voice-platform.openapi.json`; hosts compose that document rather than copying voice schemas. Scope is derived by authentication and is never selected by a public request body.

Calls retain their initiating principal, agent revision, provider policy, rate reference and attempt allowance. `CallCredentials` exchanges a proof-bound grant for media and separate control credentials. A media credential is one-use and grants only that call's transport. `WebSocketCallServer` consumes it in the first bounded authentication frame, before audio admission. A credential never grants account administration.

The reference server requires a configured bearer key for its single scope. It requires that key in CI fixtures too, and the caller binds the returned server explicitly. It uses in-memory stores and the WebSocket transport; a durable host supplies SQL stores and its own authenticated routes. Local in-process calls have no HTTP credential requirement.

## Providers and memory

`SpeechProviderResolver.resolveVoicePlan` uses typed registered factories, checks models, revisions, language, rate, codec, voice and closed options, then freezes the selection. Batch capability is not a streaming session. VAD and audio endpoint sessions receive the same sequenced 16 kHz mono PCM as recognition. Their reset, gap and disposal lifetimes belong to the call.

Policy explicitly selects `local`, `hosted` or `provider`, with fallback `none` or `allowlisted`. The hosted factory cannot select legacy environment discovery. Every request, retry and fallback needs a fresh attempt grant. Registered reasoning endpoints declare their protocol, model, cancellation evidence and usage units; hosted connections use checked egress and sealed credential references. Neither an inline URL nor an environment key can override a hosted registration.

Memory adapters require scope and call identity on reads and writes. Conversation memory belongs to one call; cross-call retrieval is not enabled by these entry points. Shared model weights do not share prompts, credentials or inference state.

### Built-in adapters

Import `adaptiveVadSessionAdapter` and `heuristicAudioEndpointAdapter` from `@framers/agentos/io/voice-platform/adapters`, and register the returned descriptors with `SpeechProviderResolver.registerVoiceAdapter()`. Both accept a list of configured call languages and default to `en`.

| Provider ID | Model | Kind | Locality | Network |
| --- | --- | --- | --- | --- |
| `agentos-adaptive-vad` | `adaptive-vad`, revision `v1` | `vad-session` | Local | None |
| `agentos-heuristic-endpoint` | `heuristic-endpoint`, revision `v1` | `audio-endpoint` | Local | None |
| `deepgram-streaming` | Registered recognition model and revision | `streaming-stt` | Remote | Checked WebSocket |
| `deepgram-aura` | Registered synthesis model, revision and voice | `streaming-tts` | Remote | Checked WebSocket |

The adaptive VAD classifies each PCM frame and initializes its noise floor in process. It measures continuous onset on the PCM sample clock, even when frame lengths change. A quiet frame ends an unconfirmed onset even while the smoothed signal is still high. The endpoint uses confirmed edges, final transcripts and a silence timeout. Fencing drops detector state and retires the recognition stream for that generation. A new generation starts with a reset detector and a fresh recognition stream.

The remote descriptors, `deepgramStreamingSttAdapter` and `deepgramAuraStreamingTtsAdapter`, load their provider implementation when selected. Their registration supplies a credential reference, model revision and supported languages. Synthesis registration also supplies voice revisions. For these adapters, set `reasoning.attemptLimits.perAttempt.recognition_audio_ms` or `reasoning.attemptLimits.perAttempt.synthesis_accepted_character`, respectively, and price the corresponding component in the call's credit hold. Recognition meters audio accepted on the wire and synthesis meters accepted characters. The adapters leave the attempt unresolved when supplier termination cannot be confirmed. [Recognition drain](https://developers.deepgram.com/docs/stt-troubleshooting-websocket-data-and-net-errors#closing-the-websocket-connection) · [Synthesis close](https://developers.deepgram.com/docs/tts-ws-close)

The remaining catalogue providers are available through their streaming classes. The managed adapter registry requires explicit registration and stop evidence.

| Provider ID | Managed adapter status |
| --- | --- |
| `elevenlabs-streaming-stt` | Uses chunked HTTP recognition. |
| `elevenlabs-streaming` | The class emits MP3. The call profile requires PCM16. |
| `cartesia-sonic-stream`, `hume-octave-stream` | The classes discard cancelled output locally. Managed calls need confirmation that upstream generation ended. |
| `openai-realtime`, `openai-realtime-transcription` | The classes support socket injection. Their managed adapters need a terminal receipt for all admitted work, including cancelled or committed requests. |

Inside `VoiceAdapterRuntime.run()`, `request.socket(path, protocols)` uses the same one-connection allowance as `request()` and `stream()`. It upgrades the registered HTTP origin to WebSocket and resolves the registered credential through the call scope. The hosted policy requires WSS on port 443 with a public destination, pins the checked address, and disables redirects. The egress policy limits handshake time and incoming message size. Aborting the attempt closes its socket. A supplier stop handshake has up to one second before the connection is terminated.

## Connection and playback

`VoiceCallManager` persists the call timeline and exactly one terminal event. `CallMinuteMeter` reports quantities and contains no price. A transport loss detaches the physical connection; a new authenticated epoch may reattach the same conversation within its bounds. A reconnect creates no fresh attempt allowance, reservation or duration budget. Stale worker, inference or transport generations cannot publish output. `CallTransportBinding`, the call's logical transport, hands the call the client's `mute` and `unmute` controls and its typed text (`text_input`, which the call takes as a user turn, as `LiveKitStreamTransport` sends one for each `lk.chat` text of its linked participant and `WebSocketCallServer` one for each `text_input` frame; the call drops one `isClientTextInputMessage()` refuses and reports it, naming the reason and never the text, as it does without a binding ([WebSocket messages](VOICE_PIPELINE.md#websocket-messages)), and goes on), ends the call on the client's `stop`, and ends it as a transport failure on any other client message.

`WebSocketCallServer` speaks `agentos.voice.v1`. After the authentication frame, at most 16,384 bytes, and the server's `ready`, a client sends its audio as binary frames, each a 12-byte header (the worker generation, the transport epoch and a sequence from 1, as unsigned little-endian 32-bit integers) and up to 3,200 bytes of 16 kHz mono PCM16; `playback` and `cleared` receipts; `control` with `mute`, `unmute` or `stop`; and what its user types, as `{ "type": "text_input", "text": "Book a table." }`. The server hands the call the message's `text` as sent and no other field. A `text_input` frame may take 24,576 bytes, which holds every text `isClientTextInputMessage()` accepts (1 to 4,000 characters, not whitespace alone) as any JSON encoder writes it, six bytes a UTF-16 code unit at most; every other text frame keeps to 4,096 bytes. A frame past its bound, a malformed frame and any other message close the socket, which detaches it from the call as any transport loss does. `text_input` joined `agentos.voice.v1` on 21 October 2026; every message a client could send before keeps its meaning.

The client half of `agentos.voice.v1` is `VoiceCallClient`, in `@framers/agentos/io/voice-pipeline/browser` and the Node entry: it authenticates in its first frame, uploads sequenced PCM16 frames, answers a `playback` receipt only once its audio surface reports the chunk played and a `cleared` receipt once a clear's generation is dropped, and never plays or acknowledges a chunk of a cleared generation. `WebAudioCallAudio` is its page audio; `isPlaybackReceipt()` and `isClearedReceipt()` give the server schema's verdict without zod. See [Browser call client](VOICE_SESSION.md#browser-call-client).

The call profile requires awaited synthesis output. The playback queue counts decoded bytes and duration, including in-flight output, within its configured two-second ceiling. A successful socket send is not playback acknowledgement. Synthesis `flush_complete` does not end speaking until that generation's acknowledged queue drains. Interruption cancels model and tool work, cancels synthesis and clears playback before an old completion can affect the new generation.

`LiveKitStreamTransport` keeps listen-only construction. Speaking construction explicitly supplies its outbound publisher, which owns one track, conversion and acknowledged native cleanup. In native playout, the default, the track acknowledges each chunk by playing it out, so a phone caller bridged by LiveKit SIP or a plain LiveKit page hears the call and a clear needs no answer; participant playout keeps the receipt protocol for a page that asks for it ([Speaking in the room](VOICE_PIPELINE.md#speaking-in-the-room)). Raw PCM16 and declared WAV PCM16 are accepted at the publishing boundary; unsupported compression is refused, not interpreted as samples.

Direct Twilio, Telnyx and Plivo streams can run the call profile with `TelephonyStreamTransport` in carrier mode. An authorized start makes the stream ready. Echoed checkpoints acknowledge its sequenced PCM, and the transport clears pending audio by generation during interruption. See [Carrier protocol profile](TELEPHONY_PROVIDERS.md#carrier-protocol-profile).

## Money and cleanup

The compound credit ledger in the safety runtime owns rate arithmetic, funding-lot allocation, customer and supplier holds, attempts, refunds and final settlement. Hosts provide immutable rates and policy. `ModelAttemptBudget` authorizes individual requests below routing and retry loops. Unknown final usage retains maximum liability until reconciliation; it is not zero usage.

Ending follows the manager's ordered cleanup hooks: stop admission and owned work, cancel synthesis and clear playback, drain permitted final transcripts, close media, confirm stop evidence, persist final quantities, release capacity and settle the reservation. A timeout or expired lease is a request to stop work, not proof that work stopped. Deferred holds remain committed across accounting windows until the required evidence arrives. Deletion records its journal tombstone before it revokes the content key, and a sealed restore reapplies every tombstone before surviving content is readable again.

See [Safety primitives](../safety/SAFETY_PRIMITIVES.md), [Voice pipeline](VOICE_PIPELINE.md), [Speech providers](SPEECH_PROVIDERS.md) and [Telephony providers](TELEPHONY_PROVIDERS.md). Phone carrier adapters retain their explicit compatibility profile and do not establish a production SIP or inbound-number service by themselves.

## Agency text listener

`agency({ voice: { enabled: true } }).listen()` is a loopback JSON-text convenience. Send `{ "text": "hello" }` and receive `{ "text": "reply" }`. It has no STT or TTS. Binary frames receive `{ "error": { "code": "audio_not_supported", "message": "This listener accepts JSON text only. Use VoiceSessionFactory for audio." } }` and close code 1003. A JSON audio envelope is invalid. Use the scoped factory and authenticated call transport for speech.
