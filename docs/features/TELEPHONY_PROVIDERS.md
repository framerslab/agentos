# Telephony Providers

The original examples below describe the legacy compatibility profile. For live-carrier construction, authentication, controls and durable callbacks, use the Carrier protocol profile and Callback identity and persistence sections on this page. Internal call ids in legacy examples are not authentication credentials.

The telephony layer connects AgentOS to phone calls. A provider places and ends calls through its REST API and verifies and parses its webhooks; [`CallManager`](https://github.com/framerslab/agentos/blob/master/src/io/channels/telephony/CallManager.ts) tracks each call's state; [`TelephonyStreamTransport`](https://github.com/framerslab/agentos/blob/master/src/io/channels/telephony/TelephonyStreamTransport.ts) carries a call's audio over the provider's WebSocket media stream, decoding caller audio to Float32 frames for VAD and STT and encoding outbound TTS audio to 8 kHz mu-law.

Three providers ship in [`src/io/channels/telephony/providers/`](https://github.com/framerslab/agentos/tree/master/src/io/channels/telephony/providers): **Twilio**, **Telnyx** and **Plivo**. Each implements [`IVoiceCallProvider`](https://github.com/framerslab/agentos/blob/master/src/io/channels/telephony/IVoiceCallProvider.ts). The package root and `@framers/agentos/io/channels/telephony` export them with `CallManager`, the transport, the media stream parsers and the XML helpers. A mock provider in the same folder backs the tests and is not exported.

---

## Table of Contents

1. [Overview](#overview)
2. [Provider Setup](#provider-setup)
   - [Twilio](#twilio)
   - [Telnyx](#telnyx)
   - [Plivo](#plivo)
3. [Placing a call](#placing-a-call)
4. [Call Modes](#call-modes)
5. [Webhook Configuration](#webhook-configuration)
6. [Inbound calls](#inbound-calls)
7. [DTMF Handling](#dtmf-handling)
8. [Media Stream Flow](#media-stream-flow)
9. [CallManager configuration](#callmanager-configuration)
10. [Wunderland CLI flags](#wunderland-cli-flags)
11. [Carrier protocol profile](#carrier-protocol-profile)
12. [Callback identity and persistence](#callback-identity-and-persistence)
13. [Host manager binding](#host-manager-binding)
14. [Speech XML compatibility](#speech-xml-compatibility)

---

## Overview

| Layer | Purpose |
|---|---|
| [`IVoiceCallProvider`](https://github.com/framerslab/agentos/blob/master/src/io/channels/telephony/IVoiceCallProvider.ts) | Places and hangs up calls, verifies webhooks, parses webhook events, and (optional `onCallAnswered`, `answerCall`) sets up a call when it is answered and answers an inbound call |
| [`CallManager`](https://github.com/framerslab/agentos/blob/master/src/io/channels/telephony/CallManager.ts) | Registers providers, places calls, tracks each call's state, emits call events |
| [`TelephonyStreamTransport`](https://github.com/framerslab/agentos/blob/master/src/io/channels/telephony/TelephonyStreamTransport.ts) | Bridges a provider's WebSocket media stream to the voice pipeline |
| [`MediaStreamParser`](https://github.com/framerslab/agentos/blob/master/src/io/channels/telephony/MediaStreamParser.ts) (per provider) | Normalises provider-specific WebSocket frames |

---

## Provider Setup

The providers read no environment variables: the host passes each credential to the constructor. The variable names below are the ones the examples use.

### Twilio

1. Create a Twilio account and note the **Account SID** and **Auth Token** from the Console.
2. Buy or port a phone number with *Voice* capability.

```typescript
import { TwilioVoiceProvider } from '@framers/agentos';

const provider = new TwilioVoiceProvider({
  accountSid: process.env.TWILIO_ACCOUNT_SID!,
  authToken: process.env.TWILIO_AUTH_TOKEN!,
});
```

### Telnyx

1. Create a Telnyx account and generate an **API key** (Mission Control Portal → Auth → API Keys).
2. Buy a phone number and assign it to a TeXML or Call Control application; its id is the `connectionId`.
3. Copy the account's Ed25519 **public key** for webhook verification. Without it the provider refuses every webhook.

```typescript
import { TelnyxVoiceProvider } from '@framers/agentos';

const provider = new TelnyxVoiceProvider({
  apiKey: process.env.TELNYX_API_KEY!,
  connectionId: process.env.TELNYX_CONNECTION_ID!,
  publicKey: process.env.TELNYX_PUBLIC_KEY!, // without publicKey, verifyWebhook() refuses every webhook
});
```

### Plivo

1. Create a Plivo account and note the **Auth ID** and **Auth Token** from the Console.
2. Buy or rent a phone number with *Voice* capability.

```typescript
import { PlivoVoiceProvider } from '@framers/agentos';

const provider = new PlivoVoiceProvider({
  authId: process.env.PLIVO_AUTH_ID!,
  authToken: process.env.PLIVO_AUTH_TOKEN!,
});
```

No provider takes a caller number. The number a call is placed from comes from the `CallManager` configuration (`provider.config.fromNumber`) or from the call itself.

---

## Placing a call

```typescript
import { CallManager, TwilioVoiceProvider } from '@framers/agentos';

const manager = new CallManager({
  provider: {
    provider: 'twilio',
    config: {
      accountSid: process.env.TWILIO_ACCOUNT_SID!,
      authToken: process.env.TWILIO_AUTH_TOKEN!,
      fromNumber: '+15551234567',
    },
  },
  webhookBaseUrl: 'https://your-domain.com',
  streaming: { enabled: true, wsPath: '/voice/media-stream' },
});
manager.registerProvider(
  new TwilioVoiceProvider({
    accountSid: process.env.TWILIO_ACCOUNT_SID!,
    authToken: process.env.TWILIO_AUTH_TOKEN!,
  }),
);

const call = await manager.initiateCall({ toNumber: '+15550001234', mode: 'conversation' });
console.log(call.callId, call.state); // 'failed' or 'error', with call.errorMessage, when the call was not placed
```

`initiateCall()` uses the provider registered under the configured name (or `providerName`), the configured `fromNumber` unless the call names one, and the configured `defaultMode` (`'conversation'` when unset) unless the call names one. A provider that refuses the call leaves the record in the `failed` state, and one that throws leaves it in the `error` state; both emit `call:error`.

---

## Call Modes

A call record carries one of two modes:

| Mode | Meaning |
|---|---|
| `conversation` | Full duplex: caller audio to STT, the agent's reply to TTS, over a media stream |
| `notify` | Speak a message and hang up |

The legacy profile leaves stream setup to the host. When dialing, each provider sends its API the destination, the caller number and the webhook URL (Twilio also the status callback URL); the mode, the message, the TTS voice and, in the legacy profile, the media stream URL are not sent. Only a carrier-profile Telnyx provider acts on the mode, once the call is answered (below). Carrier mode sends Telnyx's configured media URL with a PCMU stream (`stream_codec`) and explicit bidirectional RTP PCMU settings and sends Plivo ring/hangup status callbacks: Plivo receives the status callback URL as its ring and hangup URLs. Mode still does not create the host's answer route or a synthesis loop. Use the [Carrier protocol profile](#carrier-protocol-profile) section for live-carrier setup. When a Twilio or Plivo call connects, the provider requests the webhook URL, and the host's route answers with the XML for the mode, built with the helpers in [`twiml.ts`](https://github.com/framerslab/agentos/blob/master/src/io/channels/telephony/twiml.ts):

```typescript
import { twilioConversationTwiml, twilioNotifyTwiml } from '@framers/agentos';

// conversation: open a media stream back to your server
const streamXml = twilioConversationTwiml('wss://your-domain.com/voice/media-stream', call.callId);

// notify: speak and hang up
const notifyXml = twilioNotifyTwiml('Your order has shipped.');
```

`plivoStreamXml(streamUrl)` and `plivoNotifyXml(text, voice?)` build the same two answers for Plivo.

A Telnyx call goes through Telnyx's Call Control API, which posts the call's events (`call.initiated`, `call.answered`, `call.hangup` and the others) to the webhook URL and takes [commands](https://developers.telnyx.com/docs/voice/programmable-voice/voice-api-fundamentals) that control the call. With a provider constructed with `protocol: 'carrier'`, AgentOS sets up an outbound call when it is answered. The dial request carries the media stream URL, so a conversation call's stream starts without a command. When the `call.answered` webhook first moves a notify call to `answered` (through `processWebhook`, or `processWebhookDurable` once the event commits), `CallManager` calls the provider's `onCallAnswered`, which speaks the message passed to `initiateCall` with Telnyx's [`speak`](https://developers.telnyx.com/api-reference/call-commands/speak-text) command: voice `tts.voice` (`female` when unset), language `en-US`, and a `command_id` named after the call, so Telnyx ignores the command if it is sent again for that call. A retried webhook sends nothing more. The manager does not wait for the command: a refused one is written to the console. The `speak` also carries a `client_state` tag, which Telnyx sends back on the call's later webhooks. When the command's `call.speak.ended` webhook arrives with that tag and `status: completed`, the provider reports a `notify-message-spoken` event. The manager ends the call as `hangup-bot` and sends Telnyx's [`hangup`](https://developers.telnyx.com/api-reference/call-commands/hangup-call) command. A message cut short (`call_hangup`, `cancelled_amd`) or the end of a `speak` the host sent does not initiate a hangup. See [durable callbacks](#callback-identity-and-persistence) for how redelivery retries the command. Telnyx reports the end of a `speak` without its `command_id`, so the tag the end is matched by is the call's `client_state`: a host that sends its own `speak`, or sets the call's `client_state`, on a carrier-profile notify call before the message has ended can have the call hung up early or not at all. An inbound call is answered by `manager.answerInboundCall(callId)` once the host has admitted it ([Inbound calls](#inbound-calls)): the provider sends Telnyx's [`answer`](https://developers.telnyx.com/api-reference/call-commands/answer-call) command with a `command_id` named after the call and, when `streaming.enabled` is set, the media stream URL, the PCMU stream and the bidirectional PCMU settings the dial request carries, so the stream starts with the answer and no [`streaming_start`](https://developers.telnyx.com/api-reference/call-commands/streaming-start) is needed. The `call.answered` webhook that follows moves the call to `listening`.

In the legacy profile AgentOS sends no command when a Telnyx call connects. For a conversation, the host starts the media stream after `call.answered` with `streaming_start`. For a notify call, it speaks the message with `TelnyxVoiceProvider.playTts({ providerCallId, text, voice })`, which sends the `speak` command (voice `female` unless one is given, language `en-US`) and does not hang up. `telnyxStreamXml(streamUrl)` returns `<Response><Stream url="…" /></Response>`, and there is no Telnyx notify helper.

---

## Webhook Configuration

`CallManager` gives each call two URLs under `webhookBaseUrl` (`http://localhost:3000` when unset):

```
<webhookBaseUrl>/voice/webhook/<provider>   Twilio and Plivo request it when the call connects (answer URL); Telnyx posts the call's events to it
<webhookBaseUrl>/voice/status/<provider>    status callback (sent to Twilio, and to Plivo in the carrier profile)
```

The host serves those routes on its own HTTP server. A status or event webhook goes to `manager.processWebhook(providerName, { method, url, headers, body })`, which verifies it, parses its events and applies them to the call they name. AgentOS ships no webhook server.

### Signature verification

All three providers sign their webhook payloads:

| Provider | Algorithm | Headers |
|---|---|---|
| Twilio | HMAC-SHA1 over the URL and the form params sorted by key | `x-twilio-signature` |
| Telnyx | Ed25519 over the timestamp and the raw body; a timestamp more than 300 seconds old is rejected | `telnyx-signature-ed25519`, `telnyx-timestamp` |
| Plivo | HMAC-SHA256 (V3) over the URL, its query, the sorted form params and the nonce | `x-plivo-signature-v3` or `x-plivo-signature-ma-v3`, `x-plivo-signature-v3-nonce` |

`CallManager.processWebhook()` verifies before parsing: it calls the provider's `verifyWebhook()` before it parses any event, and drops a webhook that fails. A Telnyx provider without `publicKey` refuses every webhook, in the legacy and carrier profiles alike. For local development without a key, construct it with `allowUnverifiedWebhooks: true`: it then accepts every webhook unverified, so anyone who can reach the webhook URL can post call events to `CallManager`, and it logs one warning, to the `logger` it is given or else through `createLogger` from `@framers/agentos/logging`; when that write fails, the warning goes to the console instead. Whether it accepts webhooks unverified is decided when it is constructed: setting the flag, or removing `publicKey`, on its config object afterwards does not open the webhook. With `publicKey` set, the key is checked whatever the flag says. `webhookToleranceSec` (300 by default, 0 turns it off) sets the timestamp window. Use `processWebhookDurable` and a persisted admitted call for restart-safe processing ([Callback identity and persistence](#callback-identity-and-persistence)). Authentication, call admission and callback retention remain host responsibilities.

### Provider console settings

With `webhookBaseUrl` set to `https://your-domain.com`:

**Twilio**: phone number → Voice Configuration: "A call comes in" → `https://your-domain.com/voice/webhook/twilio`; "Call Status Changes" → `https://your-domain.com/voice/status/twilio`.

**Telnyx**: the application's webhook URL → `https://your-domain.com/voice/webhook/telnyx`.

**Plivo**: the application's "Answer URL" → `https://your-domain.com/voice/webhook/plivo`; "Hangup URL" → `https://your-domain.com/voice/status/plivo`.

---

## Inbound calls

`processWebhook()` applies events only to calls the manager knows; an event for an unknown call is logged and dropped. For an inbound call, the host's answer route registers the call first:

```typescript
const record = manager.handleInboundCall({
  providerCallId: 'CA123',          // the provider's call id from the webhook
  provider: 'twilio',
  fromNumber: '+15550001111',
  toNumber: '+15551234567',
});
// null: the inbound policy refused the caller
```

`inboundPolicy` decides: `'disabled'` (the default) refuses every call, `'allowlist'` accepts the numbers in `allowedNumbers`, and `'pairing'` and `'open'` accept every number. An accepted call starts in the `ringing` state in `conversation` mode and emits `call:ringing`.

A Twilio or Plivo call is answered by the XML the answer route returns. A Telnyx call is answered by a command: with a provider constructed with `protocol: 'carrier'`, the route answers the admitted call after registering it (and, for `processWebhookDurable`, persisting it):

```typescript
if (record) {
  await manager.persistCall(record.callId, store);                    // for processWebhookDurable
  await manager.processWebhookDurable('telnyx', webhookContext, store);
  await manager.answerInboundCall(record.callId);                     // Telnyx `answer`, with the media stream when streaming is enabled
}
```

`answerInboundCall` waits for the command and rejects when Telnyx refuses it, or when the manager holds no inbound call with that id. A call that is no longer ringing is not answered again. On Twilio and Plivo, and with a legacy-profile Telnyx provider, it sends nothing: the legacy host answers with `answer` and starts the stream with `streaming_start` itself.

---

## DTMF Handling

Key presses reach `CallManager` as `call-dtmf` webhook events (Twilio `<Gather>`, Telnyx call events, Plivo `<GetDigits>`) and come out as `call:dtmf`:

```typescript
manager.on((event) => {
  if (event.type === 'call:dtmf') {
    const { digit, durationMs } = event.data as { digit: string; durationMs?: number };
    console.log(`Caller pressed: ${digit}`);
  }
});
```

A DTMF event does not change call state. All three carrier-profile parsers emit stream DTMF. Legacy parsers retain their earlier behavior: the Twilio parser reports key presses in both profiles, and the Telnyx and Plivo parsers report them only when constructed with `{ protocol: 'carrier' }`. On a media stream, [`TelephonyStreamTransport`](https://github.com/framerslab/agentos/blob/master/src/io/channels/telephony/TelephonyStreamTransport.ts) also emits `dtmf` for each key press its parser reports, with `durationMs` when the message carries a duration. Choose either the authenticated stream or verified webhook path for each IVR action so a physical key press is not handled twice across delivery channels. A duration absent from the carrier message remains absent, and the Telnyx and Plivo webhooks carry no duration.

```typescript
transport.on('dtmf', ({ digit, durationMs }) => {
  // a key press during a Twilio media stream
});
```

---

## Media Stream Flow

The following diagram shows the path of inbound audio (phone → pipeline) and
outbound TTS audio (pipeline → phone) for a `conversation` mode call.

```mermaid
flowchart TD
    Phone["Phone Network"]:::input
    Provider["Provider WebSocket<br/><i>Twilio · Telnyx · Plivo</i>"]:::external
    Parser["MediaStreamParser<br/><i>parseIncoming() · formatOutgoing()</i>"]:::process
    Transport["TelephonyStreamTransport<br/><i>audio · dtmf · close events</i>"]:::process
    STT["STT / VAD pipeline"]:::data
    DTMF["DTMF handler"]:::data
    TTS["TTS pipeline"]:::data

    Phone -->|mu-law 8kHz PCM, WebSocket frames| Provider
    Provider -->|raw Buffer / JSON string| Parser
    Parser -->|MediaStreamIncoming| Transport
    Transport -->|"'audio' → Float32Array"| STT
    Transport -->|"'dtmf' → { digit, ms }"| DTMF
    TTS -->|"sendAudio(EncodedAudioChunk)"| Transport
    Transport -.->|formatted outbound| Parser

    classDef input fill:#cffafe,stroke:#0891b2,color:#0e7490
    classDef external fill:#f3e8ff,stroke:#8b5cf6,color:#5b21b6
    classDef process fill:#eef2ff,stroke:#6366f1,color:#3730a3
    classDef data fill:#fef3c7,stroke:#f59e0b,color:#92400e
```

**Inbound path (phone → pipeline)**

1. Provider delivers a WebSocket frame (JSON string or binary Buffer).
2. `MediaStreamParser.parseIncoming()` normalises it to a [`MediaStreamIncoming`](https://github.com/framerslab/agentos/blob/master/src/io/channels/telephony/MediaStreamParser.ts)
   discriminated union (`start | audio | dtmf | stop | mark`).
3. `audio` events: mu-law 8 kHz → Int16 PCM → resampled to the transport's `outputSampleRate` (16 kHz unless the constructor's config sets another) → Float32.
4. The [`AudioFrame`](https://github.com/framerslab/agentos/blob/master/src/io/voice-pipeline/types.ts) is emitted from the transport for VAD / STT consumption.

**Outbound path (pipeline → phone)**

1. TTS pipeline produces an [`EncodedAudioChunk`](https://github.com/framerslab/agentos/blob/master/src/io/voice-pipeline/types.ts) (PCM Int16 at pipeline sample rate).
2. `TelephonyStreamTransport.sendAudio()` resamples it to 8 kHz.
3. PCM is mu-law encoded.
4. `MediaStreamParser.formatOutgoing()` wraps it in the provider envelope (e.g., Twilio JSON).
5. The formatted payload is sent over the WebSocket.

---

## CallManager configuration

[`VoiceCallConfig`](https://github.com/framerslab/agentos/blob/master/src/io/channels/telephony/types.ts) is the `CallManager` constructor's argument:

| Field | Type | Used for |
|---|---|---|
| `provider` | `{ provider: 'twilio' \| 'telnyx' \| 'plivo' \| 'mock', config }` | The default provider's name and, in `config.fromNumber`, the default caller number |
| `webhookBaseUrl` | `string` | Base of the webhook, status and media stream URLs (`http://localhost:3000` when unset) |
| `defaultMode` | `'conversation' \| 'notify'` | Mode of a call that names none (`'conversation'` when unset) |
| `inboundPolicy` | `'disabled' \| 'allowlist' \| 'pairing' \| 'open'` | `handleInboundCall()` (see [Inbound calls](#inbound-calls)) |
| `allowedNumbers` | `string[]` | The `'allowlist'` policy |
| `streaming.enabled`, `streaming.wsPath` | `boolean`, `string` | With `streaming.enabled` true, each call is passed a media stream URL: `webhookBaseUrl` with `http` replaced by `ws`, plus `wsPath` (`/voice/media-stream` by default). `wsPath` alone passes none. In the legacy profile no provider sends it; a Telnyx provider constructed with `protocol: 'carrier'` sends it as `stream_url` when dialing and when `answerInboundCall` answers an inbound call |
| `eventHandling` | `'legacy' \| 'carrier'` | `'carrier'` makes `processWebhook()` and `processNormalizedEvent()` apply each event through the carrier transitions in process, with no restart durability (see [Callback identity and persistence](#callback-identity-and-persistence)); omitted or `'legacy'` keeps the original handling. `processWebhookDurable()` uses the carrier transitions whatever this field says |
| `tts.voice` | `string` | The voice a carrier-profile Telnyx provider speaks a notify call's message with; Twilio and Plivo do not send it |

`tts.provider`, `tts.speed`, `tts.options`, `stt` and `maxDurationSeconds` are part of the type and are not read.

---

## Wunderland CLI flags

The [`wunderland`](https://wunderland.sh) CLI (`npm install -g @framers/wunderland`) starts a local voice WebSocket server from `wunderland chat`:

| Flag | Type | Description |
|---|---|---|
| `--voice` | boolean | Start the local voice pipeline WebSocket server |
| `--voice-stt=<id>` | string | STT provider (e.g. `deepgram`, `whisper-chunked`) |
| `--voice-tts=<id>` | string | TTS provider (e.g. `openai`, `elevenlabs`) |
| `--voice-endpointing=<strategy>` | string | `acoustic`, `heuristic` or `semantic` |
| `--voice-diarization` | boolean | Speaker diarization |
| `--voice-barge-in=<mode>` | string | `hard-cut`, `soft-fade` or `disabled` |
| `--voice-port=<n>` | number | WebSocket server port (`0` = OS-assigned) |

`wunderland chat` also accepts `--telephony-provider`, `--telephony-webhook-port`, `--telephony-webhook-host` and `--telephony-webhook-path`, parses them and does not use them: no telephony webhook server starts.

---

## Carrier protocol profile

The media parsers, stream XML helpers and stream transport have an explicit `protocol: 'carrier'` option. It selects the documented Twilio, Telnyx and Plivo media messages. Omission, or `protocol: 'legacy'`, preserves the earlier compatibility behavior. Legacy framing is retained for existing callers; it is not a statement that a live carrier accepts that framing.

Construct a carrier parser and a carrier transport together. Verify the WebSocket upgrade with the carrier's authentication rules before constructing the transport. Supply `authorizeStart` to check the call id and any custom parameters against that authenticated connection. Twilio's stream token is a nested custom Parameter, not a query parameter. The callback must be synchronous and return true only for that call. Do not use the internal call id as a secret or accept arbitrary start metadata as authority.

All three carrier profiles use PCMU at 8 kHz mono. Plivo XML explicitly requests `audio/x-mulaw;rate=8000`; output declares the same content type and numeric sample rate. Telnyx dialing, and answering an inbound call, with a media URL requests the inbound stream as PCMU (`stream_codec`; Telnyx otherwise streams the call's own codec) and bidirectional RTP with PCMU. Incompatible start formats are refused. Input exposes per-track chunk numbers and source timestamps separately from the transport's monotonic relative audio clock; a missing interval emits a gap. Late or duplicate chunks are discarded.

Carrier output accepts raw or WAV-wrapped PCM16 mono at 8, 16, 24 or 48 kHz. Chunks must contain an integral number of 8 kHz destination samples and last 20 ms to two seconds. WAV callers set `container: 'wav'`. MP3, Opus, malformed WAV and inconsistent metadata are rejected before output. Conversion to PCMU happens once. A chunk that carries a `generation` is played one at a time: a second `sendAudio` before the first completes fails explicitly, and so do an older generation and, once a generation was sent, a chunk without one; await `sendAudio` before producing another chunk. A producer that sends no generation may send without waiting, as `VoicePipelineOrchestrator` without a call profile does: each chunk is written in the order sent, followed by its checkpoint, while the chunks before it play, and at most 196608 bytes of PCMU wait unwritten. Either way, a send's completion means the corresponding carrier playback checkpoint returned, not merely that a socket write completed. Interruption clears the carrier queue and rejects every chunk not yet played; the chunks sent after it play. Checkpoints returned after a clear do not count as played. Other pipeline JSON remains local.

The stream adapters are direct-carrier transports. The hosted web-call and room transports have their own authority and generation contracts. A successful fixture does not certify live carrier latency, phone audio quality or SIP behavior. Verify those against the deployment's selected carriers before advertising phone support.

---

## Callback identity and persistence

Provider `protocol: 'carrier'` enables stable callback ids and advertises `webhookIdentity: 'stable-v1'`. A lifecycle fact is identified by provider, account, call and event kind. Repeatable DTMF needs an occurrence id: a provider event id or signed sequence/timestamp, or a distinct `event_key` in each Gather/GetDigits callback URL. If the provider gives no such field, generate that callback occurrence key on the host before issuing the gather operation. Reuse it for retries of that operation and rotate it for the next operation. A missing occurrence id is an error. Retry signature nonces and callback receipt times are not event identities. Choose one DTMF delivery channel for each action.

Use `CallManager.persistCall` to persist admitted call identity before acknowledging callbacks. Use `processWebhookDurable` with an `ITelephonyCallStore` for restart-safe callbacks. It verifies the provider request first and commits call state, aliases and processed event ids together. The PostgreSQL adapter exports `telephonyCallStoreDdl` for the host migration and uses provider-partition locks. Give each carrier account a separate configured storage namespace. The memory adapter is only for a single process and tests. `InMemoryTelephonyCallStore`, `SqlTelephonyCallStore` and `telephonyCallStoreDdl` are imported from `@framers/agentos/io/channels/telephony/TelephonyCallStore`.

A callback arriving before admission is persisted throws `unknown carrier call`; return a retryable response and preserve the callback. Never acknowledge it as processed. A failed signature is refused without touching storage. After commit, a duplicate callback has no second state effect or terminal notification. Event handlers run after commit and are best-effort notifications. External delivery and billing must use durable records and idempotent delivery, not a handler's invocation count. The synchronous legacy API is still available; `eventHandling: 'carrier'` applies repaired in-process transitions but supplies no restart durability by itself.

The manager's own changes to a call it has persisted, or read through `processWebhookDurable`, go to that call's store as well. `hangupCall` commits the `hangup-bot` end and `pendingCarrierHangup: true` together before it asks the carrier to hang up. It emits `call:ended` once, after the first attempt finishes. The carrier is asked even when the initial end fails to commit, and the promise then rejects with the store error.

A refused hangup or failed request rejects `hangupCall` and leaves the command pending. Twilio and carrier-profile Telnyx and Plivo report HTTP statuses outside 2xx as errors. Overlapping attempts on one manager share a request. If a leg binds while a request cancellation is in flight, the original `hangupCall` also waits for the bound leg's hangup and rejects if that command fails. Separate managers may each send the command while it is pending.

A host timer retries a known call with `hangupCall(callId)`. After a restart, use `hangupCall(callId, store)` to load the pending command from the configured provider's partition. If the call belongs to another registered provider, pass its name as the third argument. The store-backed retry rejects for a missing record and returns without sending a request for a stored call whose hangup is no longer pending.

A verified callback such as a redelivered `call.speak.ended` can retry the command on any manager using the same store. `processWebhookDurable` waits for the attempt and rejects when it fails, so the host can return a retryable response. Either carrier acceptance or a verified ending callback for the current call leg clears the pending flag. For durable callbacks this happens in the store transaction. A retry or acknowledgment preserves the `hangup-bot` outcome and emits no additional `call:ended` notification.

`processWebhook` starts the same attempt without waiting and logs failures through the library logger. For calls held only in memory, the flag stays in memory until the carrier accepts the command or the manager shuts down.

`speakText` keeps its synchronous transcript and `speaking` change, and commits them to the store behind the manager's earlier transactions; until one commits them, every later transaction for the call carries them, so a callback's refresh of the manager's record keeps them. When another manager has ended the call in the store meanwhile, the entries still commit to its transcript and the call keeps its stored outcome. A failed commit of speech is written to the console and left to the next transaction. One manager runs its store transactions one at a time, in the order they were requested. A transaction still in flight when the manager is disposed commits without refilling the disposed manager's records, and a hangup that is committing then still asks its carrier.

Plivo's creation response identifies a request, not its call leg. Carrier mode returns `providerRequestId` and a `request:`-prefixed pending identity. A verified callback binds that request to its `CallUUID`. Until binding, speech is refused and hangup uses the Request cancellation endpoint. After binding, operations use the Call endpoint. If a retry targets a leg that binds during request cancellation, the manager waits for cancellation to settle before sending the leg's hangup. A second call leg cannot silently replace the first. This profile supports one destination per creation request.

Retain terminal records and processed ids for the configured callback and accounting recovery horizon. The stores never evict them automatically. A call exceeding 10000 retained event ids fails explicitly instead of forgetting deduplication state. Store admission does not solve an ambiguous outbound dial response after a process crash; the host still needs carrier dispatch reconciliation before retrying such an external operation.

---

## Host manager binding

`bindVoiceProvider(provider, manager)` registers the provider on the supplied manager and returns a `VoiceProviderBinding`. Its `manager` property is the actual host instance, and its stable `toolHandler` proxy uses that instance. `setManager` explicitly rebinds the proxy; it does not dispose the old manager. This contract lets carrier packs expose their manager rather than hide an unreachable private manager or immutable empty handler. Extension descriptor loading must select this typed binding; loading a package alone is not a complete phone server. `bindVoiceProvider` is imported from `@framers/agentos/io/channels/telephony/CallManager`.

The handler's `speakText` retains its transcript/state semantics. Connect the real synthesis and media path to produce audible speech. The host supplies webhook routes, authentication, credentials, persistence and call admission policy.

---

## Speech XML compatibility

Twilio `playTts` escapes text and voice values by default. `speechXml: 'legacy-raw'` preserves raw interpolation only for trusted compatibility integrations that intentionally supply their own markup. It must not receive untrusted text. No speech text or voice can introduce an XML element in the default mode.
