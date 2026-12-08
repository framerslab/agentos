# IVR Menus

`@framers/agentos/io/ivr` holds the parts of a phone menu that run offline: a matcher that picks a menu choice from the caller's keys or words, and the keys of one gather attempt with the end conditions and timers of a carrier's gather. Both work on any transport that reports keys: a LiveKit SIP caller (`RoomEvent.DtmfReceived`), a carrier media stream (`TelephonyStreamTransport`'s `dtmf`), or a carrier webhook (`CallManager`'s `call:dtmf` and `call:gather`).

```typescript
import { createDigitGather, createIvrMatcher } from '@framers/agentos/io/ivr';

const matcher = createIvrMatcher({
  sales: { digits: '1', keywords: ['sales'] },
  support: { digits: '2', keywords: ['support', 'help'] },
});

const gather = createDigitGather({ numDigits: 1, firstInputTimeoutMs: 5000 });
transport.on('dtmf', ({ digit }) => gather.press(digit));
await promptPlayed;          // the first-input timer counts from the end of the prompt
gather.start();

const { reason, digits } = await gather.outcome;
const choice = reason === 'complete' ? matcher.matchDigits(digits) : null;
```

## The matcher

`createIvrMatcher(choices, options?)` takes the menu's choices by id, each with the `digits` that pick it and the `keywords` that pick it when said.

- `matchDigits(digits)` returns the choice whose `digits` equal the keys, or `null`. The first choice in the menu's order wins.
- `matchWords(text)` gives the first two of `matchSpeech`'s steps at once, never asking the classifier. The matcher `createIvrMatcher` returns is an `IvrMenuMatcher`; `IvrMatcher` has `matchDigits` and `matchSpeech` only, so a host's own matcher implements it.
- `matchSpeech(text, signal?)` resolves to `{ choiceId, by }` or `null`. It tries three things in this order:
  1. **Keywords** (`by: 'keywords'`). A phrase matches when its words appear in the utterance next to each other and in order, compared as whole words (the library's `lexicalTokens`). `no` matches "No." but not "I know"; `cancel order` matches "cancel order please" but not "please cancel my order".
  2. **Keys said as words** (`by: 'number-words'`). When every word of the utterance names a key, the keys are matched against `digits`: "two" and "2" pick the choice with digits `2`, "oh one" gives `01`, and a written `*9` keeps its `*`. English is built in (zero, oh, one to nine, star, pound, hash). `registerKeyWords(language, table)` adds a language by its primary subtag, storing each word in NFC and lower case as the utterance is read, with combining marks kept inside their word (`दो` is one word); the matcher's `language` option picks it.
  3. **The classifier** (`by: 'classifier'`), when one is given, except for words that are all keys the matcher's `readKeys` refuses (a gather's key rules), which match nothing. `IIntentClassifier.classify(text, choiceIds, signal)` is a host's model call. It is consulted only when nothing else matched, and stopped after `classifierTimeoutMs` (2000 ms by default). An answer that is not a choice id, a failure or a timeout is a no-match, logged as one line that names no words. A match whose `signal` is aborted, before it starts or while the classifier runs, resolves to `null` at once, and a classifier's later answer is dropped.

## One gather attempt

