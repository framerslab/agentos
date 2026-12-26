/**
 * @module guardrails/guardStream
 *
 * Bounded sliding-window streaming PII and secret redactor for `AsyncIterable<string>`,
 * Web `ReadableStream<string>`, and Web `TransformStream<string, string>`.
 *
 * Enforces the Partition-Equivalence Invariant across arbitrary chunk splits
 * (including 1-byte SSE splits):
 * - Retains raw left context (`leftContextChars: 96`) for cue-gated categories and
 *   word boundaries without re-emitting already-flushed text.
 * - Holds back a bounded tail (`holdbackChars: 256`) plus greedy tail-match extension
 *   for actively growing tokens (`maxTokenChars: 2048`) and PEM blocks (`maxBlockChars: 4096`).
 * - Fails closed into drain mode if an overlong token or unclosed PEM block exceeds its cap,
 *   retaining a 64-char sliding tail during PEM draining so split `-----END ...-----` markers
 *   are detected cleanly.
 * - Never slices inside a UTF-16 surrogate pair (`0xD800..0xDBFF`).
 */

import {
  createPiiGuard,
  formatStandalonePiiMatch,
  type PiiGuard,
  type StandalonePiiCategory,
  type StandalonePiiGuardOptions,
  type StandalonePiiMatch,
  type StandaloneRedactionStyle,
} from './standalonePiiGuard';

/** Non-sensitive summary emitted when a guarded stream completes. */
export interface StreamGuardReceipt {
  chunksIn: number;
  chunksOut: number;
  charsIn: number;
  charsOut: number;
  totalMatches: number;
  secretCount: number;
  piiCount: number;
  countsByCategory: Partial<Record<StandalonePiiCategory, number>>;
  overflowDrains: number;
  processingMs: number;
  mode: 'enforce' | 'dry-run';
}

/** Error thrown by streaming wrappers when `onDetect: 'block'` rejects a stream before leaking sensitive text. */
export class StreamGuardBlockedError extends Error {
  public readonly reasonCode = 'STREAM_BLOCKED' as const;
  public readonly receipt: StreamGuardReceipt;

  constructor(receipt: StreamGuardReceipt, message?: string) {
    super(
      message ??
        `Stream blocked after detecting ${receipt.totalMatches} restricted span(s)`,
    );
    this.name = 'StreamGuardBlockedError';
    this.receipt = receipt;
  }
}

/** Configuration options for {@link StreamingPiiRedactor}, {@link guardStream}, and {@link createGuardTransformStream}. */
export interface StreamGuardOptions {
  /** Existing {@link PiiGuard} instance, or inline options to build one. */
  pii?: PiiGuard | StandalonePiiGuardOptions;
  /** Trailing lookahead window held back while waiting for split tokens. Default `256`. */
  holdbackChars?: number;
  /** Already-emitted raw left context retained for cue-gated recognizers and word boundaries. Default `96`. */
  leftContextChars?: number;
  /** Maximum single-token holdback length before failing closed into delimiter drain mode. Default `2048`. */
  maxTokenChars?: number;
  /** Maximum multi-line PEM block holdback length before failing closed into PEM drain mode. Default `4096`. */
  maxBlockChars?: number;
  /** Override enforcement mode (`'enforce'` or `'dry-run'`). Defaults to the underlying guard's mode. */
  mode?: 'enforce' | 'dry-run';
  /** Action taken when sensitive text is detected in enforce mode (`'redact'` or `'block'`). Default `'redact'`. */
  onDetect?: 'redact' | 'block';
  /** Optional style override for streamed replacements. */
  redactionStyle?: StandaloneRedactionStyle;
  /** Optional callback invoked on every flushed output chunk. */
  onChunk?: (chunk: string) => void;
  /** Optional callback invoked once when the stream finishes flushing. */
  onReceipt?: (receipt: StreamGuardReceipt) => void;
  /** Optional cancellation signal for `guardStream()`. */
  signal?: AbortSignal;
}

