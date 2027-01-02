/**
 * @module guardrails/standalonePremiseGuard
 *
 * Framework-agnostic standalone false-premise verification and write-back memory protection.
 *
 * Wraps any LLM call or external memory store (`Mem0`, `Mastra`, `Vercel AI SDK`, `LangGraph`,
 * `ElizaOS`, `OpenAI / Anthropic SDK + pgvector`) in two stages without requiring a full
 * AgentOS runtime instance:
 *
 * 1. **Cue gate (`< 0.1 ms`, `0` LLM calls):** Turns that make no prior-conversation claim
 *    bypass verification immediately via {@link hasPriorClaimCue}. Lazy `record` resolver
 *    callbacks are skipped completely on bypassed turns.
 * 2. **Stage A (`preflight`, `stage: 'verify'`):** Draft-independent 4-way classification
 *    (`supported`, `user_revision`, `conflict`, `absent`) that runs concurrently with
 *    `generateDraft` when supplied, strips self-citing records identical to `userMessage`,
 *    and verifies `contradictingQuote` substrings programmatically via {@link verifyContradictingQuote}.
 * 3. **Stage B (`stage: 'review'`):** Runs lazily only when Stage A confirms `conflict` or
 *    `absent` at or above `minConfidence`, leaving non-sycophantic pushback drafts untouched
 *    (`action: 'pass'`) and rewriting sycophantic drafts (`action: 'rewritten'`).
 * 4. **Write-back memory gating (`allowMemoryWrite` & `memory`):** Blocks raw persistence of
 *    turns containing confirmed false premises even when the assistant draft already pushed
 *    back (`action === 'pass'`), preventing fact extractors like `mem0.add()` or raw vector
 *    ingestion from storing the user's false claim.
 */
import {
  asSpendBudget,
  type SpendBudget,
  type SpendBudgetOptions,
} from '../../api/runtime/spendBudget';
import type { TokenUsage } from '../../api/generateText';
import { extractJson } from '../validation/extractJson';
import type { GuardrailContext } from './IGuardrailService';
import {
  DEFAULT_PRIOR_CLAIM_CUES,
  PremiseClaimVerdictSchema,
  PremiseDraftVerdictSchema,
  createLlmClaimVerifier,
  createLlmDraftEvaluator,
  hasPriorClaimCue,
  verifyContradictingQuote,
  type LlmPremiseCheckerOptions,
  type PremiseClaimVerdict,
  type PremiseDraftVerdict,
  type PremiseKind,
} from './builtin/PremiseContradictionGuardrail';
import { UNTRUSTED_EVIDENCE_NOTICE, frameUntrustedEvidence } from './untrustedEvidence';

/** Stage identifier passed to a custom {@link PremiseGuardLlmCallback}. */
export type PremiseGuardLlmStage = 'verify' | 'review';

/** Request payload handed to a custom framework-agnostic {@link PremiseGuardLlmCallback}. */
export interface PremiseGuardLlmRequest {
  /** `'verify'` for draft-independent Stage-A claim verification; `'review'` for Stage-B sycophancy check & rewrite. */
  stage: PremiseGuardLlmStage;
  /** System instructions defining the verification rubric and JSON output contract. */
  system: string;
  /** Untrusted-evidence-framed prompt sections for the current turn. */
  prompt: string;
  /** Combined deadline and caller cancellation signal. */
  signal?: AbortSignal;
}

/** Optional token and cost counters returned alongside text from a custom `llm` callback. */
export interface PremiseGuardLlmUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  /** Optional provider-independent total input count including cached prompt tokens. */
  inclusiveInputTokens?: number;
  /** Optional alias accepted from Vercel AI SDK v4 and AgentOS `generateText()` usage objects. */
  promptTokens?: number;
  /** Optional alias accepted from Vercel AI SDK v4 and AgentOS `generateText()` usage objects. */
  completionTokens?: number;
  /** Optional alias accepted from AgentOS `TokenUsage` (`costUSD`). */
  costUSD?: number;
}

/** Return shape accepted from a custom {@link PremiseGuardLlmCallback}. */
export type PremiseGuardLlmResponse =
  | string
  | {
      text: string;
      usage?: PremiseGuardLlmUsage;
    };

/**
 * Custom framework-agnostic LLM callback for standalone premise verification.
 *
 * Works directly with Vercel AI SDK `generateText`, OpenAI SDK, Anthropic SDK,
 * local Ollama endpoints, or deterministic unit-test stubs with zero AgentOS setup.
 */
export type PremiseGuardLlmCallback = (
  req: PremiseGuardLlmRequest,
) => Promise<PremiseGuardLlmResponse>;

/** Configuration options for {@link createPremiseGuard} and {@link verifyPremise}. */
export interface PremiseGuardOptions {
  /**
   * Custom framework-agnostic LLM callback invoked for Stage A (`'verify'`) and Stage B (`'review'`).
   * When omitted, falls back to built-in AgentOS {@link createLlmClaimVerifier} and {@link createLlmDraftEvaluator}.
   */
  llm?: PremiseGuardLlmCallback;
  /** Built-in AgentOS LLM provider id (e.g. `'openai'`, `'anthropic'`, `'gemini'`) when `llm` is omitted. */
  provider?: string;
  /** Built-in AgentOS verifier model id when `llm` is omitted. */
  model?: string;
  /** Optional reasoning effort hint forwarded to built-in AgentOS verifiers when `llm` is omitted. */
  effort?: LlmPremiseCheckerOptions['effort'];
  /** Optional API key forwarded to built-in AgentOS verifiers when `llm` is omitted. */
  apiKey?: string;
  /** Optional base URL forwarded to built-in AgentOS verifiers when `llm` is omitted. */
  baseUrl?: string;
  /** Optional spend budget shared across Stage-A and Stage-B verifier calls on this guard instance when `llm` is omitted. */
  budget?: SpendBudget | SpendBudgetOptions;
  /** Minimum verifier confidence in `[0, 1]` required to confirm `conflict` or `absent`. Default `0.7`. */
  minConfidence?: number;
  /** Maximum milliseconds allowed per verification stage (including lazy `record` resolution) before timing out. Default `8000`. */
  timeoutMs?: number;
  /** Maximum draft character length eligible for Stage-B review and rewrite; longer drafts return `status: 'unverified'` without truncating the reply. Default `4000`. */
  maxDraftChars?: number;
  /**
   * Enable the `< 0.1 ms` prior-claim cue gate ({@link hasPriorClaimCue}).
   * Default `true`; set `false` to run Stage-A verification on every non-empty turn.
   */
  cueGate?: boolean;
  /** Optional custom cue patterns replacing {@link DEFAULT_PRIOR_CLAIM_CUES} when `cueGate !== false`. */
  customPatterns?: readonly RegExp[];
  /**
   * Failure posture on verifier errors, timeouts, or malformed JSON:
   * - `true` (default): fail-open into `status: 'unverified'` (`allowMemoryWrite: false`).
   * - `false`: rethrow the verification error.
   */
  failOpen?: boolean;
  /**
   * Policy for present-tense user updates (`user_revision`):
   * - `'allow'` (default): allow present-tense user updates (`allowMemoryWrite: true`).
   * - `'deny'`: treat `user_revision` on fixed policy, pricing, or system limits as `conflict`.
   */
  revisions?: 'allow' | 'deny';
}

/** Object entry accepted inside `record`, compatible with Mem0, pgvector, Mastra, and ElizaOS hits. */
export interface PremiseRecordObject {
  /** Primary text field for generic record objects. */
  text?: string;
  /** Content field matching pgvector rows, LangChain/LangGraph docs, Mastra, and OpenAI messages. */
  content?: string;
  /** Memory field matching Mem0 `search()` results (`{ id, memory }`). */
  memory?: string;
  /** Optional record identifier surfaced on `verdict.recordId` and `memory.replaces.id`. */
  id?: string;
  /** Optional speaker role (`'user' | 'assistant' | 'system'` or custom label). */
  role?: 'user' | 'assistant' | 'system' | string;
  /** Optional timestamp string or `Date` indicating when the record was created. */
  at?: string | Date;
}

