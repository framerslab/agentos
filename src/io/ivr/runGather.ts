/**
 * @fileoverview One IVR gather: a prompt, the caller's keys or spoken answer, retries on silence or on an answer that
 * matches nothing, with a carrier gather's fields and defaults (Twilio `<Gather>`, Plivo `<GetInput>`, Telnyx `gather`),
 * run by the library over any session that reports keys and hands its turns to an owner.
 *
 * Keys and words are caller content: no log line names them, and the result is the caller's to keep.
 *
 * @module @framers/agentos/io/ivr/runGather
 */

import type { ILogger } from '../../core/logging/ILogger.js';
import { createDigitGather } from './gather.js';
import { createIvrMatcher, spokenDigits } from './matcher.js';
import type { IIntentClassifier, IvrChoice, IvrMatchedBy } from './types.js';

/** What a gather reads and drives: a session's prompts, its keys, its turns and the end of its call. */
export interface GatherIo {
  /**
   * Plays a prompt and settles once it has played or was cut. `allowSpeech` says whether the caller's speech may cut
   * it; keys cut it through {@link interruptOutput}.
   */
  playPrompt(text: string, options: { allowSpeech: boolean }): Promise<void>;
  /** Cuts the prompt that is playing. */
  interruptOutput(): Promise<void> | void;
  /** Listens for the caller's keys, one at a time; returns the removal. */
  onKey(listener: (digit: string) => void): () => void;
  /**
   * Hands the session's completed turns to the gather until the release, so no answer reaches the agent. Without it
   * the gather takes keys alone.
   */
  captureTurns?(onTurn: (turn: { transcript: string }) => void): { release(): void };
  /**
   * Listens for the caller starting to speak: an answer still being said is not ended by the first-input time. Read
   * only with {@link onSpeechEnd}: a gather listens to the speech edges as a pair, since a start whose end never comes
   * would hold the try until the call ends.
   */
  onSpeechStart?(listener: () => void): () => void;
  /** Listens for the caller stopping speaking: the first-input time then runs again, for the answer's turn to come. */
  onSpeechEnd?(listener: () => void): () => void;
  /** Listens for the end of the call; returns the removal. */
  onHangup(listener: () => void): () => void;
  /** Whether the call has ended already. */
  ended?(): boolean;
}

/** A gather's fields. Defaults follow the carriers' gathers. */
export interface GatherOptions {
  /** What the caller hears before the first try. */
  prompt?: string;
  /** Keys (`dtmf`), a spoken answer (`speech`), or either (`dtmf speech`, default). */
  input?: 'dtmf' | 'speech' | 'dtmf speech';
  /** A try ends once this many keys are in (no default). */
  numDigits?: number;
  /** The keys an inter-digit timeout or a finish key needs (default 1). */
  minDigits?: number;
  /** The key that ends the keys and is not kept (default `#`; `''` turns it off). */
  finishOnKey?: string;
  /** The keys accepted (default `0123456789*#`); another key is an answer that matches nothing. */
  validDigits?: string;
  /** The time for the first input, counted from the end of the prompt (default 5000 ms). */
  firstInputTimeoutMs?: number;
  /** The time between keys (default 5000 ms). */
  interDigitTimeoutMs?: number;
  /** The tries before the gather ends `max-tries` (default 3). */
  maxTries?: number;
  /** What the caller hears before a try that follows no input; `prompt` when unset. */
  noInputPrompt?: string;
  /** What the caller hears before a try that follows an answer that matched nothing; `prompt` when unset. */
  invalidPrompt?: string;
  /** The menu. Without it the gather takes keys, or keys said as words, and ends `digits`. */
  choices?: Readonly<Record<string, IvrChoice>>;
  /**
   * What may cut a prompt: `dtmf`, `speech`, `both` (default) or `none`; a conversation node's `hard-cut` and
   * `soft-fade` read as `both`, and `disabled` as `none`. A key pressed while a prompt keys may not cut plays is dropped,
   * and so is a turn said while a prompt speech may not cut plays.
   */
  bargeIn?: 'dtmf' | 'speech' | 'both' | 'none' | 'hard-cut' | 'soft-fade' | 'disabled';
  /** The caller's language (BCP-47), for keys said as words; English when unset. */
  language?: string;
  /** A model fallback for speech no choice matched. */
  classifier?: IIntentClassifier;
  /** How long the classifier may take (default 2000 ms). */
  classifierTimeoutMs?: number;
  /** Receives the classifier's failures and a prompt that failed to play; no line names the caller's words or keys. */
  logger?: Pick<ILogger, 'warn'>;
  /** Ends the gather as `interrupted`. */
  signal?: AbortSignal;
}

