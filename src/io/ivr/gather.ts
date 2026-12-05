/**
 * @fileoverview The keys of one gather attempt: a buffer with the end conditions and timers of a carrier's gather
 * (Twilio `<Gather>`, Plivo `<GetInput>`, Telnyx `gather`), run by the library on any transport that reports keys.
 *
 * @module @framers/agentos/io/ivr/gather
 */

/** When a digit gather ends. Defaults follow the carriers' gathers. */
export interface DigitGatherOptions {
  /** Ends the gather once this many keys are in (no default: unbounded). */
  numDigits?: number;
  /** Keys an inter-digit timeout needs to end with the keys; fewer end as `no-input` (default 1; from 1 to `numDigits`). */
  minDigits?: number;
  /** The key that ends the gather and is not kept (default `#`; `''` turns it off). It ends the gather even when `validDigits` leaves it out. */
  finishOnKey?: string;
  /** Keys the gather accepts; any other but `finishOnKey` ends it as `invalid` (default `0123456789*#`). */
  validDigits?: string;
  /** Time for the first key, counted from {@link DigitGather.start} (default 5000 ms). */
  firstInputTimeoutMs?: number;
  /** Time between keys once one is in (default 5000 ms). */
  interDigitTimeoutMs?: number;
}

/** How a digit gather ended. Keys are caller content: never log them. */
export interface DigitGatherOutcome {
  /**
   * `complete`: `numDigits` keys came in. `finish-key`: the caller pressed `finishOnKey`. `timeout`: the inter-digit
   * time passed with at least `minDigits` keys. `no-input`: no key came in time, or too few before the timeout.
   * `invalid`: a key outside `validDigits`. `cancelled`: {@link DigitGather.cancel}.
   */
  reason: 'complete' | 'finish-key' | 'timeout' | 'no-input' | 'invalid' | 'cancelled';
  /** The keys gathered, without `finishOnKey`. */
  digits: string;
}

/** One gather attempt's keys. */
export interface DigitGather {
  /**
   * Starts the first-input timer. Call it once the prompt has played: a key pressed while the prompt plays is taken
   * and starts the inter-digit timer, and the first-input timer then never starts.
   */
  start(): void;
  /** Takes one key. Keys after the gather ended are ignored. */
  press(digit: string): void;
  /** Ends the gather as `cancelled` (a hangup, an abort). */
  cancel(): void;
  /** Settles once, when the gather ends. */
  readonly outcome: Promise<DigitGatherOutcome>;
  /** Whether a key came in, so a prompt still playing can be cut. */
  readonly started: boolean;
}

/** The longest delay a timer can wait, in ms (2^31 - 1). */
const MAX_TIMER_MS = 2147483647;

/**
 * Creates the keys of one gather attempt.
 *
 * @example
 * ```typescript
 * const gather = createDigitGather({ numDigits: 4 });
 * transport.on('dtmf', ({ digit }) => gather.press(digit));
 * await prompt.played;
 * gather.start();
 * const { reason, digits } = await gather.outcome;
 * ```
 */
export function createDigitGather(options: DigitGatherOptions = {}): DigitGather {
  const numDigits = options.numDigits;
  const minDigits = options.minDigits ?? 1;
  if (!Number.isSafeInteger(minDigits) || minDigits < 1 || (numDigits !== undefined && minDigits > numDigits)) {
    throw new RangeError('createDigitGather: minDigits must be a whole number from 1 to numDigits');
  }
  const finishOnKey = options.finishOnKey ?? '#';
  const validDigits = options.validDigits ?? '0123456789*#';
  const firstInputTimeoutMs = options.firstInputTimeoutMs ?? 5000;
  const interDigitTimeoutMs = options.interDigitTimeoutMs ?? 5000;
  for (const [name, value] of [['numDigits', numDigits], ['firstInputTimeoutMs', firstInputTimeoutMs], ['interDigitTimeoutMs', interDigitTimeoutMs]] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < (name === 'numDigits' ? 1 : 0))) throw new RangeError(`createDigitGather: ${name} must be a whole number`);
    // A timer cannot wait longer than this; a longer delay would fire after 1 ms and end the gather at once.
    if (name !== 'numDigits' && value !== undefined && value > MAX_TIMER_MS) throw new RangeError(`createDigitGather: ${name} must be at most ${MAX_TIMER_MS} ms`);
  }
  if (finishOnKey.length > 1) throw new RangeError('createDigitGather: finishOnKey is one key or empty');

  let digits = '';
  let ended = false;
  let keyed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settle!: (outcome: DigitGatherOutcome) => void;
  const outcome = new Promise<DigitGatherOutcome>((resolve) => { settle = resolve; });

  const end = (reason: DigitGatherOutcome['reason']): void => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    settle({ reason, digits });
  };
  const arm = (ms: number, onTimeout: () => void): void => {
    clearTimeout(timer);
    timer = setTimeout(onTimeout, ms);
  };
  const interDigitTimeout = (): void => end(digits.length >= minDigits ? 'timeout' : 'no-input');

  return {
    outcome,
    get started() { return keyed; },
    start() {
      if (ended || keyed) return;
      arm(firstInputTimeoutMs, () => end('no-input'));
    },
    press(digit) {
      if (ended) return;
      keyed = true;
      if (finishOnKey && digit === finishOnKey) {
        end('finish-key');
        return;
      }
      if (digit.length !== 1 || !validDigits.includes(digit)) {
        end('invalid');
        return;
      }
      digits += digit;
      if (numDigits !== undefined && digits.length >= numDigits) {
        end('complete');
        return;
      }
      arm(interDigitTimeoutMs, interDigitTimeout);
    },
    cancel() {
      end('cancelled');
    },
  };
}