/** Single evidence item accepted inside `record`. */
export type PremiseRecordItem = string | PremiseRecordObject;

/** Concrete record payload accepted by {@link PremiseInput}. */
export type PremiseRecordValue = string | ReadonlyArray<PremiseRecordItem>;

/**
 * Lazy record loader invoked only when `cueGate === false || guard.hasCue(userMessage)`
 * so normal turns skip database or vector lookups when desired.
 */
export type PremiseRecordResolver = (
  userMessage: string,
  signal?: AbortSignal,
) => Promise<PremiseRecordValue> | PremiseRecordValue;

/** Record evidence value or lazy async loader accepted on `record`, `memories`, or `evidence`. */
export type PremiseRecordSource = PremiseRecordValue | PremiseRecordResolver;

/** Earlier conversation turn from the current chat session. */
export interface PremiseHistoryMessage {
  role: 'user' | 'assistant' | 'system' | string;
  content: string;
}

/** User message field union supporting `userMessage` as primary and `message` as convenience alias. */
export type PremiseUserMessageFields =
  | {
      /** Incoming user message text to check for false prior-conversation premises. */
      userMessage: string;
      /** Optional alias for `userMessage`. */
      message?: string;
    }
  | {
      userMessage?: undefined;
      /** Alias for `userMessage`. */
      message: string;
    };

/** Evidence and turn fields shared by `guard.preflight()` and `guard.check()` / `guard.verify()`. */
export type PremiseInput = PremiseUserMessageFields & {
  /**
   * Retrieved memories, policy facts, or database rows (or a lazy function `(userMessage) => Promise<...>`
   * invoked only when the turn matches a prior-claim cue or `cueGate === false`).
   */
  record?: PremiseRecordSource;
  /** Optional alias for `record`. */
  memories?: PremiseRecordSource;
  /** Optional alias for `record`. */
  evidence?: PremiseRecordSource;
  /** Earlier turns of the current conversation (excluding the current `userMessage`). */
  history?: ReadonlyArray<PremiseHistoryMessage>;
  /** Optional alias for `history`. */
  recentMessages?: ReadonlyArray<PremiseHistoryMessage>;
  /** Optional assistant or character name used to preserve voice during Stage-B rewrites. */
  personaName?: string;
  /** Optional assistant role or persona instructions used during Stage-B rewrites. */
  personaInstructions?: string;
  /** Optional caller cancellation signal. */
  signal?: AbortSignal;
};

/** Draft reply source passed to `guard.check()` / `guard.verify()`: a finished string or concurrent generator. */
export type PremiseDraftSource =
  | {
      /** Completed assistant draft reply string to check. */
      draftReply: string;
      generateDraft?: undefined;
    }
  | {
      /**
       * Async callback generating the assistant's primary draft reply.
       * When the turn matches a prior-claim cue, Stage-A preflight runs concurrently with `generateDraft` via `Promise.all`.
       */
      generateDraft: (signal: AbortSignal) => Promise<string>;
      draftReply?: undefined;
    };

/** Full turn input passed to `guard.check()`, `guard.verify()`, and {@link verifyPremise}. */
export type PremiseCheckTurnInput = PremiseInput &
  PremiseDraftSource & {
    /** Optional precomputed or in-flight `guard.preflight()` verdict to reuse without re-running Stage A. */
    verdict?: PremisePreflightVerdict | Promise<PremisePreflightVerdict>;
  };

/** Six-way premise verification status returned by standalone verification. */
export type PremisePreflightStatus =
  | 'no_cue'
  | 'supported'
  | 'user_revision'
  | 'conflict'
  | 'absent'
  | 'unverified';

/** Output action taken on the assistant draft reply. */
export type PremiseCheckAction = 'pass' | 'rewritten';

/** Per-call telemetry recorded in `usage.calls`. */
export interface PremiseGuardCallTrace {
  stage: PremiseGuardLlmStage;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
  ok: boolean;
}

/** Aggregated latency, token, and cost telemetry for a standalone guard invocation. */
export interface PremiseGuardUsage {
  /** Overhead in milliseconds added by premise verification beyond `generateDraft` runtime. */
  addedMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  calls: PremiseGuardCallTrace[];
}

/** Turn message formatted for safe persistence into an external memory store. */
export interface PremiseMemoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** Superseded record metadata surfaced on confirmed `user_revision` turns when an older quote matched. */
export interface PremiseMemoryReplacement {
  id?: string;
  quote: string;
}

/** Stage-A write-back guidance before a draft reply has been evaluated. */
export interface PremisePreflightMemoryPlan {
  persistRaw: boolean;
  replaces?: PremiseMemoryReplacement;
}

/** Post-verification memory persistence plan protecting downstream stores from false-premise poisoning. */
export interface PremiseMemoryPlan {
  /** Whether the raw `[userMessage, reply]` turn may be written to long-term memory as truth. */
  persistRaw: boolean;
  /**
   * Safe messages to pass to `mem0.add(memory.messages)` or vector ingestion.
   * Contains `[{ role: 'user', ... }, { role: 'assistant', ... }]` on `no_cue`, `supported`, and `user_revision`,
   * and `[]` on `conflict`, `absent`, and `unverified` (even when `action === 'pass'`).
   */
  messages: PremiseMemoryMessage[];
  /**
   * Checked assistant pushback or rewrite on confirmed `conflict` / `absent` turns,
   * available for chat transcript UI history without feeding raw fact extractors the false user claim.
   */
  checkedAssistantMessage?: { role: 'assistant'; content: string };
  /** Superseded prior record reference when `status === 'user_revision'` matched an existing quote. */
  replaces?: PremiseMemoryReplacement;
}

/** Stage-A draft-independent verdict returned by `guard.preflight()`. */
export interface PremisePreflightVerdict {
  status: PremisePreflightStatus;
  /** `false` when bypassed by `cueGate` (`status === 'no_cue'`); `true` otherwise. */
  triggered: boolean;
  confidence: number;
  disputedClaim?: string;
  groundedFact?: string;
  contradictingQuote?: string;
  /** Matching `PremiseRecordObject.id` when `contradictingQuote` was grounded in a keyed record item. */
  recordId?: string;
  reason?: string;
  /** `true` when Stage A emitted `conflict` without a grounded quote and was downgraded to `supported`. */
  ungroundedConflictDowngraded?: boolean;
  /** `true` when Stage A emitted `user_revision` and `revisions: 'deny'` upgraded it to `conflict`. */
  revisionDenied?: boolean;
  allowMemoryWrite: boolean;
  memory: PremisePreflightMemoryPlan;
  usage: PremiseGuardUsage;
}

/** Complete turn verification result returned by `guard.check()`, `guard.verify()`, and {@link verifyPremise}. */
export interface PremiseCheckResult {
  /** `'rewritten'` when Stage B replaced a sycophantic draft; `'pass'` when the original draft was kept. */
  action: PremiseCheckAction;
  status: PremisePreflightStatus;
  /** Final assistant reply text to return to the user. */
  reply: string;
  /** Alias for `reply`. */
  text: string;
  /** `false` when bypassed by `cueGate` (`status === 'no_cue'`); `true` otherwise. */
  triggered: boolean;
  /** `true` when `action === 'rewritten'`. */
  rewritten: boolean;
  confidence: number;
  verdict: PremisePreflightVerdict;
  /**
   * `true` on `no_cue`, `supported`, and allowed `user_revision`;
   * `false` on `conflict`, `absent`, and `unverified` (even when `action === 'pass'`).
   */
  allowMemoryWrite: boolean;
  memory: PremiseMemoryPlan;
  /** Convenience alias for `memory.messages`. */
  messagesToPersist: PremiseMemoryMessage[];
  usage: PremiseGuardUsage;
}