const DEFAULT_HOLDBACK_CHARS = 256;
const DEFAULT_LEFT_CONTEXT_CHARS = 96;
const DEFAULT_MAX_TOKEN_CHARS = 2048;
const DEFAULT_MAX_BLOCK_CHARS = 4096;
const PEM_END_TAIL_CHARS = 64;

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,24}PRIVATE KEY-----/;
// Bounded 2-dot pending JWT anchor (P0-2 & P1-9), wide enough to always trigger maxTokenChars cap first
const PENDING_JWT_RE = /(?:^|[\s"'`(=,:])(eyJ[A-Za-z0-9_-]{0,2048}(?:\.[A-Za-z0-9_-]{0,2048}){0,2})$/;
// Bounded pending credentialed database URI
const PENDING_DB_URI_RE =
  /(?:^|[\s"'`(=,])((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s'"]{0,1024})$/i;
// Pending incomplete email anchor for callers using small holdbackChars (e.g. 32)
const PENDING_EMAIL_RE = /(?:^|[\s"'`(<,:])([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{0,253})$/;
// Pending oversized secret prefixes so tokens exceeding recognizer max lengths stay anchored until maxTokenChars
const PENDING_SECRET_SPECS: ReadonlyArray<{ category: StandalonePiiCategory; re: RegExp }> = [
  { category: 'ANTHROPIC_KEY', re: /(?:^|[\s"'`(=,:])(sk-ant-(?:api\d{2}|admin\d{2})-[A-Za-z0-9_-]{16,})$/ },
  { category: 'OPENAI_KEY', re: /(?:^|[\s"'`(=,:])(sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,})$/ },
  { category: 'GITHUB_PAT', re: /(?:^|[\s"'`(=,:])((?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,})$/ },
  { category: 'STRIPE_KEY', re: /(?:^|[\s"'`(=,:])((?:sk_live|rk_live|sk_test|rk_test|whsec)_[A-Za-z0-9]{12,})$/ },
  { category: 'SLACK_TOKEN', re: /(?:^|[\s"'`(=,:])(xox[abprs]-[0-9A-Za-z-]{12,})$/ },
  { category: 'NPM_TOKEN', re: /(?:^|[\s"'`(=,:])(npm_[A-Za-z0-9]{16,})$/ },
  { category: 'HUGGINGFACE_TOKEN', re: /(?:^|[\s"'`(=,:])(hf_[A-Za-z0-9]{16,})$/ },
  { category: 'DOCKER_PAT', re: /(?:^|[\s"'`(=,:])(dckr_pat_[A-Za-z0-9_-]{16,})$/ },
  { category: 'DIGITALOCEAN_TOKEN', re: /(?:^|[\s"'`(=,:])(dop_v1_[0-9a-f]{16,})$/ },
  { category: 'SENDGRID_KEY', re: /(?:^|[\s"'`(=,:])(SG\.[A-Za-z0-9_.-]{16,})$/ },
];
// Partial prefix fragments in trailing 28 chars that could start a secret or PEM header
const PARTIAL_PREFIX_FRAGMENTS: readonly string[] = [
  '-----BEGIN',
  '-----BEGI',
  '-----BEG',
  '-----BE',
  '-----B',
  '-----',
  '----',
  '---',
  'github_pat_',
  'github_pat',
  'github_pa',
  'github_p',
  'github_',
  'sk-proj-',
  'sk-proj',
  'sk-pro',
  'sk-pr',
  'sk-ant-',
  'sk-ant',
  'sk-an',
  'sk-svcacct-',
  'sk-svcacct',
  'sk-admin-',
  'sk-admin',
  'sk_live_',
  'sk_live',
  'sk_test_',
  'sk_test',
  'rk_live_',
  'rk_live',
  'whsec_',
  'dckr_pat_',
  'dckr_pat',
  'dop_v1_',
  'postgres://',
  'postgresql://',
  'mongodb+srv://',
  'mongodb://',
  'mysql://',
  'redis://',
  'rediss://',
  'amqp://',
  'amqps://',
  'Bearer ',
  'AKIA',
  'ASIA',
  'AIza',
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'xoxb-',
  'xoxp-',
  'xoxa-',
  'xoxr-',
  'xoxs-',
  'npm_',
  'hf_',
  'SG.',
];

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function isPiiGuardInstance(val: unknown): val is PiiGuard {
  return (
    Boolean(val) &&
    typeof val === 'object' &&
    typeof (val as PiiGuard).scan === 'function' &&
    typeof (val as PiiGuard).redact === 'function'
  );
}

function findLastPemHeaderWithoutEnd(text: string): number {
  PEM_BEGIN_RE.lastIndex = 0;
  let lastOpen = -1;
  let m: RegExpExecArray | null;
  while ((m = PEM_BEGIN_RE.exec(text)) !== null) {
    const after = text.slice(m.index + m[0].length);
    if (!PEM_END_RE.test(after)) {
      lastOpen = m.index;
    }
  }
  return lastOpen;
}

function findPartialPrefixHoldStart(text: string, minStart: number): number {
  const tailWindow = Math.min(text.length, 48);
  const startScan = Math.max(minStart, text.length - tailWindow);
  const tail = text.slice(startScan);
  const tailLower = tail.toLowerCase();
  let earliest = -1;

  for (let i = 0; i < PARTIAL_PREFIX_FRAGMENTS.length; i += 1) {
    const frag = PARTIAL_PREFIX_FRAGMENTS[i];
    const fragLower = frag.toLowerCase();
    // Check if the tail ends with a prefix of length >= 2 of `frag`
    const maxK = Math.min(frag.length, tail.length);
    for (let k = maxK; k >= 2; k -= 1) {
      if (tailLower.endsWith(fragLower.slice(0, k))) {
        const candidateStart = text.length - k;
        if (candidateStart >= minStart && (earliest === -1 || candidateStart < earliest)) {
          earliest = candidateStart;
        }
        break;
      }
    }
  }
  return earliest;
}

function adjustSurrogateBoundary(text: string, cut: number): number {
  if (cut <= 0 || cut >= text.length) return cut;
  const prevCode = text.charCodeAt(cut - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    return cut - 1;
  }
  return cut;
}

/**
 * Stateful bounded-lookahead streaming PII and secret redactor.
 *
 * Call {@link push} for each arriving text delta and {@link flush} once on stream end.
 */
export class StreamingPiiRedactor {
  private readonly pii: PiiGuard;
  private readonly holdbackChars: number;
  private readonly leftContextChars: number;
  private readonly maxTokenChars: number;
  private readonly maxBlockChars: number;
  private readonly mode: 'enforce' | 'dry-run';
  private readonly onDetect: 'redact' | 'block';
  private readonly redactionStyle: StandaloneRedactionStyle;
  private readonly onChunk?: (chunk: string) => void;
  private readonly onReceipt?: (receipt: StreamGuardReceipt) => void;

  private leftContext = '';
  private buffer = '';
  private drainMode: 'none' | 'pem' | 'token' | 'jwt' | 'uri' = 'none';
  private drainTail = '';
  private receiptEmitted = false;
  private chunksIn = 0;
  private chunksOut = 0;
  private charsIn = 0;
  private charsOut = 0;
  private totalMatches = 0;
  private secretCount = 0;
  private piiCount = 0;
  private overflowDrains = 0;
  private processingMs = 0;
  private readonly countsByCategory: Partial<Record<StandalonePiiCategory, number>> = {};

  constructor(options: StreamGuardOptions = {}) {
    this.pii = isPiiGuardInstance(options.pii)
      ? options.pii
      : createPiiGuard(options.pii ?? {});
    this.holdbackChars = Math.max(32, options.holdbackChars ?? DEFAULT_HOLDBACK_CHARS);
    this.leftContextChars = Math.max(48, options.leftContextChars ?? DEFAULT_LEFT_CONTEXT_CHARS);
    this.maxTokenChars = Math.max(this.holdbackChars, options.maxTokenChars ?? DEFAULT_MAX_TOKEN_CHARS);
    this.maxBlockChars = Math.max(this.maxTokenChars, options.maxBlockChars ?? DEFAULT_MAX_BLOCK_CHARS);
    this.mode = options.mode ?? this.pii.mode;
    this.onDetect = options.onDetect ?? 'redact';
    this.redactionStyle = options.redactionStyle ?? this.pii.redactionStyle;
    this.onChunk = options.onChunk;
    this.onReceipt = options.onReceipt;
  }

  /** Push one incoming delta chunk and receive the safely flushable redacted prefix (`''` while holding). */
  public push(chunk: string): string {
    const t0 = nowMs();
    this.chunksIn += 1;
    if (!chunk) {
      this.processingMs += nowMs() - t0;
      return '';
    }
    this.charsIn += chunk.length;

    let incoming = chunk;
    if (this.drainMode !== 'none') {
      incoming = this.consumeDrain(incoming);
      if (!incoming) {
        this.processingMs += nowMs() - t0;
        return '';
      }
    }

    this.buffer += incoming;
    const emitted = this.drainSafePrefix();
    this.processingMs += nowMs() - t0;
    if (emitted.length > 0) {
      this.chunksOut += 1;
      this.charsOut += emitted.length;
      if (this.onChunk) this.onChunk(emitted);
    }
    return emitted;
  }

  /** Flush all remaining buffered text at EOF and return the final sanitized chunk. */
  public flush(): string {
    const t0 = nowMs();
    let emitted = '';

    if (this.drainMode !== 'none') {
      // Fail closed: discard any residual drained secret bytes at EOF
      this.drainMode = 'none';
      this.drainTail = '';
    }

    if (this.buffer.length > 0) {
      const scanWindow = this.leftContext + this.buffer;
      const baseOffset = this.leftContext.length;
      const scanned = this.pii.scan(scanWindow);
      const bufferMatches = scanned.matches.filter((m) => m.start >= baseOffset);
      if (this.onDetect === 'block' && this.mode === 'enforce' && bufferMatches.length > 0) {
        this.recordMatches(bufferMatches);
        this.buffer = '';
        this.processingMs += nowMs() - t0;
        const receipt = this.getReceipt();
        this.emitReceiptOnce(receipt);
        throw new StreamGuardBlockedError(receipt);
      }
      emitted = this.applyBufferRedactions(this.buffer, bufferMatches, baseOffset);
      this.recordMatches(bufferMatches);
      this.leftContext = (this.leftContext + this.buffer).slice(-this.leftContextChars);
      this.buffer = '';
    }

    this.processingMs += nowMs() - t0;
    if (emitted.length > 0) {
      this.chunksOut += 1;
      this.charsOut += emitted.length;
      if (this.onChunk) this.onChunk(emitted);
    }
    this.emitReceiptOnce(this.getReceipt());
    return emitted;
  }

  private emitReceiptOnce(receipt: StreamGuardReceipt): void {
    if (this.receiptEmitted) return;
    this.receiptEmitted = true;
    if (this.onReceipt) {
      this.onReceipt(receipt);
    }
  }

  /** Return the non-sensitive cumulative audit receipt for this stream. */
  public getReceipt(): StreamGuardReceipt {
    return {
      chunksIn: this.chunksIn,
      chunksOut: this.chunksOut,
      charsIn: this.charsIn,
      charsOut: this.charsOut,
      totalMatches: this.totalMatches,
      secretCount: this.secretCount,
      piiCount: this.piiCount,
      countsByCategory: { ...this.countsByCategory },
      overflowDrains: this.overflowDrains,
      processingMs: Number(this.processingMs.toFixed(4)),
      mode: this.mode,
    };
  }

  private consumeDrain(incoming: string): string {
    if (this.drainMode === 'pem') {
      const combined = this.drainTail + incoming;
      const endMatch = PEM_END_RE.exec(combined);
      if (endMatch) {
        const afterEnd = combined.slice(endMatch.index + endMatch[0].length);
        this.drainMode = 'none';
        this.drainTail = '';
        return afterEnd;
      }
      // Retain a 64-char marker tail so 1-char splits across -----END...----- always match (P1-7)
      this.drainTail = combined.slice(-PEM_END_TAIL_CHARS);
      return '';
    }

    // Token/JWT/URI drain: stop at the first character outside the token alphabet so trailing punctuation/text survives
    const stopRe =
      this.drainMode === 'uri'
        ? /[\s"'`<>()[\]{},;]/
        : this.drainMode === 'jwt'
          ? /[^A-Za-z0-9_.\-+/=]/
          : /[^A-Za-z0-9_\-+/=]/;
    const delimIdx = incoming.search(stopRe);
    if (delimIdx === -1) {
      return '';
    }
    this.drainMode = 'none';
    this.drainTail = '';
    return incoming.slice(delimIdx);
  }

  private drainSafePrefix(): string {
    const scanWindow = this.leftContext + this.buffer;
    const baseOffset = this.leftContext.length;
    const scanned = this.pii.scan(scanWindow);
    const bufferMatches = scanned.matches.filter((m) => m.start >= baseOffset);

    let safeCut = Math.max(0, this.buffer.length - this.holdbackChars);

    // 1. Check unclosed PEM header first (may span up to maxBlockChars), gated on active category
    const openPemWinIdx = this.pii.categories.has('PEM_PRIVATE_KEY')
      ? findLastPemHeaderWithoutEnd(scanWindow)
      : -1;
    if (openPemWinIdx >= baseOffset) {
      const relPemStart = openPemWinIdx - baseOffset;
      const pemLen = this.buffer.length - relPemStart;
      if (pemLen >= this.maxBlockChars) {
        const prefixRaw = this.buffer.slice(0, relPemStart);
        const prefixMatches = bufferMatches.filter((m) => m.end <= openPemWinIdx);
        this.recordMatches(prefixMatches);
        this.recordOverflowCategory('PEM_PRIVATE_KEY', true);
        if (this.mode === 'dry-run') {
          const rawAll = this.buffer;
          this.leftContext = (this.leftContext + rawAll).slice(-this.leftContextChars);
          this.buffer = '';
          return rawAll;
        }
        if (this.onDetect === 'block') {
          this.buffer = '';
          const receipt = this.getReceipt();
          this.emitReceiptOnce(receipt);
          throw new StreamGuardBlockedError(receipt);
        }
        // Fail closed on oversized unclosed PEM block (P0-3 / P0-4 / P1-7)
        const prefixOut = this.applyBufferRedactions(prefixRaw, prefixMatches, baseOffset);
        this.drainTail = this.buffer.slice(-PEM_END_TAIL_CHARS);
        this.drainMode = 'pem';
        this.leftContext = (this.leftContext + prefixRaw).slice(-this.leftContextChars);
        this.buffer = '';
        return `${prefixOut}[PEM_PRIVATE_KEY_REDACTED]`;
      }
      safeCut = Math.min(safeCut, relPemStart);
    }

    // 2. Check actively growing tail matches touching scanWindow.length (P0-3)
    for (let i = 0; i < bufferMatches.length; i += 1) {
      const m = bufferMatches[i];
      if (m.end === scanWindow.length) {
        const relStart = m.start - baseOffset;
        const cap = m.category === 'PEM_PRIVATE_KEY' ? this.maxBlockChars : this.maxTokenChars;
        if (m.end - m.start >= cap) {
          const prefixRaw = this.buffer.slice(0, relStart);
          const prefixMatches = bufferMatches.filter((pm) => pm.end <= m.start);
          this.recordMatches(prefixMatches);
          this.recordOverflowCategory(m.category, m.isSecret);
          if (this.mode === 'dry-run') {
            const rawAll = this.buffer;
            this.leftContext = (this.leftContext + rawAll).slice(-this.leftContextChars);
            this.buffer = '';
            return rawAll;
          }
          if (this.onDetect === 'block') {
            this.buffer = '';
            const receipt = this.getReceipt();
            this.emitReceiptOnce(receipt);
            throw new StreamGuardBlockedError(receipt);
          }
          const prefixOut = this.applyBufferRedactions(prefixRaw, prefixMatches, baseOffset);
          this.drainMode =
            m.category === 'PEM_PRIVATE_KEY'
              ? 'pem'
              : m.category === 'DATABASE_URI'
                ? 'uri'
                : m.category === 'JWT_BEARER'
                  ? 'jwt'
                  : 'token';
          this.drainTail = m.category === 'PEM_PRIVATE_KEY' ? this.buffer.slice(-PEM_END_TAIL_CHARS) : '';
          this.leftContext = (this.leftContext + prefixRaw).slice(-this.leftContextChars);
          this.buffer = '';
          const placeholder = m.isSecret ? `[${m.category}_REDACTED]` : `[${m.category}]`;
          return `${prefixOut}${placeholder}`;
        }
        safeCut = Math.min(safeCut, relStart);
      }
    }

    // 3. Check pending multi-part JWT (bounded 2-dot, P0-2), credentialed DB URI, oversized secret prefixes, & incomplete emails
    const jwtPending = this.pii.categories.has('JWT_BEARER') ? PENDING_JWT_RE.exec(scanWindow) : null;
    if (jwtPending && jwtPending[1]) {
      const tokenStart = scanWindow.length - jwtPending[1].length;
      if (tokenStart >= baseOffset) {
        const relStart = tokenStart - baseOffset;
        if (jwtPending[1].length >= this.maxTokenChars) {
          const prefixRaw = this.buffer.slice(0, relStart);
          const prefixMatches = bufferMatches.filter((pm) => pm.end <= tokenStart);
          this.recordMatches(prefixMatches);
          this.recordOverflowCategory('JWT_BEARER', true);
          if (this.mode === 'dry-run') {
            const rawAll = this.buffer;
            this.leftContext = (this.leftContext + rawAll).slice(-this.leftContextChars);
            this.buffer = '';
            return rawAll;
          }
          if (this.onDetect === 'block') {
            this.buffer = '';
            const receipt = this.getReceipt();
            this.emitReceiptOnce(receipt);
            throw new StreamGuardBlockedError(receipt);
          }
          const prefixOut = this.applyBufferRedactions(prefixRaw, prefixMatches, baseOffset);
          this.drainMode = 'jwt';
          this.leftContext = (this.leftContext + prefixRaw).slice(-this.leftContextChars);
          this.buffer = '';
          return `${prefixOut}[JWT_BEARER_REDACTED]`;
        }
        safeCut = Math.min(safeCut, relStart);
      }
    }

    const dbPending = this.pii.categories.has('DATABASE_URI') ? PENDING_DB_URI_RE.exec(scanWindow) : null;
    if (dbPending && dbPending[1]) {
      const uriStart = scanWindow.length - dbPending[1].length;
      if (uriStart >= baseOffset) {
        const relStart = uriStart - baseOffset;
        if (dbPending[1].length >= 1024) {
          const prefixRaw = this.buffer.slice(0, relStart);
          const prefixMatches = bufferMatches.filter((pm) => pm.end <= uriStart);
          this.recordMatches(prefixMatches);
          this.recordOverflowCategory('DATABASE_URI', true);
          if (this.mode === 'dry-run') {
            const rawAll = this.buffer;
            this.leftContext = (this.leftContext + rawAll).slice(-this.leftContextChars);
            this.buffer = '';
            return rawAll;
          }
          if (this.onDetect === 'block') {
            this.buffer = '';
            const receipt = this.getReceipt();
            this.emitReceiptOnce(receipt);
            throw new StreamGuardBlockedError(receipt);
          }
          const prefixOut = this.applyBufferRedactions(prefixRaw, prefixMatches, baseOffset);
          this.drainMode = 'uri';
          this.leftContext = (this.leftContext + prefixRaw).slice(-this.leftContextChars);
          this.buffer = '';
          return `${prefixOut}[DATABASE_URI_REDACTED]`;
        }
        safeCut = Math.min(safeCut, relStart);
      }
    }

    // Pending oversized secret prefix anchors (independent of recognizer max body length)
    for (let i = 0; i < PENDING_SECRET_SPECS.length; i += 1) {
      const spec = PENDING_SECRET_SPECS[i];
      if (!this.pii.categories.has(spec.category)) continue;
      const secretPending = spec.re.exec(scanWindow);
      if (secretPending && secretPending[1]) {
        const tokenStart = scanWindow.length - secretPending[1].length;
        if (tokenStart >= baseOffset) {
          const relStart = tokenStart - baseOffset;
          if (secretPending[1].length >= this.maxTokenChars) {
            const prefixRaw = this.buffer.slice(0, relStart);
            const prefixMatches = bufferMatches.filter((pm) => pm.end <= tokenStart);
            this.recordMatches(prefixMatches);
            this.recordOverflowCategory(spec.category, true);
            if (this.mode === 'dry-run') {
              const rawAll = this.buffer;
              this.leftContext = (this.leftContext + rawAll).slice(-this.leftContextChars);
              this.buffer = '';
              return rawAll;
            }
            if (this.onDetect === 'block') {
              this.buffer = '';
              const receipt = this.getReceipt();
              this.emitReceiptOnce(receipt);
              throw new StreamGuardBlockedError(receipt);
            }
            const prefixOut = this.applyBufferRedactions(prefixRaw, prefixMatches, baseOffset);
            this.drainMode = spec.category === 'SENDGRID_KEY' ? 'jwt' : 'token';
            this.leftContext = (this.leftContext + prefixRaw).slice(-this.leftContextChars);
            this.buffer = '';
            return `${prefixOut}[${spec.category}_REDACTED]`;
          }
          safeCut = Math.min(safeCut, relStart);
        }
        break;
      }
    }

    // Pending incomplete email anchor for small holdbackChars values
    if (this.pii.categories.has('EMAIL')) {
      const emailPending = PENDING_EMAIL_RE.exec(scanWindow);
      if (emailPending && emailPending[1]) {
        const tokenStart = scanWindow.length - emailPending[1].length;
        if (tokenStart >= baseOffset && emailPending[1].length < Math.min(this.maxTokenChars, 320)) {
          safeCut = Math.min(safeCut, tokenStart - baseOffset);
        }
      }
    }

    // 4. Partial secret/header prefix hold in trailing 48 chars
    const partialStart = findPartialPrefixHoldStart(scanWindow, baseOffset);
    if (partialStart !== -1) {
      safeCut = Math.min(safeCut, partialStart - baseOffset);
    }

    // Clamp ceiling from all active anchors (PEM, tail matches, JWT/DB URI, partial prefixes)
    // so step 5 can never advance safeCut past an unclosed PEM header (e.g. PRIVATE_KEY="-----BEGIN...).
    const anchorCeiling = safeCut;

    // 5. Never split across a completed match, active immune span, or contiguous word token
    if (safeCut > 0) {
      const cutInWindow = baseOffset + safeCut;
      for (let i = 0; i < bufferMatches.length; i += 1) {
        const m = bufferMatches[i];
        if (m.start < cutInWindow && m.end > cutInWindow) {
          const matchEndRel = m.end - baseOffset;
          if (m.end < scanWindow.length && matchEndRel <= anchorCeiling) {
            safeCut = matchEndRel;
          } else {
            safeCut = Math.min(safeCut, m.start - baseOffset);
          }
          break;
        }
      }
      const nextCutInWindow = baseOffset + safeCut;
      for (let i = 0; i < scanned.immuneSpans.length; i += 1) {
        const s = scanned.immuneSpans[i];
        if (s.start < nextCutInWindow && s.end > nextCutInWindow && s.start >= baseOffset) {
          if (s.end - s.start <= 128) {
            safeCut = Math.min(safeCut, s.start - baseOffset);
          }
          break;
        }
      }
      // Avoid slicing mid-word inside long alphanumeric/numeric tokens (prevents synthetic \b false positives),
      // then re-check match boundaries so token rewind can never split an already-detected match (e.g. alice@acme.io-xxxx...).
      if (
        safeCut > 0 &&
        safeCut < this.buffer.length &&
        /[A-Za-z0-9._%+-]/.test(this.buffer[safeCut - 1]) &&
        /[A-Za-z0-9._%+-]/.test(this.buffer[safeCut])
      ) {
        let probe = safeCut;
        while (
          probe > 0 &&
          /[A-Za-z0-9._%+-]/.test(this.buffer[probe - 1]) &&
          safeCut - probe < this.maxTokenChars
        ) {
          probe -= 1;
        }
        if (safeCut - probe < this.maxTokenChars) {
          safeCut = probe;
        }
      }
      if (safeCut > 0) {
        const postRewindCut = baseOffset + safeCut;
        for (let i = 0; i < bufferMatches.length; i += 1) {
          const m = bufferMatches[i];
          if (m.start < postRewindCut && m.end > postRewindCut) {
            const matchEndRel = m.end - baseOffset;
            if (m.end < scanWindow.length && matchEndRel <= anchorCeiling) {
              safeCut = matchEndRel;
            } else {
              safeCut = Math.min(safeCut, m.start - baseOffset);
            }
            break;
          }
        }
      }
    }

    // 6. UTF-16 surrogate pair boundary guard
    safeCut = adjustSurrogateBoundary(this.buffer, safeCut);

    // In enforce + block mode, reject as soon as any complete match enters the buffer
    if (this.onDetect === 'block' && this.mode === 'enforce') {
      const completedMatches = bufferMatches.filter((m) => m.end < scanWindow.length);
      if (completedMatches.length > 0) {
        this.recordMatches(completedMatches);
        this.buffer = '';
        const receipt = this.getReceipt();
        this.emitReceiptOnce(receipt);
        throw new StreamGuardBlockedError(receipt);
      }
    }

    if (safeCut <= 0) {
      return '';
    }

    const prefixRaw = this.buffer.slice(0, safeCut);
    const cutInWindow = baseOffset + safeCut;
    const prefixMatches = bufferMatches.filter((m) => m.end <= cutInWindow);
    if (this.onDetect === 'block' && this.mode === 'enforce' && prefixMatches.length > 0) {
      this.recordMatches(prefixMatches);
      this.buffer = '';
      const receipt = this.getReceipt();
      this.emitReceiptOnce(receipt);
      throw new StreamGuardBlockedError(receipt);
    }
    const emitted = this.applyBufferRedactions(prefixRaw, prefixMatches, baseOffset);
    this.recordMatches(prefixMatches);
    this.leftContext = (this.leftContext + prefixRaw).slice(-this.leftContextChars);
    this.buffer = this.buffer.slice(safeCut);
    return emitted;
  }

  private applyBufferRedactions(
    rawSlice: string,
    matches: readonly StandalonePiiMatch[],
    baseOffset: number,
  ): string {
    if (matches.length === 0 || this.mode === 'dry-run') {
      return rawSlice;
    }
    let out = '';
    let cursor = 0;
    for (let i = 0; i < matches.length; i += 1) {
      const m = matches[i];
      const relStart = m.start - baseOffset;
      const relEnd = m.end - baseOffset;
      if (relStart < cursor || relEnd > rawSlice.length) continue;
      out += rawSlice.slice(cursor, relStart);
      out += formatStandalonePiiMatch(m, this.redactionStyle, this.pii.vault, this.pii.vault.enabled);
      cursor = relEnd;
    }
    out += rawSlice.slice(cursor);
    return out;
  }

  private recordMatches(matches: readonly StandalonePiiMatch[]): void {
    for (let i = 0; i < matches.length; i += 1) {
      const m = matches[i];
      this.totalMatches += 1;
      if (m.isSecret) this.secretCount += 1;
      else this.piiCount += 1;
      this.countsByCategory[m.category] = (this.countsByCategory[m.category] ?? 0) + 1;
    }
  }

  private recordOverflowCategory(category: StandalonePiiCategory, isSecret: boolean): void {
    this.overflowDrains += 1;
    this.totalMatches += 1;
    if (isSecret) this.secretCount += 1;
    else this.piiCount += 1;
    this.countsByCategory[category] = (this.countsByCategory[category] ?? 0) + 1;
  }
}

function isReadableStream(source: unknown): source is ReadableStream<string> {
  return (
    Boolean(source) &&
    typeof source === 'object' &&
    typeof (source as ReadableStream<string>).getReader === 'function'
  );
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('guardStream aborted');
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    onAbort?.();
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = (): void => {
      onAbort?.();
      reject(abortError(signal));
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', handleAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', handleAbort);
        reject(err);
      },
    );
  });
}

/**
 * Wrap any `AsyncIterable<string>` or Web `ReadableStream<string>` with zero-leak
 * bounded-lookahead PII and secret redaction.
 *
 * Works directly with OpenAI SDK streams, Anthropic SDK streams, Vercel AI SDK `textStream`,
 * LangGraph stream events, MCP streaming responses, and Cloudflare Workers.
 */
export async function* guardStream(
  source: AsyncIterable<string> | ReadableStream<string>,
  options: StreamGuardOptions = {},
): AsyncGenerator<string, StreamGuardReceipt, void> {
  const redactor = new StreamingPiiRedactor(options);
  const signal = options.signal;

  if (signal?.aborted) {
    if (isReadableStream(source)) {
      const r = source.getReader();
      await r.cancel(signal.reason).catch(() => undefined);
      r.releaseLock();
    }
    throw abortError(signal);
  }

  if (isReadableStream(source)) {
    const reader = source.getReader();
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel(signal.reason).catch(() => undefined);
          throw abortError(signal);
        }
        const { done, value } = await raceWithAbort(reader.read(), signal, () => {
          void reader.cancel(signal?.reason).catch(() => undefined);
        });
        if (done) break;
        if (typeof value === 'string') {
          const out = redactor.push(value);
          if (out.length > 0) yield out;
        }
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const iter = source[Symbol.asyncIterator]();
    try {
      while (true) {
        if (signal?.aborted) {
          await iter.return?.().catch(() => undefined);
          throw abortError(signal);
        }
        const { done, value } = await raceWithAbort(iter.next(), signal, () => {
          void iter.return?.().catch(() => undefined);
        });
        if (done) break;
        if (typeof value === 'string') {
          const out = redactor.push(value);
          if (out.length > 0) yield out;
        }
      }
    } finally {
      if (signal?.aborted) {
        await iter.return?.().catch(() => undefined);
      }
    }
  }

  const tail = redactor.flush();
  if (tail.length > 0) yield tail;
  return redactor.getReceipt();
}

/**
 * Create a standard Web `TransformStream<string, string>` backed by {@link StreamingPiiRedactor}
 * for `response.body.pipeThrough(new TextDecoderStream()).pipeThrough(createGuardTransformStream())`.
 */
export function createGuardTransformStream(
  options: StreamGuardOptions = {},
): TransformStream<string, string> {
  const redactor = new StreamingPiiRedactor(options);
  return new TransformStream<string, string>({
    transform(chunk, controller) {
      if (typeof chunk === 'string' && chunk.length > 0) {
        const out = redactor.push(chunk);
        if (out.length > 0) controller.enqueue(out);
      }
    },
    flush(controller) {
      const tail = redactor.flush();
      if (tail.length > 0) controller.enqueue(tail);
    },
  });
}
