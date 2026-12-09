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
14. [Call control and phone capability packs](#call-control-and-phone-capability-packs)
15. [Speech XML compatibility](#speech-xml-compatibility)
16. [Testing calls](#testing-calls)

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

Twilio ends a call whose stream closes unless the `<Connect>` names an action URL. `twilioConversationTwiml(streamUrl, token, { action })` writes it (`<Connect action="…">`), and Twilio then requests that URL and continues the call with the TwiML it returns, such as a gather or a dial built with the [IVR builders](#ivr-builders-gather-dial-record-and-play).

A Telnyx call goes through Telnyx's Call Control API, which posts the call's events (`call.initiated`, `call.answered`, `call.hangup` and the others) to the webhook URL and takes [commands](https://developers.telnyx.com/docs/voice/programmable-voice/voice-api-fundamentals) that control the call. With a provider constructed with `protocol: 'carrier'`, AgentOS sets up an outbound call when it is answered. The dial request carries the media stream URL, so a conversation call's stream starts without a command. When the `call.answered` webhook first moves a notify call to `answered` (through `processWebhook`, or `processWebhookDurable` once the event commits), `CallManager` calls the provider's `onCallAnswered`, which speaks the message passed to `initiateCall` with Telnyx's [`speak`](https://developers.telnyx.com/api-reference/call-commands/speak-text) command: voice `tts.voice` (`female` when unset), language `en-US`, and a `command_id` named after the call, so Telnyx ignores the command if it is sent again for that call. A retried webhook sends nothing more. The manager does not wait for the command: a refused one is written to the console. The `speak` also carries a `client_state` tag, which Telnyx sends back on the call's later webhooks. When the command's `call.speak.ended` webhook arrives with that tag and `status: completed`, the provider reports a `notify-message-spoken` event. The manager ends the call as `hangup-bot` and sends Telnyx's [`hangup`](https://developers.telnyx.com/api-reference/call-commands/hangup-call) command. A message cut short (`call_hangup`, `cancelled_amd`) or the end of a `speak` the host sent does not initiate a hangup. See [durable callbacks](#callback-identity-and-persistence) for how redelivery retries the command. Telnyx reports the end of a `speak` without its `command_id`, so the tag the end is matched by is the call's `client_state`: a host that sends its own `speak`, or sets the call's `client_state`, on a carrier-profile notify call before the message has ended can have the call hung up early or not at all. An inbound call admitted from its `call.initiated` webhook is answered by the manager, and one the host registered itself by `manager.answerInboundCall(callId)` ([Inbound calls](#inbound-calls)): the provider sends Telnyx's [`answer`](https://developers.telnyx.com/api-reference/call-commands/answer-call) command with a `command_id` named after the call and, when `streaming.enabled` is set, the media stream URL, the PCMU stream and the bidirectional PCMU settings the dial request carries, so the stream starts with the answer and no [`streaming_start`](https://developers.telnyx.com/api-reference/call-commands/streaming-start) is needed. The `call.answered` webhook that follows moves the call to `listening`.

In the legacy profile AgentOS sends no command when a Telnyx call connects. For a conversation, the host starts the media stream after `call.answered` with `streaming_start`. For a notify call, it speaks the message with `TelnyxVoiceProvider.playTts({ providerCallId, text, voice })`, which sends the `speak` command (voice `female` unless one is given, language `en-US`) and does not hang up. `telnyxStreamXml(streamUrl)` returns `<Response><Stream url="…" /></Response>`, and there is no Telnyx notify helper.

### Prompts on a live call

`provider.playTts({ providerCallId, text, voice?, language?, continuationUrl? })` speaks a prompt into a live call with the carrier's own speech, in `language` (BCP-47; the carrier's `en-US` when omitted), and rejects when the carrier refuses the request, in either profile:

| Carrier | Request | After the prompt |
|---|---|---|
| Twilio | updates the call with `<Say language="…">` TwiML | The TwiML replaces the call's running TwiML, a `<Connect><Stream>` included. A `<Redirect>` to `continuationUrl` continues the call; without one, a conversation call the provider dialled continues at its answer URL, which starts its stream again, and any other call (an inbound call included: pass the route's answer URL) ends when the TwiML runs out. The answered status Twilio sends with that request changes nothing on a call already answered |
| Telnyx | the `speak` command with `language` | the call goes on |
| Plivo | the Speak API with `language` | the call goes on |

On a call whose media stream carries the conversation, speak through the voice session instead, so the prompt streams like any other reply.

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

`CallManager.processWebhook()` verifies the signature before applying any event. Telnyx's legacy and carrier profiles require `publicKey` by default. For local development, `allowUnverifiedWebhooks: true` permits other events without a key and writes a warning through the supplied `logger` or the library logger, with the console as a fallback. The provider fixes that opt-in at construction. A `call.gather.ended` webhook always requires a valid signature. With `publicKey` set, signature verification applies to every webhook. `webhookToleranceSec` defaults to 300 seconds. Set it to zero to disable the timestamp window. Use `processWebhookDurable` and a persisted admitted call for restart-safe processing ([Callback identity and persistence](#callback-identity-and-persistence)). The host configures authentication, call admission and callback retention.

### Provider console settings

With `webhookBaseUrl` set to `https://your-domain.com`:

**Twilio**: phone number → Voice Configuration: "A call comes in" → `https://your-domain.com/voice/webhook/twilio`; "Call Status Changes" → `https://your-domain.com/voice/status/twilio`.

**Telnyx**: the application's webhook URL → `https://your-domain.com/voice/webhook/telnyx`.

**Plivo**: the application's "Answer URL" → `https://your-domain.com/voice/webhook/plivo`; "Hangup URL" → `https://your-domain.com/voice/status/plivo`.

---

## Inbound calls

A call to one of the host's numbers arrives as a webhook: Twilio's voice request (`Direction=inbound`, `CallStatus=ringing`), Telnyx's `call.initiated` (`direction: incoming`) and Plivo's answer request (`Direction=inbound`). Each provider parses it to a `call-incoming` event with the caller's and the called numbers in E.164 (Plivo writes numbers without the `+`; the provider adds it). `CallManager` decides the caller under the inbound policy only after the webhook's signature has been verified; a request that fails verification changes nothing. The host route makes one call and returns what the decision says:

```typescript
// Twilio or Plivo answer route (carrier profile, durable store)
const { accepted, inbound } = await manager.processWebhookDurable('twilio', webhookContext, store);
if (!accepted) return reply.status(403).send();
if (inbound?.answerXml) return reply.type('text/xml').send(inbound.answerXml);
return reply.status(200).send();

// In process, without a store
const pending = manager.processWebhook('plivo', webhookContext).inbound;
const decision = pending && await pending;
```

| Carrier | Admitted caller | Refused caller |
|---|---|---|
| Twilio | `answerXml`: `<Connect><Stream>` to the media stream URL (the stream token as a custom parameter in the carrier profile) | `answerXml`: `<Reject/>` |
| Plivo | `answerXml`: a bidirectional `<Stream>` (PCMU at 8 kHz in the carrier profile) | `answerXml`: `<Hangup reason="rejected"/>` |
| Telnyx (carrier profile) | the [`answer`](https://developers.telnyx.com/api-reference/call-commands/answer-call) command, sent before the decision resolves, with the stream settings when `streaming.enabled` is set | the [`reject`](https://developers.telnyx.com/api-reference/call-commands/reject-a-call) command with `cause: CALL_REJECTED` (SIP 603) |

Without `streaming.enabled` an admitted Twilio or Plivo call gets no `answerXml`, and the route returns its own document. A legacy-profile Telnyx provider sends neither command: its host answers or rejects the call.

An admitted caller gets a record in the `ringing` state, `conversation` mode, `direction: 'inbound'`, with `admission` saying why it was admitted, and the manager emits `call:ringing`. A Twilio or Plivo call is answered by the document the route returns, so when the decision carries `answerXml` the call moves on to `answered` and `listening` (`answeredAt` set, `maxDurationSeconds` counted from it); a Telnyx call moves on with its `call.answered` webhook. Twilio's request to the answer URL again after a prompt's `<Redirect>` (`CallStatus=in-progress`) gets the same decision, so the route returns the stream document again and the stream resumes. With a store the record is committed before the carrier is answered. A redelivered webhook, or one that arrives while the first is still being decided, finds that call and answers it again (Telnyx ignores the repeated `answer`, which carries the same `command_id`); it never creates a second record. When the Telnyx command fails, `processWebhookDurable` rejects (and `processWebhook`'s `inbound` promise rejects), so the route answers with an error and Telnyx delivers the webhook again.

### The policy

| `inboundPolicy` | Admits | Refuses |
|---|---|---|
| `disabled` (the default) | nobody | every caller (`disabled`) |
| `allowlist` | a number in `allowedNumbers` (`allowed`) | any other caller (`not-allowed`) |
| `pairing` | a number in the pairing store (`paired`); with `pairingCode` set, any other phone number, only to pair (`pairing-required`) | without `pairingCode`, unpaired callers (`not-allowed`) |
| `open` | every caller (`open`) | nobody |

Numbers are compared in E.164 after `normalizePhoneNumber`: spaces, dots, dashes and parentheses are dropped, `00` reads as `+`, and a number written without a country code (`(555) 000-0001`) takes `defaultCallingCode`, its trunk prefix 0 dropped (kept for Italy, San Marino and Vatican City); with code `1`, eleven digits starting with 1 already hold it. An inbound webhook redelivered after its call ended gets no stream document. A caller whose number is not a phone number (`anonymous`, `client:name`) is refused by `allowlist` and `pairing`. Two limits apply on top of an admitting policy, per manager: `inboundRateLimit` (`{ calls, windowSeconds }` per caller number) refuses a caller past it as `rate-limited`, and `maxConcurrentInboundCalls` refuses new callers as `busy` while that many inbound calls are live or being admitted. An admission whose call could not be stored does not count against the caller's rate. A refused call's later events (Telnyx's `call.hangup` after the reject) are acknowledged and change nothing, and an event that arrives while its call is still being admitted applies once the admission settles. Decisions are made offline, and the manager logs a refusal by its reason word alone: no number, code or caller audio reaches a log line.

### Pairing

Under `pairing`, an unpaired caller with `pairingCode` configured is admitted with `pairing: 'required'`. The host's call flow gathers the code (keys or speech) and passes it to `completePairing`:

```typescript
const paired = await manager.completePairing(decision.callId!, gatheredDigits);
// true: the number is in the pairing store, the call's admission is `paired`, and later calls are admitted as `paired`
```

The manager keeps only the code's SHA-256 digest (its retained configuration leaves the code out) and compares entered codes against it in constant time, after trimming surrounding spaces. After `maxPairingAttempts` wrong codes (3 by default) on one call, every further code on that call is refused; a stored call counts them in its store, so another manager or a restart continues the count. A stored call is marked paired only by a committed write: a failed write leaves it waiting to pair, and a retry pairs again. Paired numbers live in `pairingStore`: an `InMemoryPairingStore` by default, or a `SqlPairingStore` on the host's SQLite or PostgreSQL adapter from `@framers/sql-storage-adapter` after running `pairingStoreDdl(prefix)` once:

```typescript
import { SqlPairingStore, pairingStoreDdl } from '@framers/agentos/io/channels/telephony';

await db.exec(pairingStoreDdl('telephony'));
const manager = new CallManager({ ...config, inboundPolicy: 'pairing', pairingCode: process.env.PAIRING_CODE, pairingStore: new SqlPairingStore(db, 'telephony') });
```

### LiveKit SIP callers

A LiveKit SIP caller reaches the room already admitted by LiveKit's inbound trunk and dispatch rule. `admitSipParticipant(participant, policy, paired)` applies the same policy on top, reading the caller's number from the participant's `sip.phoneNumber` attribute; a participant of another kind is refused. The host removes a refused participant from the room.

```typescript
import { admitSipParticipant } from '@framers/agentos/io/channels/telephony';

const decision = admitSipParticipant(participant, { policy: 'allowlist', allowedNumbers: ['+15550000001'] }, new Set());
```

The LiveKit entry (`@framers/agentos/io/hearing/livekit`) reads a SIP caller as LiveKit SIP sets it up, with the attribute names of LiveKit's [protocol](https://github.com/livekit/protocol/blob/main/livekit/attrs.go):

- `isSipParticipant(participant)` is `true` for a participant of kind SIP (3).
- `sipCallInfo(participant.attributes)` reads the call's fields that are set:

  | Field | Attribute |
  |---|---|
  | `callId` | `sip.callID` |
  | `callStatus` | `sip.callStatus`: `ringing`, `dialing`, `automation`, `active` (the participant is ready) or `hangup` |
  | `phoneNumber` | `sip.phoneNumber`: the caller on an inbound call, the called number on an outbound one. It is content, never logged |
  | `trunkPhoneNumber` | `sip.trunkPhoneNumber` |
  | `hostname` | `sip.hostname` |
  | `trunkId` | `sip.trunkID` |
  | `ruleId` | `sip.ruleID` |

  It also returns the SIP headers mapped to `sip.h.*` attributes, by name, in `headers`. A standard participant's attributes give no fields and no headers.
- `sipEndReason(participant.disconnectReason)` maps the [`DisconnectReason`](https://github.com/livekit/protocol/blob/main/protobufs/livekit_models.proto) the caller left the room with to how the call ended:

| Code | `DisconnectReason` | `endReason` | `endedBy` |
|---|---|---|---|
| 1 | `CLIENT_INITIATED` | `hangup-user` | `caller` |
| 4 | `PARTICIPANT_REMOVED` | `hangup-bot` | `agent` |
| 5 | `ROOM_DELETED` | `hangup-bot` | `agent` |
| 11 | `USER_UNAVAILABLE` | `no-answer` | `caller` |
| 12 | `USER_REJECTED` | `busy` | `caller` |
| 13, 14, 15 | `SIP_TRUNK_FAILURE`, `CONNECTION_TIMEOUT`, `MEDIA_FAILURE` | `failed` | `system` |
| any other | | `unknown` | `unknown` |

A telephony pack registers its provider under a name of its own and the manager is configured `{ provider: 'custom', name }` with that name (see [CallManager configuration](#callmanager-configuration)).

### Hosts that register calls themselves

`handleInboundCall()` registers a call from a request the host parsed itself, for a route that does not pass the webhook to the manager first. It applies `disabled` and `allowlist` (numbers compared in E.164); `pairing` and `open` admit every caller there. It returns the call the manager already holds for that carrier call id instead of creating a second one. A webhook for a call registered this way is answered by the host: the decision says `admitted` and carries no answer. A Telnyx call registered this way is answered with `manager.answerInboundCall(callId)` once the host has admitted (and, for `processWebhookDurable`, persisted) it: the provider sends Telnyx's `answer` with a `command_id` named after the call and, when `streaming.enabled` is set, the media stream URL, the PCMU stream and the bidirectional PCMU settings the dial request carries. `answerInboundCall` waits for the command and rejects when Telnyx refuses it, or when the manager holds no inbound call with that id. A call that is no longer ringing is not answered again. On Twilio and Plivo, and with a legacy-profile Telnyx provider, it sends nothing.

---

## DTMF Handling

Use `call:dtmf` for an individual key delivered by webhook. The event's `digit` is one of the sixteen RFC 4733 keys. Use `call:gather` for the completed input collected by a carrier. Its `CallGatherResult` payload has `input: 'dtmf' | 'speech' | 'none'` and carries the applicable `digits`, `speech`, `confidence` or `status` fields.

```typescript
import type { CallGatherResult } from '@framers/agentos/io/channels/telephony';

manager.on((event) => {
  if (event.type !== 'call:gather') return;
  const result = event.data as CallGatherResult;
  // Use the result to choose the next step of the call.
});
```

- Twilio reads `Digits` or `SpeechResult` with optional `Confidence` from the [Gather action](https://www.twilio.com/docs/voice/twiml/gather). To receive an empty gather, set `actionOnEmptyResult="true"` and include `gather=1` on the action URL; `twilioGatherTwiml` writes both ([IVR builders](#ivr-builders-gather-dial-record-and-play)).
- Plivo reads `InputType`, `Digits`, `Speech` and optional `SpeechConfidenceScore` from the [GetInput action](https://www.plivo.com/docs/voice/xml/input). GetDigits actions provide `Digits`. An input action with empty input fields, or with `gather=1` on its URL, can report an empty result.
- Telnyx reads `digits` and `status` from [`call.gather.ended`](https://developers.telnyx.com/api-reference/callbacks/call-gather-ended). The result carries the carrier's status unchanged and reports `input: 'none'` when there are no valid keys. The carrier sends individual keys as `call.dtmf.received`.

Twilio and Plivo also emit `call:dtmf` when the gather contains exactly one key. When a callback carries both input events, the manager applies both before calling the input handlers. A handler that ends the call can still receive the gather result for that callback. A complete multi-key entry is available on `call:gather`. These input events leave the call lifecycle in its current state. The call record's `inputs` counts gathers that collected keys or speech. Gather content is delivered to the handler and stays out of the call record and diagnostic logs.

On a media stream, `TelephonyStreamTransport` emits `dtmf` for each key its parser reports. The event carries the key, its RFC 4733 `code`, `source: 'stream'` and the duration in milliseconds when the carrier supplies it. Twilio supports stream keys in both profiles. Telnyx and Plivo support them in the carrier profile. Choose one input path per IVR action. A [gather node](IVR.md#gather-nodes) reads the transport's keys, or one of the manager's input events for a call whose keys come by webhook.

```typescript
transport.on('dtmf', ({ digit, code, source, durationMs }) => {
  // Use the media-stream key to route the call.
});
```

### IVR builders: gather, dial, record and play

These functions return the XML document a Twilio or Plivo call runs: the host's answer route returns one, or a live call is updated with one. Each is exported from `@framers/agentos/io/channels/telephony` and from `@framers/agentos`.

| Builder | Carrier | Document |
| --- | --- | --- |
| `twilioGatherTwiml({ action, eventKey?, input?, numDigits?, finishOnKey?, timeoutSeconds?, language?, prompt? })` | Twilio | [`<Gather>`](https://www.twilio.com/docs/voice/twiml/gather) with the prompt's `<Say>` and `<Play>` nested |
| `plivoGetInputXml({ action, eventKey?, inputType?, numDigits?, finishOnKey?, executionTimeoutSeconds?, language?, speak? })` | Plivo | [`<GetInput>`](https://www.plivo.com/docs/voice/xml/input) with a nested `<Speak>`, then a [`<Redirect>`](https://www.plivo.com/docs/voice/xml/routing) to the action URL |
| `twilioDialTwiml({ to, callerId?, timeoutSeconds?, action? })` | Twilio | [`<Dial>`](https://www.twilio.com/docs/voice/twiml/dial) with `<Number>` for an E.164 number or `<Sip>` for a `sip:` or `sips:` URI |
| `plivoDialXml({ to, callerId?, timeoutSeconds?, action? })` | Plivo | [`<Dial>`](https://www.plivo.com/docs/voice-agents/audio-streaming/xml/call-control) with `<Number>` or, for a SIP URI, `<User>` |
| `twilioRecordTwiml({ action, maxLengthSeconds?, playBeep?, finishOnKey? })` | Twilio | [`<Record>`](https://www.twilio.com/docs/voice/twiml/record), with Twilio's transcription left off |
| `plivoRecordXml({ action, maxLengthSeconds?, playBeep?, finishOnKey? })` | Plivo | [`<Record>`](https://www.plivo.com/docs/voice/xml/record) |
| `twilioPlayTwiml({ url, loop? })` | Twilio | [`<Play>`](https://www.twilio.com/docs/voice/twiml/play) |

A gather's action URL is where the carrier posts the input, and the builders write it so the provider's parser reports every outcome as `call:gather`:

- `gather=1` is set on the URL (replacing any other `gather` value), the marker the parsers read as a gather callback.
- `event_key` is set to `eventKey`. Without one, the URL's own single `event_key` is kept, and a URL with none or several gets a random key, so each document is its own gather. The [carrier profile](#callback-identity-and-persistence) identifies a repeated gather callback by the carrier's signed sequence number or timestamp when the callback carries one, and by this key otherwise: a carrier's retry of the action request carries the same key and is delivered once, and the next gather gets a key of its own. A key with a lone UTF-16 surrogate is refused, since the URL would carry it as U+FFFD.
- A gather that ends without input still reaches the action URL and arrives as `{ input: 'none' }`. Twilio's gather sets `actionOnEmptyResult="true"`; Plivo's document follows the `<GetInput>` with a `<Redirect>` to the same URL, which Plivo runs when no input arrives.

```typescript
import { twilioGatherTwiml } from '@framers/agentos/io/channels/telephony';

// The answer route's response: one key, then the action URL with the key or with nothing.
const xml = twilioGatherTwiml({
  action: 'https://your-domain.com/voice/ivr?step=menu',
  eventKey: `menu-${callId}-1`,
  numDigits: 1,
  timeoutSeconds: 5,
  prompt: { say: 'Press 1 for sales or 2 for support.' },
});
```

Every URL (`action`, `prompt.play`, `url`) must be an absolute `http:` or `https:` URL and is written as the URL parser serialises it. Text is escaped, and characters XML 1.0 does not allow are dropped, so prompt text cannot add or close an element. A value outside the carrier's documented range is refused before any document is built:

| Option | Accepted |
| --- | --- |
| `input`, `inputType` | `'dtmf'` (when unset), `'speech'`, `'dtmf speech'` |
| `numDigits` | Twilio: a whole number, 1 or more. Plivo: 1 to 32 |
| `finishOnKey` | Twilio gather: one of `0`-`9`, `#`, `*`, or `''` for none. Twilio record: one or more of those keys. Plivo: one key or `'none'` |
| `timeoutSeconds` | Twilio dial: 5 to 600. Twilio gather and Plivo dial: a whole number, 1 or more |
| `executionTimeoutSeconds` | 5 to 60 |
| `maxLengthSeconds` | Twilio: 2 to 86400. Plivo: a whole number, 1 or more |
| `loop` | 0 to 9; 0 repeats the audio until the call ends or Twilio has played it 1000 times ([`<Play>`](https://www.twilio.com/docs/voice/twiml/play)), so a short clip can run out on a long call |
| `language` | A language tag such as `en-US` |
| `eventKey` | 1 to 256 characters |
| `callerId` | An E.164 number (spaces, dashes and brackets are removed) |
| `to` | An E.164 number (spaces, dashes and brackets are removed) or a `sip:` or `sips:` URI with a host (a DNS name, which may end with a dot, an IPv4 address or a bracketed IPv6 address that parses as one), and no spaces, control characters or commas (a carrier can read what follows a comma as keys to send) |

A refused URL, key, input, language or dial target throws a `TypeError` that names the option and never its value (a URL can carry a token, and a dial target is a phone number); a number out of range throws a `RangeError`.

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

Carrier streams can supply playback to a voice call profile. Each sequenced chunk is followed by a carrier checkpoint. The call advances when the carrier echoes that checkpoint. See [Carrier protocol profile](#carrier-protocol-profile).

### WAV files for phone capabilities

`@framers/agentos/io/channels/telephony` exports `readWavPcm(bytes)` and `writeWavPcm(samples, sampleRate)` (also in `@framers/agentos/io/hearing/pieces`), so a phone capability that keeps or plays a call's audio, such as a voicemail or a recording, reads and writes WAV files from the telephony entry alone. Both work through `DataView`, and the telephony entry imports no audio decoder. `writeWavPcm` takes a call's PCM16 audio as it arrives (one `Int16Array`, or one per channel) and returns the file's bytes; [Speech providers](./SPEECH_PROVIDERS.md) describes both.

---

## CallManager configuration

[`VoiceCallConfig`](https://github.com/framerslab/agentos/blob/master/src/io/channels/telephony/types.ts) is the `CallManager` constructor's argument:

| Field | Type | Used for |
|---|---|---|
| `provider` | `{ provider: 'twilio' \| 'telnyx' \| 'plivo' \| 'mock', config }`, or `{ provider: 'custom', name, config? }` | The default provider's name and, in `config.fromNumber`, the default caller number. A custom provider is the one registered under `name`, as a telephony pack's (`voice-livekit-sip`); its `config` is the pack's own, and a call names its caller number itself |
| `webhookBaseUrl` | `string` | Base of the webhook, status and media stream URLs (`http://localhost:3000` when unset) |
| `defaultMode` | `'conversation' \| 'notify'` | Mode of a call that names none (`'conversation'` when unset) |
| `inboundPolicy` | `'disabled' \| 'allowlist' \| 'pairing' \| 'open'` | Inbound calls from webhooks and `handleInboundCall()` (see [Inbound calls](#inbound-calls)); `disabled` when unset |
| `allowedNumbers` | `string[]` | The `'allowlist'` policy |
| `pairingCode`, `pairingStore`, `maxPairingAttempts` | `string`, `IPairingStore`, `number` | The `'pairing'` policy (see [Pairing](#pairing)) |
| `defaultCallingCode` | `string` | The country calling code for numbers written without one |
| `inboundRateLimit`, `maxConcurrentInboundCalls` | `{ calls, windowSeconds }`, `number` | Limits on admitted inbound calls, per manager |
| `streaming.enabled`, `streaming.wsPath` | `boolean`, `string` | With `streaming.enabled` true, each call is passed a media stream URL: `webhookBaseUrl` with `http` replaced by `ws`, plus `wsPath` (`/voice/media-stream` by default). `wsPath` alone passes none. In the legacy profile no provider sends it; a Telnyx provider constructed with `protocol: 'carrier'` sends it as `stream_url` when dialing and when `answerInboundCall` answers an inbound call |
| `maxDurationSeconds` | `number` | The longest a call may last, counted from its answer (`answeredAt` on the record). A call still up at the limit ends in the `timeout` state, emits `call:ended` and its carrier is asked to hang up; a stored call read by another manager keeps the time it has left. Unset, calls have no limit |
| `eventHandling` | `'legacy' \| 'carrier'` | `'carrier'` makes `processWebhook()` and `processNormalizedEvent()` apply each event through the carrier transitions in process, with no restart durability (see [Callback identity and persistence](#callback-identity-and-persistence)); omitted or `'legacy'` keeps the original handling. `processWebhookDurable()` uses the carrier transitions whatever this field says |
| `tts.voice` | `string` | The voice a carrier-profile Telnyx provider speaks a notify call's message with; Twilio and Plivo do not send it |

`tts.provider`, `tts.speed`, `tts.options` and `stt` are part of the type and are not read.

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

Call profiles use carrier mode with `TelephonyStreamTransport`. A direct call profile waits for the authorized start through `readyForPlayback()` before entering listening. A refused start reports a transport failure before closing the session. The call profile supplies a sequence on every output chunk. `waitForPlayback(generation, sequence, signal)` returns the source sample count and rate after the matching checkpoint. The transport also accepts generation-bearing sends without a sequence and completes those sends on their carrier checkpoints. The transport retains the latest 2,048 sequenced receipts in the current generation and clears them on an interruption or generation change. `clearPlayback(generation)` discards unplayed audio and writes the carrier clear, ignoring late calls for older generations. `waitForPlayout(signal)` waits for admitted audio, including chunks sent during the wait. A successful clear drains discarded audio from the wait while the discarded sends reject. A failed clear rejects the playout wait. Legacy mode refuses call-profile admission with a carrier-mode error.

---

## Callback identity and persistence

Provider `protocol: 'carrier'` enables stable callback ids and advertises `webhookIdentity: 'stable-v1'`. A lifecycle fact is identified by provider, account, call and event kind. Repeatable key and gather events also require an occurrence id. Twilio and Plivo use a signed sequence or timestamp, or a distinct `event_key` in each gather action URL. Give each gather operation its own callback key and reuse it for retries. Telnyx gather completion uses the event id or timestamp from its signed body. A missing occurrence id is an error. The durable manager commits each gather occurrence once with the call record before notifying handlers.

Use `CallManager.persistCall` to persist admitted call identity before acknowledging callbacks. Use `processWebhookDurable` with an `ITelephonyCallStore` for restart-safe callbacks. It verifies the provider request first and commits call state, aliases and processed event ids together. Run `telephonyCallStoreDdl` on the account's SQLite or PostgreSQL adapter. SQLite takes its write lock before reading call state and retries once if another connection holds that lock before the callback begins. PostgreSQL locks the provider's anchor row. Give each carrier account a separate configured storage namespace. The memory adapter is only for a single process and tests. `InMemoryTelephonyCallStore`, `SqlTelephonyCallStore` and `telephonyCallStoreDdl` are imported from `@framers/agentos/io/channels/telephony/TelephonyCallStore`.

`SqlTelephonyCallStore` warns once per instance when it uses the generic `telephony` prefix. Pass the same account prefix to the store and to `telephonyCallStoreDdl`.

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

## Call control and phone capability packs

`ICallControl` is what a provider or a call's transport can do to a live call beyond starting and ending it. Its `capabilities` set names what it implements, out of `answer`, `reject`, `transfer`, `hold`, `record`, `dtmf` and `machine-detection`, and each has an optional method (`answerCall`, `rejectCall`, `transferCall`, `holdCall` and `resumeCall`, `startRecording` and `stopRecording`, `sendDtmf`, `requestMachineDetection`). A flow checks `capabilities` before it asks, and takes another path when the capability is missing. `answerCall` and `rejectCall` take the inputs `IVoiceCallProvider` declares for its own `answerCall` and `rejectCall` (`AnswerCallInput`; `RejectCallInput` with an optional `reason`), so a provider that answers inbound calls implements both contracts with one method. `isCallControl(value)` tells whether a provider offers any: it reads `capabilities` as any set with a `has` method and an iterator that yields names, so a read-only wrapper counts and a map does not. A recording is a `CallRecordingHandle` whose `completed` and `stop()` settle with the same `CallRecordingArtifact` once the audio is final. Keys, recordings and their URIs are content: nothing logs them.

A phone capability (call transfer, voicemail, recording, hold) comes from a pack. The pack registers a `CallCapabilityPayload` under the extension kind `call-capability` (`EXTENSION_KIND_CALL_CAPABILITY`), naming the capability, its package, and the `providers` and media paths (`transports`) it works with. Carrier providers register under `voice-provider` (`EXTENSION_KIND_VOICE_CALL_PROVIDER`).

```typescript
// `manager` is the host's CallManager, and `callId` a live call it placed or admitted.
manager.hydrateFromExtensionManager(extensionManager); // providers and capabilities the extension manager holds active
manager.attachCallMedia(callId, { kind: 'livekit', handle: transport, participantIdentity, say, playAudio, onDtmf });
const hold = await manager.useCapability(callId, 'call-hold');
```

- `hydrateFromExtensionManager(extensions)` registers each active `voice-provider` descriptor as a provider and each `call-capability` descriptor as a capability. No capability is created: a pack imports its SDK inside `create()`, so it costs nothing until a call uses it. `registerCapability(payload)` registers one directly. Several packs can offer one capability, each for its own providers and media paths: a call gets the first registered that works with it, and the same payload registered again changes nothing.
- `useCapability(callId, name)` creates the capability with the call's context on its first use and returns the same API for that call until the call ends, whatever media path is attached or detached since. The call ends for its capabilities by its end (`call:ended`), a terminal error (`call:error` with a failed or errored call), a hangup at its start (while the carrier is still asked to hang up), or a stored record that ends it. A use while the capability is being created, from an event its `create()` triggers included, gets that creation. It rejects with `CallCapabilityUnavailableError` (`code: 'capability_unavailable'`) when no pack offers the capability (`reason: 'not-installed'`), or when its pack does not work with the call's provider (`unsupported-provider`) or media path (`unsupported-transport`); the error names the pack's package. A capability whose `create()` rejects is created afresh on the next use. A call that is not live is refused, and so is a use whose call ends while the capability is being created, at the call's end, whether or not its `create()` settles: its API is handed to no one.
- `attachCallMedia(callId, media)` gives the call a `CallMediaPath`: its `kind` (`livekit`, `carrier-stream`), the transport as `handle`, the SIP participant's identity, and what the path can do (`say`, `playAudio`, `onDtmf`, `onInboundAudio`, `onOutboundAudio`). A call with none attached is a `webhook` call. The returned function detaches it, and the call's end lets it go; a path attached to a call that has ended is not kept. A capability reads the path as each step runs, so one attached or detached after it was created counts.

The `CallCapabilityContext` a capability is created with holds:

| Member | What it does |
|---|---|
| `callId`, `provider`, `transport` | The call, its provider's name, and its media path as it is when read (`kind`, `handle`, `participantIdentity`) |
| `providerCallId` | The call's id at its carrier, which `ICallControl`'s methods take, read as each step runs |
| `control` | The provider's `ICallControl`; an empty `capabilities` set when it offers none |
| `say(text)` | Speaks through the media path's `say`; a path attached without `say` refuses it with `capability_unavailable`, since the provider's speech would go around the path. A call with no path (`webhook`) speaks through the provider's `playTts` (refused when the provider has none; on Twilio `playTts` replaces the call's running TwiML, so a call it gives no continuation ends after the line, as [Prompts on a live call](#prompts-on-a-live-call) describes), and records the line as the call's speech either way, on a call that ended while the line played too (with no `speaking` state and no `call:speaking`), as long as the manager still holds the call's record (`getCall()` returns it; `finalizeCall` drops an ended call's record 30 seconds after its end); a line whose playback settles once the record is gone is not recorded |
| `playAudio(source, options?)` | Plays a URL or PCM16 chunks through the media path; refused with `capability_unavailable` on a path that cannot |
| `onDtmf(listener)` | The caller's keys, from the media path, or from the call's `call:dtmf` webhooks (`source: 'webhook'`, with `durationMs` when the webhook carries it) when the path reports none. A listener stops when the call ends, whether or not the capability removes it, a call that ends while the listener subscribes included; one added after the end hears nothing. A listener that ends the call costs no other observer of the manager the key |
| `onInboundAudio`, `onOutboundAudio` | The caller's audio and the agent's audio as it is queued, played and cleared, on one 48 kHz timeline ([Audio taps](VOICE_PIPELINE.md#audio-taps)); refused with `capability_unavailable` when the media path does not report them. A voice session attached to the call reports the caller's audio; a host running a call profile attaches the orchestrator's `onInboundAudio` and `onOutboundAudio` to the path. A tap stops when the call ends, whether or not the capability stops it |
| `record(entry)` | Emits a `call:capability` manager event with the entry's `kind`, `at` and `data` (ids and flags, never content) |
| `hangup()` | Hangs the call up through the manager |
| `signal` | Aborts when the call ends, or when the capability's `create()` rejects: the capability stops its work then, and the key listeners a failed creation added stop before it is created again. `say`, `playAudio` and the audio taps throw once the call is no longer live |

A pack adds its API to `CallCapabilityRegistry` by module augmentation, so `useCapability` is typed by name:

```typescript
// In a file of its own, the export keeps it a module, so the declaration augments the library's registry.
export {};

declare module '@framers/agentos/io/channels/telephony' {
  interface CallCapabilityRegistry {
    'call-hold': { hold(options?: { audioUrl?: string }): Promise<void>; resume(): Promise<void> };
  }
}
```

A voice session that carries a call gives the same capabilities without these steps: `createVoiceSession({ call: { manager, callId }, capabilities })` attaches the session to the call as its media path and loads the listed packs on its first `capability()` call ([Voice sessions](VOICE_SESSION.md#phone-capabilities)).

### What each carrier provider controls

The carrier providers implement `ICallControl` themselves, so the manager hands the provider to a capability as its `control`. Each method checks its input before any request and refuses with a `TypeError` that never holds a number or a key; a refused or failed request rejects with the carrier's HTTP status.

| Capability | Telnyx | Twilio | Plivo |
| --- | --- | --- | --- |
| `answer` | Carrier profile: [`answer`](https://developers.telnyx.com/api-reference/call-commands/answer-call) with the media stream ([Inbound calls](#inbound-calls)) | Through the answer route's TwiML, not a command | Through the answer route's XML, not a command |
| `reject` | Carrier profile: [`reject`](https://developers.telnyx.com/api-reference/call-commands/reject-a-call), `CALL_REJECTED` (603), or `USER_BUSY` (486) for `reason: 'busy'` | Through the answer route's `<Reject>` | Through the answer route's XML |
| `transfer` | [`transfer`](https://developers.telnyx.com/api-reference/call-commands/transfer-call): `to`, `from` from `callerId`, `timeout_secs` from `ringingTimeoutMs` (5 to 600 s), and a `target_leg_client_state` that tags the new leg: the provider reports nothing of that leg's webhooks, so a durable manager acknowledges them instead of refusing them as an unknown call. When the destination does not answer, the call stays up with the agent | [Updates the call](https://www.twilio.com/docs/voice/tutorials/how-to-modify-calls-in-progress) with `twilioDialTwiml`'s `<Dial>`: `callerId`, `timeout` from `ringingTimeoutMs` (5 to 600 s). The agent's stream ends; when the destination does not answer, the call ends | Not offered: Plivo's transfer fetches new XML from a URL, so a host serves `plivoDialXml` and updates the call itself |
| `dtmf` | [`send_dtmf`](https://developers.telnyx.com/api-reference/call-commands/send-dtmf): `0`-`9`, `*`, `#`, `A`-`D`, `w`, `W` | Not offered: `<Play digits>` replaces the call's running TwiML, its stream included | [Send DTMF](https://www.plivo.com/docs/voice/api/calls#send-dtmf) on the first leg: `0`-`9`, `*`, `#`, `w`, `W`. A call the carrier profile still knows only by its request (`request:…`) is refused before any request |
| `record` | [`record_start`](https://developers.telnyx.com/api-reference/call-commands/recording-start): a WAV file, `channels: 'single'`, or `'dual'` for `channels: 'dual'`; `stop()` sends [`record_stop`](https://developers.telnyx.com/api-reference/call-commands/recording-stop) once. The handle settles from the signed [`call.recording.saved`](https://developers.telnyx.com/api-reference/callbacks/call-recording-saved) webhook ([Recording a call](#recording-a-call)) | The call's [Recordings resource](https://www.twilio.com/docs/voice/api/recording#create-a-recording): `RecordingChannels` `mono`, or `dual` for `channels: 'dual'`; `stop()` [sets](https://www.twilio.com/docs/voice/api/recording#update-a-recording) its `Status` to `stopped` once. The handle settles from reads of the [Recording](https://www.twilio.com/docs/voice/api/recording#retrieve-a-recording) | The call's [Record API](https://www.plivo.com/docs/voice/api/calls#record-a-call): a WAV file, `record_channel_type` `mono`, or `stereo` for `channels: 'dual'`, and a 24-hour `time_limit`; `stop()` stops that recording alone, by its file URL. The handle settles from reads of the [Recording](https://www.plivo.com/docs/voice/api/recordings#retrieve-a-recording). A call the carrier profile still knows only by its request (`request:…`) is refused before any request |
| `hold` | Not offered: Telnyx has no command that holds a live call | Not offered: holding music by [`<Play loop>`](https://www.twilio.com/docs/voice/twiml/play) would replace the call's running TwiML, its stream included | Not offered: Plivo has no call command that holds a live call outside a conference |
| `machine-detection` | Not offered: Telnyx sets [`answering_machine_detection`](https://developers.telnyx.com/docs/voice/programmable-voice/answering-machine-detection) when a call is dialled or an inbound call is transferred, not on a live call | Not offered: [`MachineDetection`](https://www.twilio.com/docs/voice/answering-machine-detection) is a parameter of placing a call (the Calls API, `<Dial><Number>`, `<Dial><Sip>`) | Not offered: [`machine_detection`](https://www.plivo.com/docs/voice/concepts/machine-detection) is a parameter of making an outbound call |

`transferCall` takes `mode: 'cold'` only and an E.164 number or a `sip:` URI as `to` (the rule of the [IVR builders](#ivr-builders-gather-dial-record-and-play)); `callerId` is an E.164 number. Neither carrier has a dial-tone option, so `playDialtone` sends nothing: the caller hears the destination ring. `sendDtmf` takes at most 64 characters. The capabilities of a Telnyx provider follow its profile: `transfer`, `dtmf` and `record` in either, `answer` and `reject` in the carrier profile only, where its `answerCall` and `rejectCall` send their commands. A Twilio provider offers `transfer` and `record`, and a Plivo provider `dtmf` and `record`, in either profile.

#### Recording a call

`startRecording({ providerCallId, channels })` returns a `CallRecordingHandle` once the carrier accepts the command. A call records once at a time through a provider: a second start while one runs is refused before any request. Every carrier stops a recording when its call ends.

On Telnyx:

- The handle's `completed` settles from Telnyx's `call.recording.saved` webhook for the call, as its `CallManager` processes it: a `CallRecordingArtifact` with `contentType: 'audio/wav'`, `durationMs` from the webhook's signed start and end times, and `source: { uri }`, the WAV's `recording_urls` link (Telnyx keeps it valid for 10 minutes; `public_recording_urls` when it gives none). `call.recording.error`, or a save with no WAV URL, rejects it.
- Only a webhook whose signature verifies settles a recording, whoever parses it: the provider checks the signature again before it touches the handle, so with a `publicKey` configured a forged webhook can neither hand a recording another file nor fail it. A provider built with `allowUnverifiedWebhooks` and no `publicKey` (local development only, as [Signature verification](#signature-verification) says) accepts unsigned webhooks, recording saves and errors included. A webhook delivered again (a redelivery, a durable manager's retry) gives the outcome it gave first, by its signed `data.id`, and settles nothing; a save whose `recording_started_at` falls more than a minute before the current recording was asked for is an earlier recording's and settles nothing either.
- `stop()` (and `stopRecording({ providerCallId, recordingId })`) sends `record_stop` once for any number of calls, then waits for the save. A stop settles with the recording, whether or not the `record_stop` response ever comes; a `record_stop` that fails before the recording completes rejects that stop and drops the wait it started, and the next one sends it again. Telnyx stops a recording when its call ends, so after the call's `call.hangup` a stop sends nothing and waits for the save. A recording not saved within five minutes of its stop request being sent, or of its call's hangup, rejects, which frees the call for another recording. A finished recording's `stop()` gives its outcome again, and so does `stopRecording` for the latest 256 finished recordings; an older id is refused as one the call does not have.
- The manager emits `call:recording` with `state` (`saved` or `failed`), and, when known, `recordingId` (absent for a save the provider started no running recording for, an earlier recording's among them) and `durationSeconds` (absent when the webhook's start and end times are not a valid span): never the URL, which is content and reaches the handle alone. A save for a call the manager no longer holds, or with `eventHandling: 'carrier'` for a call that has ended, settles the handle only.
- Telnyx's transcription of a recording is left off: a transcript is content the library does not route.

On Twilio and Plivo:

- Neither carrier is asked for a recording webhook or a transcription, and no webhook settles a recording. The provider reads the recording with its own credentials 1, 2, 4 and 8 seconds apart, then every 15 seconds, until the carrier gives its file. Reads start when one of these happens:
  - a stop request is sent, whether or not it ever answers;
  - the call ends: a status callback that ends the call, whose signature the provider checks again itself before it touches the recording, or the provider's own `hangupCall`;
  - on Plivo, the recording reaches its 24 hours.
- A read that fails, that the carrier refuses, or that takes more than 10 seconds (it is then aborted) counts as not saved yet. Nothing is read while a recording runs.
- On Twilio the handle settles once the Recording's `status` is `completed`: `source: { uri }` is the WAV's media URL (`…/Recordings/{Sid}.wav`), which Twilio serves only with [HTTP Basic authentication](https://www.twilio.com/docs/voice/api/recording#retrieve-a-recordings-media-file) by the account or one of its API keys, `contentType: 'audio/wav'` and `durationMs` from Twilio's `duration`. A recording the account stores externally settles with its `media_url`, the file's location there (Twilio's own media URL answers Not Found for it), and the type its extension names: `audio/mpeg` for `.mp3`, `audio/wav` for `.wav`, `application/octet-stream` otherwise. A recording Twilio reports `absent` or `deleted` rejects.
- On Plivo the handle settles once Plivo gives the Recording with an http(s) `recording_url` (Plivo answers 404 until the file is stored): `source: { uri }` is that URL, `contentType` the type of its `recording_format` and `durationMs` its `recording_duration_ms`. Plivo's own limit on a recording is 24 hours, so a longer one ends at that length, and its file is read on a call that goes on; without a `time_limit` Plivo stops a recording after 60 seconds ([Account limits](https://www.plivo.com/docs/voice/concepts/account-limits#call-recordings)). In the legacy profile an outbound call is known by its `request_uuid`, which names no call leg: Plivo refuses its start, which rejects with Plivo's status.
- A stop sends its request once and settles with the recording whether or not the request answers. A request the carrier refuses, or that fails, leads to one read: the recording may have ended with a call whose end callback never reached the provider. A file saved or failed settles the recording, and the stop with it. Otherwise the stop rejects with the request's error, the reads and the wait stop, and the next stop sends the request again.
- After the call's end, or Plivo's 24 hours, a stop sends nothing and waits for the file.
- A recording not saved within five minutes of its stop request being sent, its call's end or its 24 hours rejects, which frees the call for another recording. A call that ends while the start request is under way is waited for from its end: a start that answers later gets what is left of the five minutes, and one still unanswered at their end rejects, which frees the call.
- A finished recording's `stop()` gives its outcome again, and so does `stopRecording` for the latest 256 finished recordings.
- The manager emits no `call:recording` for a Twilio or Plivo recording: its outcome reaches the handle alone.

---

## Speech XML compatibility

Twilio `playTts` escapes text and voice values by default. `speechXml: 'legacy-raw'` preserves raw interpolation only for trusted compatibility integrations that intentionally supply their own markup. It must not receive untrusted text. No speech text or voice can introduce an XML element in the default mode.

---

## Testing calls

`@framers/agentos/io/channels/telephony/testing` runs calls in a test without a carrier, a network or a real number:

| Export | What it is |
|---|---|
| `createFakeCall(options?)` | A `CallManager` on the mock carrier with one call, admitted from an inbound webhook (or dialled with `direction: 'outbound'`) and answered, plus the call's media path: the carrier's media-stream socket, or with `carrier: 'livekit-sip'` a LiveKit room holding the caller |
| `FakeCarrierSocket` | A media-stream WebSocket that speaks Twilio's, Telnyx's or Plivo's stream frames (`start` declaring PCMU at 8 kHz, `media`, `dtmf`, checkpoint echoes, `stop`) and records every frame written to it |
| `FakeSipRoom` | A LiveKit room with one phone caller: a structural room and a structural `@livekit/rtc-node` module that a `LiveKitStreamTransport` runs on, a caller of kind SIP that speaks, presses keys and hangs up, and a record of what the agent played, cleared and sent |
| `MockVoiceProvider` | The mock carrier: outbound calls that ring and answer on timers, `receiveCall()` for an inbound call and its webhook, `pressKey()`, `completeGather()`, `transcribe()`, `callerHangup()` |

A fake inbound call with key presses, on a carrier-mode transport:

```typescript
import { TelephonyStreamTransport, TwilioMediaStreamParser } from '@framers/agentos/io/channels/telephony';
import { createFakeCall } from '@framers/agentos/io/channels/telephony/testing';

const call = await createFakeCall({ carrier: 'twilio' });       // 'telnyx' and 'plivo' speak their own frames
const transport = new TelephonyStreamTransport(call.socket, new TwilioMediaStreamParser({ protocol: 'carrier' }), {
  protocol: 'carrier',
  authorizeStart: (start) => start.callSid === call.providerCallId,
});
transport.on('dtmf', (event) => { /* event.digit, event.source === 'stream' */ });

call.socket.start();
await call.pressKeys('12');               // stream dtmf frames: the transport emits `dtmf`
await call.pressKeys('34', 'webhook');    // one carrier key event each: the manager emits `call:dtmf`
await call.pressKeys('56', 'gather');     // one gather result: the manager emits `call:gather`
await transport.sendAudio(chunk);         // resolves when the socket echoes the checkpoint after the audio
await call.hangup();                      // the stream stops and the manager ends the call as `hangup-user`
```

`call.events` lists the manager's events for the call in order, with transcript text and gathered speech left out. `call.socket.written` lists what the transport wrote (`media` with its PCMU byte count, `mark` with its name, `clear`). `echoMarks: false` keeps checkpoints unechoed, so a test can interrupt audio still waiting to play; a number echoes each one after that many milliseconds. `config` sets the manager's configuration over the harness's (`provider: mock`, `inboundPolicy: 'open'`), and `createFakeCall` rejects when the inbound policy refuses the fake caller.

A fake LiveKit SIP caller, on a LiveKit transport linked to it:

```typescript
import { LiveKitStreamTransport } from '@framers/agentos/io/voice-pipeline/livekit';
import { createFakeCall } from '@framers/agentos/io/channels/telephony/testing';

const call = await createFakeCall({ carrier: 'livekit-sip' });
const transport = new LiveKitStreamTransport({
  room: call.room.room,                   // the structural room
  rtc: call.room.rtc,                     // the structural rtc module: no native module is loaded
  participant: 'first',                   // links the SIP caller
  sampleRate: 16000,
});
transport.on('dtmf', (event) => { /* event.digit, event.source === 'room' */ });

call.speak(pcm16, 8000);                  // the caller's track, read at the transport's own rate
await call.pressKeys('12');               // the room's dtmfReceived events: the transport emits `dtmf`
await call.pressKeys('34', 'webhook');    // through the manager, as on a carrier call
await call.hangup();                      // the caller leaves the room: the transport closes, the call ends `hangup-user`
```

`call.room` is a `FakeSipRoom`, which also stands alone (`new FakeSipRoom(options?)`) when a test needs the room without a call manager:

| Member | What it does |
|---|---|
| `room`, `rtc` | The room and the rtc module a `LiveKitStreamTransport` takes as `room` and `rtc` |
| `participant`, `callerIdentity` | The caller: kind SIP (3), identity `sip_caller` unless `callerIdentity` names another, with `sip.callID`, `sip.callStatus`, `sip.phoneNumber` and `sip.trunkPhoneNumber`; `attributes` in the options adds or replaces attributes (a `sip.h.*` header, for one) |
| `sayPcm(pcm16, sampleRate)` | The caller speaks. Each open reader of the caller's track gets the audio at its own rate, in frames of its own length (10 ms when it names none); a reader resamples across calls, so audio said in small pieces keeps its length. Audio said while no reader has the track open (before the first, or after a transport closed) is copied and goes to the next reader that opens it |
| `pressKey(digit)` | The caller presses one of the sixteen telephone keys: the room emits `dtmfReceived` with the key's RFC 4733 code |
| `hangup(disconnectReason?)` | The caller leaves: the agent's queued audio is dropped unheard before any event is emitted (audio the agent sends after it is not heard either), `sip.callStatus` becomes `hangup`, the track's streams end, and the room emits `participantDisconnected` with the participant's `disconnectReason` set (1, `CLIENT_INITIATED`, unless given; `call.hangup('agent')` uses 4, `PARTICIPANT_REMOVED`) |
| `disconnect()` | The room disconnects: its streams end, the agent's queued audio is dropped unheard, and it emits `disconnected` |
| `heard`, `pending`, `clears` | The agent's audio the caller heard and the audio still queued on the agent's tracks, a frame at a time (`{ samples, sampleRate }`), and how many times the agent cleared a track. Each audio source the agent opens has its own queue: a clear or close of one leaves the others' audio and playout waits |
| `playOut()` | With `playout: 'manual'`, plays out what the tracks hold, which resolves the transport's playout waits. Without it audio counts as heard as the track takes it |
| `keysSent`, `textSent` | The keys the agent sent with `sendDtmf()` and the text streams its participant sent |

`playout: 'manual'` (an option of `FakeSipRoom` and of `createFakeCall`) keeps the agent's audio queued until `playOut()`, so a test can press a key or interrupt while a prompt is still playing and assert that the track was cleared (`clears`) and the rest never heard. On an outbound `livekit-sip` call the participant in the room is the called party: its `sip.phoneNumber` is `to` and its `sip.trunkPhoneNumber` is `from`.

The fakes use only plainly fake identities (`+15550000001`, `+15550000002`, `CA00000000000000000000000000000000`, `SCL_00000000000000000000`). Tests pass fake numbers too, never a real one. The mock carrier's webhooks carry no signature and always verify, so it is never registered where real carriers post.