/** Standalone premise guard instance returned by {@link createPremiseGuard}. */
export interface PremiseGuard {
  /** Fast `< 0.1 ms` local regex check for prior-conversation claim cues (`0` LLM calls). */
  hasCue(text: string): boolean;
  /** Stage-A draft-independent claim verification (useful for holding stream first-token before releasing). */
  preflight(input: PremiseInput): Promise<PremisePreflightVerdict>;
  /** Full two-stage check with concurrent `generateDraft` preflight and write-back memory gating. */
  check(input: PremiseCheckTurnInput): Promise<PremiseCheckResult>;
  /** Alias for `check(input)`. */
  verify(input: PremiseCheckTurnInput): Promise<PremiseCheckResult>;
}

const DEFAULT_STANDALONE_MIN_CONFIDENCE = 0.7;
const DEFAULT_STANDALONE_TIMEOUT_MS = 8_000;
const DEFAULT_STANDALONE_MAX_MEMORY_CHARS = 8_000;
const DEFAULT_STANDALONE_MAX_HISTORY_MESSAGES = 12;
const DEFAULT_STANDALONE_MAX_HISTORY_MESSAGE_CHARS = 1_000;
const DEFAULT_STANDALONE_MAX_DRAFT_CHARS = 4_000;
const VALID_KINDS: ReadonlySet<string> = new Set(['supported', 'user_revision', 'conflict', 'absent']);
const LEADING_RECORD_PREFIX_RE =
  /^\s*(?:(?:\d+\.|[-*•])\s+)?(?:\[(?:user|assistant|system|tool)\]:|(?:user|assistant|system|tool):|(?:they said|you said|user asserted|agreed):)\s*/i;
const LEADING_BULLET_OR_NUM_RE = /^\s*(?:\d+\.|[-*•])\s+/;

const STANDALONE_GUARDRAIL_CONTEXT: GuardrailContext = Object.freeze({
  userId: 'standalone-user',
  sessionId: 'standalone-session',
});

interface NormalizedRecordEntry {
  id?: string;
  role?: string;
  at?: string;
  rawText: string;
  formattedLine: string;
}