/** How a gather ended. Keys and words are caller content (a PIN, an account number): never log them. */
export interface GatherResult {
  /**
   * `choice:<id>`: a choice matched. `digits`: keys (or keys said as words) were taken by a gather without choices.
   * `max-tries`: every try ended in no input or in an answer that matched nothing. `no-input` or `no-match`: the one
   * try of a gather with `maxTries: 1` ended so. `hangup`: the call ended. `interrupted`: the signal aborted.
   */
  exit: string;
  /** What the answer came as; `none` when no answer was taken. */
  input: 'dtmf' | 'speech' | 'none';
  /** The keys taken, without the finish key. */
  digits?: string;
  /** The caller's words. */
  transcript?: string;
  /** The choice matched. */
  choiceId?: string;
  /** The tries made. */
  tries: number;
  /** How the choice was matched. */
  matchedBy?: IvrMatchedBy;
}

/** How one try ended. */
type TryOutcome =
  | { kind: 'hangup' }
  | { kind: 'interrupted' }
  | { kind: 'no-input' }
  | { kind: 'no-match' }
  | { kind: 'answer'; result: Omit<GatherResult, 'tries'> };

/** The longest delay a timer can wait, in ms (2^31 - 1). */
const MAX_TIMER_MS = 2147483647;

/**
 * Runs one gather: the prompt, then the caller's keys or spoken answer, matched against the choices; no input or an
 * answer that matches nothing plays `noInputPrompt` or `invalidPrompt` and tries again, up to `maxTries`.
 *
 * The gather holds the session's turns from before its first prompt to its end, so no answer reaches the agent. The
 * first-input time starts once the prompt has played; a key allowed to cut the prompt cuts it, counts, and starts the
 * inter-digit time, and the gather goes on only once the cut is done, so the next prompt or node finds the session
 * listening; a hangup or an abort ends it without waiting for the cut. Every listener, timer and the turn capture are
 * released as the gather ends, on a hangup or an abort included.
 *
 * @param io - The session's prompts, keys, turns and end.
 * @param options - The gather's fields.
 * @returns How the gather ended.
 * @throws {RangeError} When a count or a time is not a whole number in its range.
 *
 * @example
 * ```typescript
 * const result = await runGather(io, {
 *   prompt: 'For sales, press 1 or say sales. For support, press 2 or say support.',
 *   choices: { sales: { digits: '1', keywords: ['sales'] }, support: { digits: '2', keywords: ['support', 'help'] } },
 * });
 * result.exit; // 'choice:support'
 * ```
 */
