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
- `matchSpeech(text, signal?)` resolves to `{ choiceId, by }` or `null`. It tries three things in this order:
  1. **Keywords** (`by: 'keywords'`). A phrase matches when its words appear in the utterance next to each other and in order, compared as whole words (the library's `lexicalTokens`). `no` matches "No." but not "I know"; `cancel order` matches "cancel order please" but not "please cancel my order".
  2. **Keys said as words** (`by: 'number-words'`). When every word of the utterance names a key, the keys are matched against `digits`: "two" and "2" pick the choice with digits `2`, "oh one" gives `01`, and a written `*9` keeps its `*`. English is built in (zero, oh, one to nine, star, pound, hash). `registerKeyWords(language, table)` adds a language by its primary subtag, storing each word in NFC and lower case as the utterance is read, with combining marks kept inside their word (`दो` is one word); the matcher's `language` option picks it.
  3. **The classifier** (`by: 'classifier'`), when one is given. `IIntentClassifier.classify(text, choiceIds, signal)` is a host's model call. It is consulted only when nothing else matched, and stopped after `classifierTimeoutMs` (2000 ms by default). An answer that is not a choice id, a failure or a timeout is a no-match, logged as one line that names no words. A match whose `signal` is aborted, before it starts or while the classifier runs, resolves to `null` at once, and a classifier's later answer is dropped.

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

Keys and the caller's words are caller content: the matcher and the gather never log them, and a classifier sees the words only when the classical matcher found no choice.