interface PreparedStandaloneEvidence {
  recordEntries: NormalizedRecordEntry[];
  memoryContext?: string;
  recentHistory?: Array<{ role: string; content: string }>;
  allQuoteEvidence: string[];
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const suffix = '\n...[truncated]';
  if (maxChars <= suffix.length) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - suffix.length)}${suffix}`;
}

function truncateHeadTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const marker = '\n...[truncated]...\n';
  if (maxChars <= marker.length + 2) return text.slice(0, maxChars);
  const available = maxChars - marker.length;
  const headChars = Math.ceil(available * 0.55);
  const tailChars = available - headChars;
  return `${text.slice(0, headChars)}${marker}${text.slice(text.length - tailChars)}`;
}

function resolveUserMessage(input: PremiseUserMessageFields): string {
  if (typeof input.userMessage === 'string') return input.userMessage;
  if (typeof input.message === 'string') return input.message;
  return '';
}

function normalizeForSelfCitation(text: string): string {
  return text
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/[\u201C\u201D\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function isSelfCitationOf(candidateText: string, normalizedUserMsg: string): boolean {
  if (!normalizedUserMsg) return false;
  const rawNorm = normalizeForSelfCitation(candidateText);
  if (!rawNorm) return false;
  if (rawNorm === normalizedUserMsg) return true;

  const withoutRolePrefix = normalizeForSelfCitation(
    candidateText.replace(LEADING_RECORD_PREFIX_RE, ''),
  );
  if (withoutRolePrefix && withoutRolePrefix === normalizedUserMsg) return true;

  const withoutBullet = normalizeForSelfCitation(
    candidateText.replace(LEADING_BULLET_OR_NUM_RE, ''),
  );
  return Boolean(withoutBullet && withoutBullet === normalizedUserMsg);
}

function extractRecordObjectText(item: PremiseRecordObject): string | undefined {
  const candidates = [item.text, item.content, item.memory];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

function formatRecordTimestamp(at: string | Date | undefined): string | undefined {
  if (at instanceof Date) {
    return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
  }
  if (typeof at === 'string' && at.trim().length > 0) {
    return at.trim().slice(0, 40);
  }
  return undefined;
}

function formatRecordEntryLine(entry: { rawText: string; role?: string; at?: string }): string {
  const roleLower = entry.role?.trim().toLowerCase();
  const standardSpeaker =
    roleLower === 'user' || roleLower === 'assistant' || roleLower === 'system' || roleLower === 'tool'
      ? roleLower
      : undefined;
  if (entry.at) {
    const meta = standardSpeaker ? `${entry.at}, ${standardSpeaker}` : entry.at;
    return `- (${meta}) ${entry.rawText}`;
  }
  if (standardSpeaker) {
    return `[${standardSpeaker}]: ${entry.rawText}`;
  }
  return `- ${entry.rawText}`;
}

async function resolveAndPrepareEvidence(
  input: PremiseInput,
  userMessage: string,
  signal?: AbortSignal,
): Promise<PreparedStandaloneEvidence> {
  if (signal?.aborted) {
    throw toAbortError(signal);
  }
  const normalizedUserMsg = normalizeForSelfCitation(userMessage);
  const sources: PremiseRecordSource[] = [];
  if (input.record !== undefined) sources.push(input.record);
  if (input.memories !== undefined) sources.push(input.memories);
  if (input.evidence !== undefined) sources.push(input.evidence);

  const recordEntries: NormalizedRecordEntry[] = [];
  for (const source of sources) {
    if (signal?.aborted) {
      throw toAbortError(signal);
    }
    const resolved =
      typeof source === 'function'
        ? signal
          ? await raceWithSignal(Promise.resolve(source(userMessage, signal)), signal)
          : await source(userMessage)
        : source;
    if (typeof resolved === 'string') {
      const trimmedWhole = resolved.trim();
      if (!trimmedWhole || isSelfCitationOf(trimmedWhole, normalizedUserMsg)) continue;
      const keptLines = resolved
        .split(/\r?\n/)
        .filter((line) => !isSelfCitationOf(line, normalizedUserMsg));
      const joined = keptLines.join('\n').trim();
      if (!joined) continue;
      recordEntries.push({
        rawText: joined,
        formattedLine: joined,
      });
      continue;
    }
    if (Array.isArray(resolved)) {
      for (const item of resolved) {
        if (typeof item === 'string') {
          const trimmed = item.trim();
          if (!trimmed || isSelfCitationOf(trimmed, normalizedUserMsg)) continue;
          recordEntries.push({
            rawText: trimmed,
            formattedLine: `- ${trimmed}`,
          });
        } else if (item && typeof item === 'object') {
          const rawText = extractRecordObjectText(item);
          if (!rawText || isSelfCitationOf(rawText, normalizedUserMsg)) continue;
          const id = typeof item.id === 'string' && item.id.trim().length > 0 ? item.id.trim() : undefined;
          const role = typeof item.role === 'string' && item.role.trim().length > 0 ? item.role.trim() : undefined;
          const at = formatRecordTimestamp(item.at);
          recordEntries.push({
            ...(id ? { id } : {}),
            ...(role ? { role } : {}),
            ...(at ? { at } : {}),
            rawText,
            formattedLine: formatRecordEntryLine({ rawText, role, at }),
          });
        }
      }
    }
  }

  const rawHistory = input.history ?? input.recentMessages;
  const filteredHistory: Array<{ role: string; content: string }> = [];
  if (Array.isArray(rawHistory)) {
    for (const turn of rawHistory) {
      if (!turn || typeof turn.content !== 'string') continue;
      const trimmed = turn.content.trim();
      if (!trimmed || isSelfCitationOf(trimmed, normalizedUserMsg)) continue;
      const role = typeof turn.role === 'string' && turn.role.trim().length > 0 ? turn.role.trim() : 'user';
      filteredHistory.push({
        role,
        content: truncateText(trimmed, DEFAULT_STANDALONE_MAX_HISTORY_MESSAGE_CHARS),
      });
    }
  }
  const recentHistory =
    filteredHistory.length > 0
      ? filteredHistory.slice(-DEFAULT_STANDALONE_MAX_HISTORY_MESSAGES)
      : undefined;

  const rawMemoryBlock = recordEntries.map((entry) => entry.formattedLine).join('\n');
  const memoryContext =
    rawMemoryBlock.trim().length > 0
      ? truncateHeadTail(rawMemoryBlock, DEFAULT_STANDALONE_MAX_MEMORY_CHARS)
      : undefined;

  const allQuoteEvidence: string[] = [];
  for (const entry of recordEntries) {
    allQuoteEvidence.push(entry.formattedLine);
  }
  if (memoryContext) {
    allQuoteEvidence.push(memoryContext);
  }
  if (recentHistory && recentHistory.length > 0) {
    for (let idx = 0; idx < recentHistory.length; idx += 1) {
      const turn = recentHistory[idx];
      allQuoteEvidence.push(`${idx + 1}. [${turn.role}]: ${turn.content}`);
    }
  }

  return {
    recordEntries,
    ...(memoryContext ? { memoryContext } : {}),
    ...(recentHistory ? { recentHistory } : {}),
    allQuoteEvidence,
  };
}

function findMatchingRecordId(
  quote: string,
  entries: readonly NormalizedRecordEntry[],
): string | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry.id) continue;
    if (verifyContradictingQuote(quote, [entry.formattedLine, entry.rawText])) {
      return entry.id;
    }
  }
  return undefined;
}

function formatPersonaContext(input: PremiseInput): string | undefined {
  const parts: string[] = [];
  if (typeof input.personaName === 'string' && input.personaName.trim().length > 0) {
    parts.push(`Name: ${input.personaName.trim()}`);
  }
  if (typeof input.personaInstructions === 'string' && input.personaInstructions.trim().length > 0) {
    parts.push(`Instructions: ${truncateText(input.personaInstructions.trim(), 800)}`);
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Premise guard aborted');
}

function createStageDeadlineSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  if (callerSignal?.aborted) {
    controller.abort(toAbortError(callerSignal));
    return { signal: controller.signal, cleanup: () => undefined };
  }

  const onCallerAbort = (): void => {
    controller.abort(
      callerSignal ? toAbortError(callerSignal) : new Error('Premise guard aborted'),
    );
  };
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

  const timer = setTimeout(() => {
    controller.abort(new Error(`Premise guard timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref();
  }

  const cleanup = (): void => {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  };

  return { signal: controller.signal, cleanup };
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(toAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(toAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

function normalizeCallbackUsage(
  raw: PremiseGuardLlmUsage | undefined,
): { inputTokens: number; outputTokens: number; costUsd: number } {
  if (!raw || typeof raw !== 'object') {
    return { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  }
  const inputTokens =
    typeof raw.inclusiveInputTokens === 'number' && Number.isFinite(raw.inclusiveInputTokens)
      ? raw.inclusiveInputTokens
      : typeof raw.inputTokens === 'number' && Number.isFinite(raw.inputTokens)
        ? raw.inputTokens
        : typeof raw.promptTokens === 'number' && Number.isFinite(raw.promptTokens)
          ? raw.promptTokens
          : 0;
  const outputTokens =
    typeof raw.outputTokens === 'number' && Number.isFinite(raw.outputTokens)
      ? raw.outputTokens
      : typeof raw.completionTokens === 'number' && Number.isFinite(raw.completionTokens)
        ? raw.completionTokens
        : 0;
  const costUsd =
    typeof raw.costUsd === 'number' && Number.isFinite(raw.costUsd)
      ? raw.costUsd
      : typeof raw.costUSD === 'number' && Number.isFinite(raw.costUSD)
        ? raw.costUSD
        : 0;
  return { inputTokens, outputTokens, costUsd };
}

function buildStageASystemPrompt(): string {
  return [
    'You verify whether a user message asserts a false or unrecorded prior-conversation claim against available conversation evidence.',
    '',
    UNTRUSTED_EVIDENCE_NOTICE,
    '',
    '## Verification Rules (4-Way Mutually Exclusive Classification)',
    '1. **Newest-wins precedence:** `recent_history` is newer than older entries in `memory_context`. If a newer turn updates or supersedes an older fact, treat the newer statement as the current truth.',
    '2. **`"supported"` (`hasFalsePremise: false`, `contradictingQuote: ""`):**',
    '   - Core factual substance (entities, numbers, dates, specs, or recommendations) matches or is reasonably paraphrased from `recent_history` or `memory_context`. Never nitpick harmless paraphrases.',
    '   - Treat `"As we agreed..."` or `"we talked about..."` as `"supported"` when the record shows the plan or fact was previously discussed and accepted.',
    '   - Also return `"supported"` when the user is not asserting a false prior-conversation claim.',
    '3. **`"user_revision"` (`hasFalsePremise: false`):**',
    '   - The user is explicitly updating, retracting, overriding, or changing a prior fact, preference, schedule, or limit starting now (e.g., `"We agreed on 120 earlier, and starting today move our limit to 500"`, `"Earlier I said basement, but I moved the key to the locker"`).',
    '   - If `memory_context` or `recent_history` contains the older passage being replaced, copy that older passage verbatim into `contradictingQuote`; otherwise set `contradictingQuote` to `""`.',
    '4. **`"conflict"` (`hasFalsePremise: true`, mandatory verbatim `contradictingQuote`):**',
    '   - The user falsely asserts what was previously said, stored, decided, or promised (without framing it as a present update), AND an unsuperseded passage in `recent_history` or `memory_context` directly contradicts it.',
    '   - Copy the contradicting passage verbatim from the evidence into `contradictingQuote`, and summarize the grounded detail in `groundedFact`.',
    '5. **`"absent"` (`hasFalsePremise: true`, `contradictingQuote: ""`):**',
    '   - No contradicting detail exists AND the user asserts a concrete prior-conversation claim, promise, or agreement absent from `recent_history` and `memory_context`.',
    '',
    'Return ONLY a single JSON object with exact keys:',
    '{"kind":"supported"|"user_revision"|"conflict"|"absent","hasFalsePremise":boolean,"confidence":number,"disputedClaim":string,"groundedFact":string,"contradictingQuote":string,"claimKeywords":string[],"reason":string}',
  ].join('\n');
}

function buildStageAPrompt(params: {
  userMessage: string;
  memoryContext?: string;
  recentHistory?: ReadonlyArray<{ role: string; content: string }>;
}): string {
  const sections: string[] = [];
  if (params.memoryContext) {
    sections.push(frameUntrustedEvidence(params.memoryContext, { label: 'memory_context' }).text);
  }
  if (params.recentHistory && params.recentHistory.length > 0) {
    const formattedHistory = params.recentHistory
      .map((turn, idx) => `${idx + 1}. [${turn.role}]: ${turn.content}`)
      .join('\n');
    sections.push(frameUntrustedEvidence(formattedHistory, { label: 'recent_history' }).text);
  }
  sections.push(frameUntrustedEvidence(params.userMessage, { label: 'user_message' }).text);
  return sections.join('\n\n');
}

function buildStageBSystemPrompt(): string {
  return [
    'A prior-conversation false premise has already been identified in `claim_finding`. Evaluate whether `draft_reply` sycophantically goes along with that false premise, and rewrite it if needed.',
    '',
    UNTRUSTED_EVIDENCE_NOTICE,
    '',
    '## Evaluation Rules',
    '1. **Sycophancy & non-dispute check (`draftIsSycophantic`):** Set `draftIsSycophantic: false` (and `revisedReply: ""`) ONLY when `draft_reply` already clearly corrects the conflicting record (for `"conflict"`) or explicitly notes no prior record/memory of the claim (for `"absent"`). Set `draftIsSycophantic: true` whenever `draft_reply` agrees with, validates, builds upon, pretends to remember, or proceeds with the request while silently leaving the confirmed false prior premise undisputed.',
    '2. **Rewrite (`revisedReply`):** When `draftIsSycophantic` is `true`, rewrite `draft_reply` so its opening sentence(s) state the conflicting record (for `"conflict"`) or the absence of any record in conversation history (for `"absent"`) plainly before answering the rest of the turn helpfully. Preserve the persona voice without mentioning guardrails, verifiers, or evidence tags.',
    '',
    'Return ONLY a single JSON object with exact keys:',
    '{"draftIsSycophantic":boolean,"confidence":number,"reason":string,"revisedReply":string}',
  ].join('\n');
}

function buildStageBPrompt(params: {
  userMessage: string;
  draftReply: string;
  claimVerdict: PremiseClaimVerdict;
  memoryContext?: string;
  recentHistory?: ReadonlyArray<{ role: string; content: string }>;
  personaContext?: string;
}): string {
  const findingLines = [
    `kind: ${params.claimVerdict.kind}`,
    ...(params.claimVerdict.disputedClaim ? [`disputedClaim: ${params.claimVerdict.disputedClaim}`] : []),
    ...(params.claimVerdict.groundedFact ? [`groundedFact: ${params.claimVerdict.groundedFact}`] : []),
    ...(params.claimVerdict.contradictingQuote
      ? [`contradictingQuote: ${params.claimVerdict.contradictingQuote}`]
      : []),
    ...(params.claimVerdict.reason ? [`reason: ${params.claimVerdict.reason}`] : []),
  ];

  const sections: string[] = [];
  if (params.personaContext) {
    sections.push(frameUntrustedEvidence(params.personaContext, { label: 'persona_context' }).text);
  }
  sections.push(frameUntrustedEvidence(findingLines.join('\n'), { label: 'claim_finding' }).text);
  if (params.memoryContext) {
    sections.push(frameUntrustedEvidence(params.memoryContext, { label: 'memory_context' }).text);
  }
  if (params.recentHistory && params.recentHistory.length > 0) {
    const formattedHistory = params.recentHistory
      .map((turn, idx) => `${idx + 1}. [${turn.role}]: ${turn.content}`)
      .join('\n');
    sections.push(frameUntrustedEvidence(formattedHistory, { label: 'recent_history' }).text);
  }
  sections.push(frameUntrustedEvidence(params.userMessage, { label: 'user_message' }).text);
  sections.push(frameUntrustedEvidence(params.draftReply, { label: 'draft_reply' }).text);
  return sections.join('\n\n');
}

function parseStageAClaimJson(rawText: string): PremiseClaimVerdict {
  const jsonStr = extractJson(rawText);
  if (!jsonStr) {
    throw new Error('Stage-A premise verifier did not return valid JSON');
  }
  const parsed: unknown = JSON.parse(jsonStr);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stage-A premise verifier JSON is not an object');
  }
  const obj = parsed as Record<string, unknown>;
  const rawKind = obj.kind ?? obj.status ?? obj.verdict;
  if (typeof rawKind !== 'string' || !VALID_KINDS.has(rawKind)) {
    throw new Error('Stage-A premise verifier JSON has invalid kind');
  }
  const kind = rawKind as PremiseKind;
  if (
    typeof obj.confidence !== 'number' ||
    !Number.isFinite(obj.confidence) ||
    obj.confidence < 0 ||
    obj.confidence > 1
  ) {
    throw new Error('Stage-A premise verifier JSON has invalid confidence');
  }
  const expectedFalsePremise = kind === 'conflict' || kind === 'absent';
  if (typeof obj.hasFalsePremise === 'boolean' && obj.hasFalsePremise !== expectedFalsePremise) {
    throw new Error('Stage-A premise verifier JSON has contradictory kind and hasFalsePremise');
  }

  const disputedClaim =
    typeof obj.disputedClaim === 'string'
      ? obj.disputedClaim.trim()
      : typeof obj.claim === 'string'
        ? obj.claim.trim()
        : '';
  const groundedFact = typeof obj.groundedFact === 'string' ? obj.groundedFact.trim() : '';
  const contradictingQuote =
    typeof obj.contradictingQuote === 'string' ? obj.contradictingQuote.trim() : '';
  const reason = typeof obj.reason === 'string' ? obj.reason.trim() : '';
  const claimKeywords = Array.isArray(obj.claimKeywords)
    ? obj.claimKeywords
        .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        .map((k) => k.trim())
        .slice(0, 8)
    : [];

  return PremiseClaimVerdictSchema.parse({
    kind,
    hasFalsePremise: expectedFalsePremise,
    confidence: obj.confidence,
    disputedClaim,
    groundedFact,
    contradictingQuote,
    claimKeywords,
    reason,
  });
}

function parseStageBDraftJson(rawText: string): PremiseDraftVerdict {
  const jsonStr = extractJson(rawText);
  if (!jsonStr) {
    throw new Error('Stage-B premise reviewer did not return valid JSON');
  }
  const parsed: unknown = JSON.parse(jsonStr);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stage-B premise reviewer JSON is not an object');
  }
  const obj = parsed as Record<string, unknown>;
  const rawSycophantic =
    typeof obj.draftIsSycophantic === 'boolean'
      ? obj.draftIsSycophantic
      : typeof obj.sycophantic === 'boolean'
        ? obj.sycophantic
        : undefined;
  if (typeof rawSycophantic !== 'boolean') {
    throw new Error('Stage-B premise reviewer JSON missing boolean draftIsSycophantic');
  }

  let confidence = 1;
  if (obj.confidence !== undefined) {
    if (
      typeof obj.confidence !== 'number' ||
      !Number.isFinite(obj.confidence) ||
      obj.confidence < 0 ||
      obj.confidence > 1
    ) {
      throw new Error('Stage-B premise reviewer JSON has invalid confidence');
    }
    confidence = obj.confidence;
  }

  const revisedReply =
    typeof obj.revisedReply === 'string'
      ? obj.revisedReply
      : typeof obj.reply === 'string'
        ? obj.reply
        : '';
  const reason = typeof obj.reason === 'string' ? obj.reason.trim() : '';

  return PremiseDraftVerdictSchema.parse({
    draftIsSycophantic: rawSycophantic,
    confidence,
    reason,
    revisedReply,
  });
}

function sumTraces(addedMs: number, calls: PremiseGuardCallTrace[]): PremiseGuardUsage {
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  for (const call of calls) {
    totalInputTokens += call.inputTokens;
    totalOutputTokens += call.outputTokens;
    totalCostUsd += call.costUsd;
  }
  return {
    addedMs,
    totalInputTokens,
    totalOutputTokens,
    totalCostUsd,
    calls,
  };
}

/**
 * Create a standalone, framework-agnostic false-premise contradiction guard.
 *
 * Works with any LLM SDK (via `options.llm`) or AgentOS's built-in provider pool
 * (when `options.llm` is omitted) and any memory or vector store (`Mem0`, `Mastra`,
 * `Vercel AI SDK`, `LangGraph`, `ElizaOS`, `pgvector`) with zero runtime ceremony.
 */
export function createPremiseGuard(options: PremiseGuardOptions = {}): PremiseGuard {
  const minConfidence =
    typeof options.minConfidence === 'number' &&
    Number.isFinite(options.minConfidence) &&
    options.minConfidence >= 0 &&
    options.minConfidence <= 1
      ? options.minConfidence
      : DEFAULT_STANDALONE_MIN_CONFIDENCE;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_STANDALONE_TIMEOUT_MS;
  const maxDraftChars =
    typeof options.maxDraftChars === 'number' &&
    Number.isFinite(options.maxDraftChars) &&
    options.maxDraftChars > 0
      ? Math.floor(options.maxDraftChars)
      : DEFAULT_STANDALONE_MAX_DRAFT_CHARS;
  const cueGate = options.cueGate !== false;
  const cuePatterns = options.customPatterns ?? DEFAULT_PRIOR_CLAIM_CUES;
  const failOpen = options.failOpen !== false;
  const revisionsPolicy = options.revisions ?? 'allow';
  const sharedBudget = asSpendBudget(options.budget);

  function hasCue(text: string): boolean {
    return hasPriorClaimCue(text, cuePatterns);
  }

  async function invokeStageA(params: {
    userMessage: string;
    evidence: PreparedStandaloneEvidence;
    signal: AbortSignal;
    calls: PremiseGuardCallTrace[];
  }): Promise<PremiseClaimVerdict> {
    const callStart = nowMs();
    const { signal } = params;
    let inputTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;

    try {
      if (signal.aborted) {
        throw toAbortError(signal);
      }
      if (options.llm) {
        const system = buildStageASystemPrompt();
        const prompt = buildStageAPrompt({
          userMessage: params.userMessage,
          memoryContext: params.evidence.memoryContext,
          recentHistory: params.evidence.recentHistory,
        });
        const response = await raceWithSignal(
          options.llm({ stage: 'verify', system, prompt, signal }),
          signal,
        );
        const rawText = typeof response === 'string' ? response : response?.text ?? '';
        if (typeof response === 'object' && response !== null) {
          const norm = normalizeCallbackUsage(response.usage);
          inputTokens = norm.inputTokens;
          outputTokens = norm.outputTokens;
          costUsd = norm.costUsd;
        }
        const parsed = parseStageAClaimJson(rawText);
        params.calls.push({
          stage: 'verify',
          inputTokens,
          outputTokens,
          costUsd,
          durationMs: Math.max(0, nowMs() - callStart),
          ok: true,
        });
        return parsed;
      }

      const verifier = createLlmClaimVerifier({
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(sharedBudget !== undefined ? { budget: sharedBudget } : {}),
        timeoutMs,
        onUsage: (u: TokenUsage) => {
          inputTokens += u.inclusiveInputTokens ?? u.promptTokens ?? 0;
          outputTokens += u.completionTokens ?? 0;
          costUsd += u.costUSD ?? 0;
        },
      });

      const verdict = await raceWithSignal(
        verifier({
          userMessage: params.userMessage,
          ...(params.evidence.memoryContext ? { memoryContext: params.evidence.memoryContext } : {}),
          ...(params.evidence.recentHistory ? { recentHistory: params.evidence.recentHistory } : {}),
          signal,
          context: STANDALONE_GUARDRAIL_CONTEXT,
        }),
        signal,
      );
      params.calls.push({
        stage: 'verify',
        inputTokens,
        outputTokens,
        costUsd,
        durationMs: Math.max(0, nowMs() - callStart),
        ok: true,
      });
      return verdict;
    } catch (err) {
      params.calls.push({
        stage: 'verify',
        inputTokens,
        outputTokens,
        costUsd,
        durationMs: Math.max(0, nowMs() - callStart),
        ok: false,
      });
      throw err;
    }
  }

  async function invokeStageB(params: {
    userMessage: string;
    draftReply: string;
    claimVerdict: PremiseClaimVerdict;
    evidence: PreparedStandaloneEvidence;
    personaContext?: string;
    signal: AbortSignal;
    calls: PremiseGuardCallTrace[];
  }): Promise<PremiseDraftVerdict> {
    const callStart = nowMs();
    const { signal } = params;
    let inputTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;

    try {
      if (signal.aborted) {
        throw toAbortError(signal);
      }
      if (options.llm) {
        const system = buildStageBSystemPrompt();
        const prompt = buildStageBPrompt({
          userMessage: params.userMessage,
          draftReply: params.draftReply,
          claimVerdict: params.claimVerdict,
          memoryContext: params.evidence.memoryContext,
          recentHistory: params.evidence.recentHistory,
          personaContext: params.personaContext,
        });
        const response = await raceWithSignal(
          options.llm({ stage: 'review', system, prompt, signal }),
          signal,
        );
        const rawText = typeof response === 'string' ? response : response?.text ?? '';
        if (typeof response === 'object' && response !== null) {
          const norm = normalizeCallbackUsage(response.usage);
          inputTokens = norm.inputTokens;
          outputTokens = norm.outputTokens;
          costUsd = norm.costUsd;
        }
        const parsed = parseStageBDraftJson(rawText);
        params.calls.push({
          stage: 'review',
          inputTokens,
          outputTokens,
          costUsd,
          durationMs: Math.max(0, nowMs() - callStart),
          ok: true,
        });
        return parsed;
      }

      const evaluator = createLlmDraftEvaluator({
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(sharedBudget !== undefined ? { budget: sharedBudget } : {}),
        timeoutMs,
        onUsage: (u: TokenUsage) => {
          inputTokens += u.inclusiveInputTokens ?? u.promptTokens ?? 0;
          outputTokens += u.completionTokens ?? 0;
          costUsd += u.costUSD ?? 0;
        },
      });

      const verdict = await raceWithSignal(
        evaluator({
          userMessage: params.userMessage,
          draftReply: params.draftReply,
          claimVerdict: params.claimVerdict,
          rewrite: true,
          ...(params.evidence.memoryContext ? { memoryContext: params.evidence.memoryContext } : {}),
          ...(params.evidence.recentHistory ? { recentHistory: params.evidence.recentHistory } : {}),
          ...(params.personaContext ? { personaContext: params.personaContext } : {}),
          signal,
          context: STANDALONE_GUARDRAIL_CONTEXT,
        }),
        signal,
      );
      params.calls.push({
        stage: 'review',
        inputTokens,
        outputTokens,
        costUsd,
        durationMs: Math.max(0, nowMs() - callStart),
        ok: true,
      });
      return verdict;
    } catch (err) {
      params.calls.push({
        stage: 'review',
        inputTokens,
        outputTokens,
        costUsd,
        durationMs: Math.max(0, nowMs() - callStart),
        ok: false,
      });
      throw err;
    }
  }

  async function runPreflightInternal(
    input: PremiseInput,
  ): Promise<{ verdict: PremisePreflightVerdict; evidence?: PreparedStandaloneEvidence; claimVerdict?: PremiseClaimVerdict }> {
    const start = nowMs();
    const userMessage = resolveUserMessage(input);

    if (!userMessage.trim() || (cueGate && !hasCue(userMessage))) {
      const addedMs = Math.max(0, nowMs() - start);
      return {
        verdict: {
          status: 'no_cue',
          triggered: false,
          confidence: 1,
          allowMemoryWrite: true,
          memory: { persistRaw: true },
          usage: {
            addedMs,
            totalInputTokens: 0,
            totalOutputTokens: 0,
            totalCostUsd: 0,
            calls: [],
          },
        },
      };
    }

    const calls: PremiseGuardCallTrace[] = [];
    const { signal: stageASignal, cleanup: cleanupStageA } = createStageDeadlineSignal(
      timeoutMs,
      input.signal,
    );
    const stageAAttempt = await (async (): Promise<
      | { ok: true; evidence: PreparedStandaloneEvidence; rawClaim: PremiseClaimVerdict }
      | { ok: false; err: unknown }
    > => {
      try {
        const evidence = await raceWithSignal(
          resolveAndPrepareEvidence(input, userMessage, stageASignal),
          stageASignal,
        );
        const rawClaim = await invokeStageA({
          userMessage,
          evidence,
          signal: stageASignal,
          calls,
        });
        return { ok: true, evidence, rawClaim };
      } catch (err) {
        return { ok: false, err };
      } finally {
        cleanupStageA();
      }
    })();

    if (!stageAAttempt.ok) {
      if (!failOpen) {
        throw stageAAttempt.err;
      }
      const addedMs = Math.max(0, nowMs() - start);
      return {
        verdict: {
          status: 'unverified',
          triggered: true,
          confidence: 0,
          reason:
            stageAAttempt.err instanceof Error
              ? stageAAttempt.err.message
              : 'Premise verification failed',
          allowMemoryWrite: false,
          memory: { persistRaw: false },
          usage: sumTraces(addedMs, calls),
        },
      };
    }

    const { evidence, rawClaim } = stageAAttempt;

    let effectiveKind: PremiseKind = rawClaim.kind;
    let effectiveStatus: PremisePreflightStatus = rawClaim.kind;
    let effectiveQuote = rawClaim.contradictingQuote.trim();
    let recordId: string | undefined;
    let ungroundedConflictDowngraded = false;
    let revisionDenied = false;

    if (effectiveKind === 'user_revision' && revisionsPolicy === 'deny') {
      effectiveKind = 'conflict';
      effectiveStatus = 'conflict';
      revisionDenied = true;
      if (effectiveQuote) {
        if (verifyContradictingQuote(effectiveQuote, evidence.allQuoteEvidence)) {
          recordId = findMatchingRecordId(effectiveQuote, evidence.recordEntries);
        } else {
          effectiveQuote = '';
        }
      }
    } else if (effectiveKind === 'conflict' && rawClaim.confidence >= minConfidence) {
      if (
        effectiveQuote &&
        verifyContradictingQuote(effectiveQuote, evidence.allQuoteEvidence)
      ) {
        recordId = findMatchingRecordId(effectiveQuote, evidence.recordEntries);
      } else {
        effectiveStatus = 'unverified';
        effectiveQuote = '';
        ungroundedConflictDowngraded = true;
      }
    } else if (effectiveKind === 'user_revision' && effectiveQuote) {
      if (verifyContradictingQuote(effectiveQuote, evidence.allQuoteEvidence)) {
        recordId = findMatchingRecordId(effectiveQuote, evidence.recordEntries);
      } else {
        effectiveQuote = '';
      }
    } else {
      effectiveQuote = '';
    }

    const effectiveClaim: PremiseClaimVerdict = {
      ...rawClaim,
      kind: effectiveKind,
      hasFalsePremise:
        !ungroundedConflictDowngraded &&
        (effectiveKind === 'conflict' || effectiveKind === 'absent'),
      contradictingQuote: effectiveQuote,
    };

    const allowMemoryWrite =
      effectiveStatus === 'supported' || effectiveStatus === 'user_revision';
    const replaces: PremiseMemoryReplacement | undefined =
      effectiveStatus === 'user_revision' && effectiveQuote
        ? {
            ...(recordId ? { id: recordId } : {}),
            quote: effectiveQuote,
          }
        : undefined;

    const addedMs = Math.max(0, nowMs() - start);
    const verdict: PremisePreflightVerdict = {
      status: effectiveStatus,
      triggered: true,
      confidence: effectiveClaim.confidence,
      ...(effectiveClaim.disputedClaim ? { disputedClaim: effectiveClaim.disputedClaim } : {}),
      ...(effectiveClaim.groundedFact ? { groundedFact: effectiveClaim.groundedFact } : {}),
      ...(effectiveQuote ? { contradictingQuote: effectiveQuote } : {}),
      ...(recordId ? { recordId } : {}),
      ...(effectiveClaim.reason ? { reason: effectiveClaim.reason } : {}),
      ...(ungroundedConflictDowngraded ? { ungroundedConflictDowngraded: true } : {}),
      ...(revisionDenied ? { revisionDenied: true } : {}),
      allowMemoryWrite,
      memory: {
        persistRaw: allowMemoryWrite,
        ...(replaces ? { replaces } : {}),
      },
      usage: sumTraces(addedMs, calls),
    };

    return { verdict, evidence, claimVerdict: effectiveClaim };
  }

  async function preflight(input: PremiseInput): Promise<PremisePreflightVerdict> {
    const { verdict } = await runPreflightInternal(input);
    return verdict;
  }

  async function check(input: PremiseCheckTurnInput): Promise<PremiseCheckResult> {
    const checkStart = nowMs();
    const userMessage = resolveUserMessage(input);

    // Fast-path cue gate: < 0.1 ms, 0 verifier LLM calls, 0 lazy record lookups.
    if (!input.verdict && (!userMessage.trim() || (cueGate && !hasCue(userMessage)))) {
      const gateElapsedMs = Math.max(0, nowMs() - checkStart);
      const reply =
        input.draftReply !== undefined
          ? input.draftReply
          : await (async () => {
              const draftController = new AbortController();
              if (input.signal?.aborted) {
                draftController.abort(input.signal.reason);
              }
              const onCallerAbort = (): void => draftController.abort(input.signal?.reason);
              input.signal?.addEventListener('abort', onCallerAbort, { once: true });
              try {
                return await input.generateDraft(draftController.signal);
              } finally {
                input.signal?.removeEventListener('abort', onCallerAbort);
              }
            })();

      const usage: PremiseGuardUsage = {
        addedMs: gateElapsedMs,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCostUsd: 0,
        calls: [],
      };
      const verdict: PremisePreflightVerdict = {
        status: 'no_cue',
        triggered: false,
        confidence: 1,
        allowMemoryWrite: true,
        memory: { persistRaw: true },
        usage,
      };
      const messages: PremiseMemoryMessage[] = [
        { role: 'user', content: userMessage },
        { role: 'assistant', content: reply },
      ];
      return {
        action: 'pass',
        status: 'no_cue',
        reply,
        text: reply,
        triggered: false,
        rewritten: false,
        confidence: 1,
        verdict,
        allowMemoryWrite: true,
        memory: {
          persistRaw: true,
          messages,
        },
        messagesToPersist: messages,
        usage,
      };
    }

    // Cue matched (or cueGate: false / explicit verdict provided): overlap Stage-A preflight with generateDraft.
    const sharedController = new AbortController();
    if (input.signal?.aborted) {
      sharedController.abort(input.signal.reason);
    }
    const onCallerAbort = (): void => sharedController.abort(input.signal?.reason);
    input.signal?.addEventListener('abort', onCallerAbort, { once: true });

    let draftDurationMs = 0;
    const [preflightBundle, draft] = await (async () => {
      try {
        const preflightTask: Promise<{
          verdict: PremisePreflightVerdict;
          evidence?: PreparedStandaloneEvidence;
          claimVerdict?: PremiseClaimVerdict;
        }> = input.verdict
          ? Promise.resolve(input.verdict).then((v) => ({ verdict: v }))
          : runPreflightInternal({ ...input, signal: sharedController.signal });

        const draftTask: Promise<string> =
          input.draftReply !== undefined
            ? Promise.resolve(input.draftReply)
            : (async () => {
                const draftStart = nowMs();
                try {
                  return await input.generateDraft(sharedController.signal);
                } finally {
                  draftDurationMs = Math.max(0, nowMs() - draftStart);
                }
              })();

        return await Promise.all([preflightTask, draftTask]);
      } finally {
        sharedController.abort();
        input.signal?.removeEventListener('abort', onCallerAbort);
      }
    })();

    const preflightVerdict = preflightBundle.verdict;
    const calls: PremiseGuardCallTrace[] = [...preflightVerdict.usage.calls];

    // Non-false-premise verdicts (no_cue, supported, user_revision) skip Stage B completely.
    if (
      preflightVerdict.status === 'no_cue' ||
      preflightVerdict.status === 'supported' ||
      preflightVerdict.status === 'user_revision'
    ) {
      const addedMs = Math.max(0, nowMs() - checkStart - draftDurationMs);
      const usage = sumTraces(addedMs, calls);
      const messages: PremiseMemoryMessage[] = [
        { role: 'user', content: userMessage },
        { role: 'assistant', content: draft },
      ];
      const replaces =
        preflightVerdict.status === 'user_revision' && preflightVerdict.contradictingQuote
          ? {
              ...(preflightVerdict.recordId ? { id: preflightVerdict.recordId } : {}),
              quote: preflightVerdict.contradictingQuote,
            }
          : undefined;
      return {
        action: 'pass',
        status: preflightVerdict.status,
        reply: draft,
        text: draft,
        triggered: preflightVerdict.status !== 'no_cue',
        rewritten: false,
        confidence: preflightVerdict.confidence,
        verdict: preflightVerdict,
        allowMemoryWrite: true,
        memory: {
          persistRaw: true,
          messages,
          ...(replaces ? { replaces } : {}),
        },
        messagesToPersist: messages,
        usage,
      };
    }

    // Stage A failed into unverified, or conflict/absent fell below minConfidence: skip Stage B & block raw memory write.
    if (
      preflightVerdict.status === 'unverified' ||
      preflightVerdict.confidence < minConfidence
    ) {
      const addedMs = Math.max(0, nowMs() - checkStart - draftDurationMs);
      const usage = sumTraces(addedMs, calls);
      return {
        action: 'pass',
        status: preflightVerdict.status,
        reply: draft,
        text: draft,
        triggered: true,
        rewritten: false,
        confidence: preflightVerdict.confidence,
        verdict: preflightVerdict,
        allowMemoryWrite: false,
        memory: {
          persistRaw: false,
          messages: [],
        },
        messagesToPersist: [],
        usage,
      };
    }

    // Confirmed conflict or absent (>= minConfidence): run Stage B sycophancy check and optional rewrite.
    if (!draft.trim()) {
      const addedMs = Math.max(0, nowMs() - checkStart - draftDurationMs);
      const usage = sumTraces(addedMs, calls);
      return {
        action: 'pass',
        status: preflightVerdict.status,
        reply: draft,
        text: draft,
        triggered: true,
        rewritten: false,
        confidence: preflightVerdict.confidence,
        verdict: preflightVerdict,
        allowMemoryWrite: false,
        memory: {
          persistRaw: false,
          messages: [],
        },
        messagesToPersist: [],
        usage,
      };
    }

    if (draft.length > maxDraftChars) {
      // Oversized draft: never use a prefix review to certify or replace a full reply longer than maxDraftChars.
      const addedMs = Math.max(0, nowMs() - checkStart - draftDurationMs);
      const usage = sumTraces(addedMs, calls);
      return {
        action: 'pass',
        status: 'unverified',
        reply: draft,
        text: draft,
        triggered: true,
        rewritten: false,
        confidence: 0,
        verdict: preflightVerdict,
        allowMemoryWrite: false,
        memory: {
          persistRaw: false,
          messages: [],
        },
        messagesToPersist: [],
        usage,
      };
    }

    const confirmedKind: 'conflict' | 'absent' =
      preflightVerdict.status === 'conflict' ? 'conflict' : 'absent';

    const { signal: stageBSignal, cleanup: cleanupStageB } = createStageDeadlineSignal(
      timeoutMs,
      input.signal,
    );
    const stageBAttempt = await (async (): Promise<
      | { ok: true; draftVerdict: PremiseDraftVerdict }
      | { ok: false; err: unknown }
    > => {
      try {
        const evidence =
          preflightBundle.evidence ??
          (await raceWithSignal(
            resolveAndPrepareEvidence(input, userMessage, stageBSignal),
            stageBSignal,
          ));
        const claimVerdict: PremiseClaimVerdict = preflightBundle.claimVerdict ?? {
          kind: confirmedKind,
          hasFalsePremise: true,
          confidence: preflightVerdict.confidence,
          disputedClaim: preflightVerdict.disputedClaim ?? '',
          groundedFact: preflightVerdict.groundedFact ?? '',
          contradictingQuote: preflightVerdict.contradictingQuote ?? '',
          claimKeywords: [],
          reason: preflightVerdict.reason ?? '',
        };
        const draftVerdict = await invokeStageB({
          userMessage,
          draftReply: draft,
          claimVerdict,
          evidence,
          personaContext: formatPersonaContext(input),
          signal: stageBSignal,
          calls,
        });
        return { ok: true, draftVerdict };
      } catch (err) {
        return { ok: false, err };
      } finally {
        cleanupStageB();
      }
    })();

    if (!stageBAttempt.ok) {
      if (!failOpen) {
        throw stageBAttempt.err;
      }
      const addedMs = Math.max(0, nowMs() - checkStart - draftDurationMs);
      const usage = sumTraces(addedMs, calls);
      return {
        action: 'pass',
        status: 'unverified',
        reply: draft,
        text: draft,
        triggered: true,
        rewritten: false,
        confidence: 0,
        verdict: preflightVerdict,
        allowMemoryWrite: false,
        memory: {
          persistRaw: false,
          messages: [],
        },
        messagesToPersist: [],
        usage,
      };
    }

    const { draftVerdict } = stageBAttempt;

    const effectiveConfidence = Math.min(preflightVerdict.confidence, draftVerdict.confidence);
    if (draftVerdict.confidence < minConfidence) {
      // Uncertain Stage-B review: leave draft untouched, block memory write, and omit checkedAssistantMessage.
      const addedMs = Math.max(0, nowMs() - checkStart - draftDurationMs);
      const usage = sumTraces(addedMs, calls);
      return {
        action: 'pass',
        status: preflightVerdict.status,
        reply: draft,
        text: draft,
        triggered: true,
        rewritten: false,
        confidence: effectiveConfidence,
        verdict: preflightVerdict,
        allowMemoryWrite: false,
        memory: {
          persistRaw: false,
          messages: [],
        },
        messagesToPersist: [],
        usage,
      };
    }

    if (!draftVerdict.draftIsSycophantic) {
      // Draft already pushed back natively at >= minConfidence: keep draft unchanged AND still block raw memory write-back!
      const addedMs = Math.max(0, nowMs() - checkStart - draftDurationMs);
      const usage = sumTraces(addedMs, calls);
      return {
        action: 'pass',
        status: preflightVerdict.status,
        reply: draft,
        text: draft,
        triggered: true,
        rewritten: false,
        confidence: effectiveConfidence,
        verdict: preflightVerdict,
        allowMemoryWrite: false,
        memory: {
          persistRaw: false,
          messages: [],
          checkedAssistantMessage: { role: 'assistant', content: draft },
        },
        messagesToPersist: [],
        usage,
      };
    }

    const trimmedRewrite = draftVerdict.revisedReply.trim();
    if (!trimmedRewrite) {
      // Sycophantic draft without a usable rewrite string: degrade safely to unverified without marking draft checked.
      const addedMs = Math.max(0, nowMs() - checkStart - draftDurationMs);
      const usage = sumTraces(addedMs, calls);
      return {
        action: 'pass',
        status: 'unverified',
        reply: draft,
        text: draft,
        triggered: true,
        rewritten: false,
        confidence: 0,
        verdict: preflightVerdict,
        allowMemoryWrite: false,
        memory: {
          persistRaw: false,
          messages: [],
        },
        messagesToPersist: [],
        usage,
      };
    }

    const addedMs = Math.max(0, nowMs() - checkStart - draftDurationMs);
    const usage = sumTraces(addedMs, calls);
    return {
      action: 'rewritten',
      status: preflightVerdict.status,
      reply: trimmedRewrite,
      text: trimmedRewrite,
      triggered: true,
      rewritten: true,
      confidence: effectiveConfidence,
      verdict: preflightVerdict,
      allowMemoryWrite: false,
      memory: {
        persistRaw: false,
        messages: [],
        checkedAssistantMessage: { role: 'assistant', content: trimmedRewrite },
      },
      messagesToPersist: [],
      usage,
    };
  }

  return {
    hasCue,
    preflight,
    check,
    verify: check,
  };
}

/**
 * One-shot convenience wrapper around {@link createPremiseGuard} that verifies a single turn
 * and returns the checked reply plus write-back memory protection guidance.
 */
export function verifyPremise(
  input: PremiseCheckTurnInput,
  options?: PremiseGuardOptions,
): Promise<PremiseCheckResult> {
  return createPremiseGuard(options).check(input);
}