`createDigitGather(options?)` collects the keys of one attempt. Its options mirror the carriers' gathers: Twilio's [`<Gather>`](https://www.twilio.com/docs/voice/twiml/gather), Plivo's [`<GetInput>`](https://www.plivo.com/docs/voice/xml/getinput) and Telnyx's [`gather`](https://developers.telnyx.com/api-reference/call-commands/gather).

| Option | Default | Ends the gather |
|---|---|---|
| `numDigits` | none | with `complete` once this many keys are in |
| `finishOnKey` | `#` (`''` turns it off) | with `finish-key`, even when `validDigits` leaves the key out; the key is not kept |
| `validDigits` | `0123456789*#` | with `invalid` on any other key but `finishOnKey` |
| `firstInputTimeoutMs` | 5000 | with `no-input` when no key comes in this long after `start()` |
| `interDigitTimeoutMs` | 5000 | after a key, with `timeout` when at least `minDigits` keys are in, else `no-input` |
| `minDigits` | 1 (from 1 to `numDigits`) | |

Both timeouts are whole milliseconds from 0 to 2147483647, the longest a timer can wait; a value outside that range throws a `RangeError`.

`start()` arms the first-input timer, so a host calls it once the prompt has played. A key pressed while the prompt plays is kept, sets `started` (so the host can cut the prompt), and starts the inter-digit timer; the first-input timer then never starts. `cancel()` ends the gather as `cancelled`, for a hangup or an abort. `outcome` settles once, with the reason and the keys.

## A whole gather

`runGather(io, options?)` runs one gather: the prompt, the caller's keys or spoken answer, matched against the choices, and the retries. `io` is what it reads and drives: `playPrompt(text, { allowSpeech })`, which settles once the prompt has played or was cut; `interruptOutput()`; `onKey(listener)`; `captureTurns(onTurn)`, a session's turn capture; `onSpeechStart(listener)` and `onSpeechEnd(listener)`, read only as a pair; `onHangup(listener)`; and `ended()`. A gather node builds it from the session and the transport (below).

- The gather holds the session's turns ([`captureTurns`](VOICE_SESSION.md#turn-and-playback-controls)) from before its first prompt to its end, across the retries, so no answer reaches the agent or the conversation. With `input: 'dtmf'` the caller's speech is dropped and never reaches the classifier.
- A try plays its prompt, then starts the first-input time (`firstInputTimeoutMs`). A key allowed to cut the prompt (`bargeIn` `dtmf` or `both`) cuts it through `interruptOutput()`, counts as the first key and starts the inter-digit time; the gather goes on once the cut is done, so the next prompt or node finds the session listening. A cut that fails leaves the prompt playing, and the gather goes on once it has played out. A key pressed while a prompt it may not cut plays is dropped, and so is a turn said while a prompt speech may not cut (`bargeIn` `dtmf` or `none`) plays, and, when the session reports speech edges, a turn whose speech began while that prompt played though recognition completes it after the prompt; speech that begins once the prompt has played is an answer. The caller starting to speak holds the first-input time, which runs again from the end of the speech; a retry that starts while the caller still speaks waits for that end too. The first input claims the try: a key pressed while a spoken answer is being matched does not count, and a turn said once a key has started does not either.
- Keys end the try as `createDigitGather` does (the table above). With `choices`, they are matched by `matchDigits`; without, they are the answer. An inter-digit timeout with fewer than `minDigits` keys, and a finish key with no key before it, are no input. A finish key after fewer than `minDigits` keys, and a key outside `validDigits`, are an answer that matches nothing.
- A spoken answer is the next completed turn. With `choices`, `matchSpeech` matches it (keywords, keys said as words, then the classifier); keys said as words follow the key rules first, so "one two pound" picks the choice on `12`, while a key outside `validDigits`, fewer than `minDigits` keys or more than `numDigits` pick none, and such words never reach the classifier, which could otherwise pick the choice the rules refused. Without, it must say keys only ("four two seven one"), at least `minDigits` and at most `numDigits` of them.
- No input plays `noInputPrompt` and an answer that matches nothing plays `invalidPrompt` (each `prompt` when unset) before the next try, up to `maxTries` (default 3).
- A hangup ends the gather at once, a call already ended before the gather takes its turns included, and so does an abort of `options.signal`; neither waits for a cut under way. Every listener and timer, and the turn capture, is released as the gather ends, however it ends.

| `exit` | When |
|---|---|
| `choice:<id>` | a key sequence or a spoken answer matched choice `<id>` |
| `digits` | a gather without `choices` took keys, or keys said as words |
| `max-tries` | every try ended in no input or an answer that matched nothing |
| `no-input`, `no-match` | the one try of a gather with `maxTries: 1` ended so |
| `hangup` | the call ended |
| `interrupted` | `options.signal` was aborted |

The result (`GatherResult`) carries `exit`, `input` (`dtmf`, `speech` or `none`), `digits`, `transcript`, `choiceId`, `matchedBy` and `tries`.

## Gather nodes

A voice node of `mode: 'gather'` runs a gather on the graph's call. `.gather(options)` on `voiceNode()` makes the node a gather node with the fields above, under the same names, and `.on(exit, target)` routes each exit:

```typescript
import { voiceNode } from '@framers/agentos/orchestration';

const welcome = voiceNode('welcome', { mode: 'gather' })
  .gather({
    prompt: 'For sales, press 1 or say sales. For support, press 2 or say support.',
    noInputPrompt: 'Sorry, I did not hear you. For sales, press 1. For support, press 2.',
    invalidPrompt: 'Sorry, that is not an option. For sales, press 1. For support, press 2.',
    choices: { sales: { digits: '1', keywords: ['sales'] }, support: { digits: '2', keywords: ['support', 'help'] } },
    numDigits: 1,
  })
  .on('choice:sales', 'sales')
  .on('choice:support', 'support')
  .on('max-tries', 'operator')
  .on('hangup', 'end')
  .build();
```

The `VoiceNodeExecutor` reads, from `state.scratch`:

- the started session (`voiceSession`), whose `captureTurns` takes the spoken answers and whose `user_state_changed` and `close` it listens to;
- the session's own `say()` and `interrupt()`, which play the prompts and cut them; for a session without them, the adapter (`voiceAdapter`), whose `speakPrompt()` plays the prompts and whose `interruptOutput()` cuts them;
- the transport (`voiceTransport`, or the session's), whose `dtmf` events are the keys and whose `close` and `disconnected` end the call;
- for a call whose keys come by webhook, `voiceCallManager` and `voiceCallId`: the `CallManager`'s events for that call are keys too, from one input path, `voiceCallInput`: `'gather'` (default) takes the keys of each `call:gather` result, the carrier's own gather, and `'dtmf'` takes each `call:dtmf` key, so a one-key gather a carrier reports as both events is taken once. Set them only for such a call, since keys the transport also reports would be taken twice. A `call:gather` result's speech is not read. The node's hangup comes from the manager too: `call:ended`, or a `call:error` whose call is in a terminal state, and, as the gather starts, a call the manager's `getCall(voiceCallId)` already holds in a terminal state;
- `ivrClassifier`, an `IIntentClassifier` for speech no choice matched, and `ivrLogger`, which gets the gather's content-free warnings.

The node imports the gather runtime when a gather node first runs. Its output carries `exitReason`, `tries`, `input` and `choiceId`, and never the keys or the words. The whole `GatherResult` goes to the next node as `scratch.gather`.

A prompt is spoken with the session's `say()`, and `bargeIn: 'dtmf'` or `'none'` keeps the caller's speech from cutting it (`allowInterruptions: false`). Under a call profile the call speaks it as a prompt of its own generation and holds the floor the same way.

## Running a flow

`runIvrFlow(session, graph, options?)` runs a compiled graph on a call session the host started, until the graph ends, and resolves to `{ exit, path }`: the exit of the last node that reported one (`completed` when none did, `error` when a node failed) and the ids of the nodes that ran.

```typescript
import { z } from 'zod';
import { AgentGraph, END, START, voiceNode } from '@framers/agentos/orchestration';
import { runIvrFlow } from '@framers/agentos/io/ivr';

const graph = new AgentGraph({ input: z.object({}), scratch: z.object({}), artifacts: z.object({}) })
  .addNode('welcome', welcome)  // the gather node above
  .addNode('support', voiceNode('support', { mode: 'speak-only', speakText: 'Connecting you to support.' }).build())
  // ...a node for each exit
  .addEdge(START, 'welcome')
  .addEdge('welcome', 'support')
  .addEdge('support', END)
  .compile();

const { exit, path } = await runIvrFlow(session, graph.toIR(), { orchestrator });
```

- Each voice node runs on the session. Its `state.scratch` holds the session, its transport and, with `orchestrator`, a `VoiceTransportAdapter`. Prompts go through the session's own `say()` and `interrupt()` when it has them, as the session `createVoiceSession()` returns does; a session without them, as one `startSession()` returns, needs `orchestrator`, whose adapter speaks and cuts them through the orchestrator. These references are handed to each voice node and never written to the graph's scratch or its checkpoints.
- A voice node with a `timeout` is aborted at that time, as `signal` aborts it: a gather cuts its prompt and releases its listeners, timers and turn capture. The node then fails with the timeout the graph runtime reports as `node_timeout`, and the flow exits `error` unless the node's retry policy runs it again.
- `callManager` and `callId`, with `callInput`, make the call manager's input events keys of the flow's gathers, for a call whose keys come by webhook. `classifier`, `logger` and `signal` reach every gather. `input` is the graph's input: `{}` when left out, and a `null` given is kept.
- Other nodes run on the default node executor with `deps`, as `AgentGraph.compile({ deps })` takes them. `onEvent` gets every graph event.
- The graph runtime loads when a flow first runs, so importing the entry for its matcher loads no graph runtime.
- The session is the host's: the flow neither starts nor stops it.

The library's tests run one such flow over a LiveKit SIP caller (`FakeSipRoom` from `@framers/agentos/io/channels/telephony/testing`). In those runs a key pressed while the prompt waits on the agent's track cuts it, "I need help." routes `choice:support` without reaching the agent, three wrong keys and silence each exit `max-tries`, and a hangup exits `hangup`.

Keys and the caller's words are caller content: the matcher, the gather and the gather node never log them, and a classifier sees the words only when the classical matcher found no choice.