export async function runGather(io: GatherIo, options: GatherOptions = {}): Promise<GatherResult> {
  const input = options.input ?? 'dtmf speech';
  const takesKeys = input !== 'speech';
  const takesSpeech = input !== 'dtmf';
  const maxTries = options.maxTries ?? 3;
  const minDigits = options.minDigits ?? 1;
  const firstInputTimeoutMs = options.firstInputTimeoutMs ?? 5000;
  if (!Number.isSafeInteger(maxTries) || maxTries < 1) throw new RangeError('runGather: maxTries must be a whole number of at least 1');
  if (!Number.isSafeInteger(firstInputTimeoutMs) || firstInputTimeoutMs < 0 || firstInputTimeoutMs > MAX_TIMER_MS) {
    throw new RangeError(`runGather: firstInputTimeoutMs must be a whole number from 0 to ${MAX_TIMER_MS}`);
  }
  const digitOptions = {
    numDigits: options.numDigits,
    minDigits,
    finishOnKey: options.finishOnKey,
    validDigits: options.validDigits,
    interDigitTimeoutMs: options.interDigitTimeoutMs,
  };
  // The key options are checked once, before anything is played.
  if (takesKeys) createDigitGather(digitOptions).cancel();
  const bargeIn = options.bargeIn ?? 'both';
  const keysCut = bargeIn === 'both' || bargeIn === 'dtmf' || bargeIn === 'hard-cut' || bargeIn === 'soft-fade';
  const speechCuts = bargeIn === 'both' || bargeIn === 'speech' || bargeIn === 'hard-cut' || bargeIn === 'soft-fade';
  // Keys said as words follow the rules keys pressed do: a finish key ends them and is not kept, a key outside
  // validDigits matches nothing, and fewer than minDigits or more than numDigits keys are no answer.
  const finishKey = options.finishOnKey ?? '#';
  const validKeys = options.validDigits ?? '0123456789*#';
  const keyRules = (said: string): string | null => {
    const keys = finishKey && said.includes(finishKey) ? said.slice(0, said.indexOf(finishKey)) : said;
    if (keys.length === 0 || keys.length < minDigits || (options.numDigits !== undefined && keys.length > options.numDigits)) return null;
    return [...keys].every((key) => validKeys.includes(key)) ? keys : null;
  };
  const matcher = options.choices
    ? createIvrMatcher(options.choices, { language: options.language, classifier: options.classifier, classifierTimeoutMs: options.classifierTimeoutMs, logger: options.logger, readKeys: keyRules })
    : undefined;
  const signal = options.signal;

  // The current try's handlers; the session's events reach them through one listener each, for the whole gather.
  let onKey: ((digit: string) => void) | undefined;
  let onTurn: ((transcript: string) => void) | undefined;
  let onSpeech: (() => void) | undefined;
  let onSpeechEnd: (() => void) | undefined;
  let onEnd: (() => void) | undefined;
  let ended = io.ended?.() ?? false;
  const releases: Array<() => void> = [];
  // Wakes the gather's wait for a cut prompt (below), so a hangup or an abort ends the gather however long the cut takes.
  let wake: (() => void) | undefined;
  const endNow = (): void => {
    onEnd?.();
    wake?.();
  };
  // The cut of a prompt a key interrupted: the gather goes on, or ends, once the session listens again.
  let cutting: Promise<void> | undefined;
  // Whether the caller is speaking, for the whole gather: a try that starts while the caller still speaks, as a retry
  // after an invalid key may, waits for the speech to end before its first-input time runs.
  let callerSpeaking = false;
  try {
    releases.push(io.onKey((digit) => onKey?.(digit)));
    releases.push(io.onHangup(() => { ended = true; endNow(); }));
    // The speech edges are read as a pair: a start with no end to follow would hold the first-input time for good.
    if (io.onSpeechStart && io.onSpeechEnd) {
      releases.push(io.onSpeechStart(() => { callerSpeaking = true; onSpeech?.(); }));
      releases.push(io.onSpeechEnd(() => { callerSpeaking = false; onSpeechEnd?.(); }));
    }
    signal?.addEventListener('abort', endNow);
    releases.push(() => signal?.removeEventListener('abort', endNow));
    // A call that ended, or a signal aborted, before the gather took the turns ends it so: a closed session refuses a
    // capture.
    ended ||= io.ended?.() ?? false;
    if (signal?.aborted) return { exit: 'interrupted', input: 'none', tries: 0 };
    if (ended) return { exit: 'hangup', input: 'none', tries: 0 };
    // Held across the tries: no answer, a key-only gather's speech included, reaches the agent.
    const capture = io.captureTurns?.((turn) => onTurn?.(turn.transcript));
    if (capture) releases.push(() => capture.release());

    const attempt = (prompt: string | undefined): Promise<TryOutcome> =>
      new Promise<TryOutcome>((resolve) => {
        let done = false;
        let playing = false;
        // A spoken answer is being matched: the first-input time no longer runs, and keys no longer count.
        let answering = false;
        // The caller's speech began over a prompt speech may not cut: the turn it completes is dropped, though it comes
        // once the prompt has played. Speech begun after the prompt clears it.
        let heardOverPrompt = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const matching = new AbortController();
        const keys = takesKeys ? createDigitGather(digitOptions) : undefined;
        // The prompt's own playout, settled either way: what the gather waits for when a cut fails.
        let playout: Promise<void> | undefined;
        const cut = (): void => {
          playing = false;
          cutting = Promise.resolve()
            .then(() => io.interruptOutput())
            .catch(() => {
              options.logger?.warn('IVR gather could not cut its prompt');
              // A prompt that could not be cut is still heard: the gather goes on once it has played out. The playout is
              // read now, so a key the prompt's own start delivered finds it too.
              return playout;
            });
        };
        const finish = (outcome: TryOutcome): void => {
          if (done) return;
          done = true;
          // A try that ends while its prompt still plays cuts it, a hangup's aside: the call is gone.
          if (playing && outcome.kind !== 'hangup') cut();
          clearTimeout(timer);
          onKey = onTurn = onSpeech = onSpeechEnd = onEnd = undefined;
          keys?.cancel();
          matching.abort();
          resolve(outcome);
        };
        const armFirstInput = (): void => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (!keys?.started && !answering && !(takesSpeech && callerSpeaking)) finish({ kind: 'no-input' });
          }, firstInputTimeoutMs);
        };
        onEnd = () => finish({ kind: signal?.aborted ? 'interrupted' : 'hangup' });

        if (keys) {
          onKey = (digit) => {
            // The first input claims the try: a key pressed while a spoken answer is being matched does not count.
            if (answering) return;
            if (playing) {
              if (!keysCut) return;
              cut();
            }
            clearTimeout(timer);
            keys.press(digit);
          };
          void keys.outcome.then(({ reason, digits }) => {
            if (done || reason === 'cancelled') return;
            if (reason === 'no-input' || (digits.length === 0 && reason !== 'invalid')) {
              finish({ kind: 'no-input' });
              return;
            }
            if (reason === 'invalid' || digits.length < minDigits) {
              finish({ kind: 'no-match' });
              return;
            }
            if (!matcher) {
              finish({ kind: 'answer', result: { exit: 'digits', input: 'dtmf', digits } });
              return;
            }
            const choiceId = matcher.matchDigits(digits);
            finish(choiceId === null ? { kind: 'no-match' } : { kind: 'answer', result: { exit: `choice:${choiceId}`, input: 'dtmf', digits, choiceId, matchedBy: 'digits' } });
          });
        }

        if (takesSpeech) {
          onSpeech = () => {
            heardOverPrompt = playing && !speechCuts;
            // An answer under way holds the first-input time until the caller stops speaking.
            clearTimeout(timer);
          };
          onSpeechEnd = () => {
            // The first-input time runs again from the end of the speech, for its turn to come.
            if (!done && !playing && !keys?.started && !answering) armFirstInput();
          };
          onTurn = (transcript) => {
            // A turn said over a prompt speech may not cut is dropped, as a key pressed over a prompt keys may not cut is,
            // and so is one whose speech began over it and that completes after it.
            if ((playing && !speechCuts) || heardOverPrompt) {
              heardOverPrompt = false;
              return;
            }
            if (!transcript.trim() || keys?.started || answering) return;
            answering = true;
            clearTimeout(timer);
            if (!matcher) {
              // Keys said as words follow the rules keys pressed do (keyRules).
              const said = spokenDigits(transcript, options.language);
              const digits = said === null ? null : keyRules(said);
              if (digits === null) {
                finish({ kind: 'no-match' });
                return;
              }
              finish({ kind: 'answer', result: { exit: 'digits', input: 'speech', digits, transcript } });
              return;
            }
            matcher.matchSpeech(transcript, matching.signal).then(
              (match) => {
                finish(match ? { kind: 'answer', result: { exit: `choice:${match.choiceId}`, input: 'speech', transcript, choiceId: match.choiceId, matchedBy: match.by } } : { kind: 'no-match' });
              },
              () => finish({ kind: 'no-match' }),
            );
          };
        }

        void (async () => {
          if (prompt?.trim()) {
            playing = true;
            // Called at once, as before; the async wrapper turns a synchronous throw into a rejection.
            const text = prompt;
            const played = (async () => io.playPrompt(text, { allowSpeech: speechCuts }))();
            playout = played.then(() => undefined, () => undefined);
            try {
              await played;
            } catch {
              // A prompt a key cut may reject as it is cut; only one still playing failed.
              if (playing && !done) options.logger?.warn('IVR gather prompt failed to play');
            }
            playing = false;
          }
          // A key that came during the prompt started the inter-digit time; an answer said during it ended the try.
          if (!done && !keys?.started && !answering) armFirstInput();
        })();
      });

    let tries = 0;
    let last: 'no-input' | 'no-match' = 'no-input';
    while (tries < maxTries) {
      if (signal?.aborted) return { exit: 'interrupted', input: 'none', tries };
      if (ended) return { exit: 'hangup', input: 'none', tries };
      tries += 1;
      const prompt = tries === 1 ? options.prompt : last === 'no-input' ? options.noInputPrompt ?? options.prompt : options.invalidPrompt ?? options.prompt;
      const outcome = await attempt(prompt);
      if (outcome.kind === 'hangup') return { exit: 'hangup', input: 'none', tries };
      // A prompt the try cut has stopped before the gather goes on or ends; a hangup or an abort ends the wait at once.
      const pending = cutting;
      if (pending) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          void pending.then(resolve);
          if (ended || signal?.aborted) resolve();
        });
        wake = undefined;
      }
      cutting = undefined;
      // A call that ended, or a signal aborted, while the cut settled ends the gather so, whatever the try had taken.
      if (ended) return { exit: 'hangup', input: 'none', tries };
      if (outcome.kind === 'interrupted' || signal?.aborted) return { exit: 'interrupted', input: 'none', tries };
      if (outcome.kind === 'answer') return { ...outcome.result, tries };
      last = outcome.kind;
    }
    return { exit: maxTries === 1 ? last : 'max-tries', input: 'none', tries };
  } finally {
    onKey = onTurn = onSpeech = onSpeechEnd = onEnd = undefined;
    for (const release of releases.splice(0).reverse()) {
      try {
        release();
      } catch {
        // A release that throws leaves the others to run.
      }
    }
  }
}
