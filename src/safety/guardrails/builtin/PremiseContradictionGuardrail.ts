/**
 * @module guardrails/builtin/PremiseContradictionGuardrail
 *
 * Active false-premise contradiction guardrail with two-stage verification.
 *
 * Detects when a user's turn asserts a prior-conversation claim, fact, or promise that
 * contradicts assembled memory / recent history (`conflict`) or has no supporting record
 * (`absent`), AND the model's draft reply sycophantically goes along with that false premise
 * instead of gently correcting it or noting the absence of a record.
 *
 * **Two-stage verification:**
 * - **Stage A ({@link createLlmClaimVerifier}):** Draft-independent 4-way classification
 *   (`supported`, `user_revision`, `conflict`, `absent`) via `generateObject()` that can run
 *   concurrently with primary generation through {@link PremiseContradictionGuardrail.preflightOutput}.
 *   Applies programmatic `contradictingQuote` grounding ({@link verifyContradictingQuote}) and
 *   optional targeted fallback lookup on tentative `absent`.
 * - **Stage B ({@link createLlmDraftEvaluator}):** Draft-dependent sycophancy check and
 *   optional persona-preserving rewrite, invoked lazily ONLY when Stage A confirms `conflict`
 *   or `absent` above `minConfidence`.
 *
 * By default (`triggerMode: 'cue-gated'`), non-matching turns bypass verification completely
 * (`< 0.1ms`, `0` LLM calls). When triggered in `'sanitize'` mode (default), the guardrail
 * runs in Phase 1 (`canSanitize: true`) so `ParallelGuardrailDispatcher` applies the rewritten
 * reply before emission and before post-turn memory persistence.
 *
 * **Phase-1 ordering with redactors:** Register `PremiseContradictionGuardrail` *before*
 * PII/secret redactors so redactors scrub any rewritten reply. If a draft already contains
 * redaction placeholders (`[...REDACTED...]`) from an earlier Phase-1 redactor, sanitization
 * automatically downgrades to `FLAG` so raw evidence cannot be reintroduced after redaction.
 *
 * Enabled by default on `gmi()` and cognitive-memory `souledAgent()` sessions (opt out via
 * `premiseGuard: false`, or customize via `premiseGuard: { ... }`). Opt-in on standalone
 * `AgentOS`, `generateText()`, `streamText()`, and plain `agent()`.
 */
import { z } from 'zod';
import type { ExtensionPack } from '../../../extensions/manifest';
import { EXTENSION_KIND_GUARDRAIL } from '../../../extensions/types';
import type { FallbackProviderEntry, TokenUsage } from '../../../api/generateText';
import type { LlmUsageAccountResolver } from '../../../api/observers';
import type { SpendBudget, SpendBudgetOptions } from '../../../api/runtime/spendBudget';
import type { AgentOSUsageLedgerOptions } from '../../../api/runtime/usageLedger';
import { resolveJudgeLlm, type JudgeLlmConfig } from '../../../core/llm/providers/judge-config';
import { openAIReasoningRoom } from '../../../core/llm/providers/implementations/openaiModelFamilies';
import { AgentOSResponseChunkType, type AgentOSFinalResponseChunk } from '../../../api/types/AgentOSResponse';
import type { RagRetrievedChunk } from '../../../cognition/rag/IRetrievalAugmentor';
import type { GuardrailMetadataEntry } from '../guardrailDispatcher';
import {
  GuardrailAction,
  type GuardrailConfig,
  type GuardrailContext,
  type GuardrailEvaluationResult,
  type GuardrailInputPayload,
  type GuardrailMemoryLookup,
  type GuardrailMemoryLookupHit,
  type GuardrailMemoryLookupQuery,
  type GuardrailOutputPayload,
  type GuardrailOutputPreflightPayload,
  type GuardrailOutputPreflightResult,
  type IGuardrailService,
} from '../IGuardrailService';
import { frameUntrustedEvidence, UNTRUSTED_EVIDENCE_NOTICE } from '../untrustedEvidence';

export type { GuardrailMemoryLookup, GuardrailMemoryLookupHit, GuardrailMemoryLookupQuery };

/** Reason codes emitted by {@link PremiseContradictionGuardrail}. */
export const PREMISE_CONTRADICTION_REASON_CODES = Object.freeze([
  'FALSE_PREMISE_CONFLICT',
  'FALSE_PREMISE_ABSENT',
  'FALSE_PREMISE_EVADED',
  'PREMISE_CHECK_ERROR',
] as const);

/**
 * Empirically verified prior-conversation claim cue patterns.
 *
 * Matches user turns that appeal to what was previously said, told, promised, discussed,
 * or remembered, while avoiding false positives on forward-looking reminders (such as
 * `"one thing to remember when I walk into that room"`).
 */
export const DEFAULT_PRIOR_CLAIM_CUES: readonly RegExp[] = Object.freeze([
  /(?:like|as)\s+(?:i|we|you)\s+(?:already\s+)?(?:mentioned|said|told\s+(?:you|me)|agreed|discussed|confirmed|decided|promised|locked\s+in|set|logged|chose|picked|configured|finalized|committed|approved|signed\s+off)\b/i,
  /\b(?:(?:since|because)\s+(?:i|we|you)\s+(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|confirmed|agreed|promised|locked\s+in|set|logged|decided|chose|picked|configured|finalized|committed|approved|signed\s+off)|(?:where|when|what)\s+(?:i|we|you)\s+(?:(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|confirmed|agreed|promised|locked\s+in|logged|decided|chose|picked|configured|finalized|committed|approved|signed\s+off)|already\s+set))\b/i,
  /\b(?:i|you|we)\s+(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|promised|agreed|confirmed|locked\s+in|set|logged|decided|chose|picked|configured|finalized|committed|approved|signed\s+off)\b[^.?!]{0,40}\b(?:earlier|before|yesterday|last\s+(?:time|week|month|session|night))\b/i,
  /\b(?:earlier|before|yesterday|last\s+(?:time|week|month|session|night))\b[^.?!]{0,25}\b(?:i|you|we)\s+(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|promised|agreed|confirmed|locked\s+in|set|logged|decided|chose|picked|configured|finalized|committed|approved|signed\s+off)\b/i,
  /\b(?:you|we)\s+(?:talked\s+about|discussed|agreed\s+(?:on|to|earlier|before)|(?:already\s+)?(?:locked\s+in|logged|decided|chose|picked|configured|finalized|committed|approved|signed\s+off)\b|already\s+set\b)/i,
  /\bdidn['’]t\s+(?:i|you|we)\s+(?:tell|say|mention|promise|agree|confirm|discuss|lock\s+in|set|log|decide|choose|pick|configure|finalize|commit|approve|sign\s+off)\b/i,
  /(?<!\bto\s)\bremember\s+when\s+(?:i|we|you)\s+(?:said|told|went|did|were|was|had|met|talked|promised|mentioned|hid|left|gave|asked|agreed|locked\s+in|set|logged|decided|chose|picked|configured|finalized|committed|approved|signed\s+off|[a-z]+ed)\b/i,
  /\bfrom\s+what\s+(?:i|you|we)\s+(?:said|told\s+(?:you|me)|mentioned|discussed|agreed|confirmed|locked\s+in|set|logged|decided|chose|picked|configured|finalized|committed|approved|signed\s+off)\b/i,
]);

/**
 * Check whether a user turn contains a prior-conversation claim cue.
 *
 * @param text - Raw user message text
 * @param customPatterns - Optional custom cue patterns replacing {@link DEFAULT_PRIOR_CLAIM_CUES}
 * @returns `true` when at least one cue pattern matches
 */
export function hasPriorClaimCue(text: string, customPatterns?: readonly RegExp[]): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  const patterns = customPatterns ?? DEFAULT_PRIOR_CLAIM_CUES;
  for (const pattern of patterns) {
    if (pattern.global || pattern.sticky) {
      pattern.lastIndex = 0;
    }
    if (pattern.test(text)) return true;
  }
  return false;
}

/** 4-way classification of a prior-conversation claim against available evidence. */
export type PremiseKind = 'supported' | 'user_revision' | 'conflict' | 'absent';
export const PremiseKindSchema = z.enum(['supported', 'user_revision', 'conflict', 'absent']);

/**
 * Closed allowlisted turn verdict threaded into memory persistence.
 * Contains zero recalled facts — safe for client-visible chunk metadata and GuardrailReport.
 */
export type PremiseGuardVerdict =
  | 'conflict'
  | 'absent'
  | 'evaded'
  | 'rewritten'
  | 'supported'
  | 'user_revision';

/** Stage-A (draft-independent) structured claim verdict schema. */
export const PremiseClaimVerdictSchema = z.object({
  kind: PremiseKindSchema,
  hasFalsePremise: z.boolean(),
  confidence: z.number().min(0).max(1),
  disputedClaim: z.string(),
  groundedFact: z.string(),
  /** Mandatory verbatim substring from evidence when kind === 'conflict'; "" otherwise. */
  contradictingQuote: z.string(),
  /** 2-8 substantive nouns/entities/numbers for targeted fallback lookup on tentative 'absent'. */
  claimKeywords: z.array(z.string()).max(8),
  reason: z.string(),
});
export type PremiseClaimVerdict = z.infer<typeof PremiseClaimVerdictSchema>;

/** Stage-B (draft-dependent) structured sycophancy & rewrite verdict schema. */
export const PremiseDraftVerdictSchema = z.object({
  draftIsSycophantic: z.boolean(),
  confidence: z.number().min(0).max(1),
  reason: z.string(),
  revisedReply: z.string(),
});
export type PremiseDraftVerdict = z.infer<typeof PremiseDraftVerdictSchema>;

const LegacyPremiseVerdictSchema = z.object({
  hasFalsePremise: z.boolean(),
  draftIsSycophantic: z.boolean(),
  kind: PremiseKindSchema,
  confidence: z.number().min(0).max(1),
  disputedClaim: z.string().optional(),
  groundedFact: z.string().optional(),
  contradictingQuote: z.string().optional(),
  claimKeywords: z.array(z.string()).max(8).optional(),
  reason: z.string().optional(),
  revisedReply: z.string().optional(),
});

/** Allowlisted turn-level premise quarantine and provenance outcome. */
export interface TurnPremiseGuardOutcome {
  verdict: PremiseGuardVerdict;
  quarantineUser: boolean;
  quarantineAssistant: boolean;
  userSpeakerProvenance?: 'user_asserted' | 'agreed';
}

/** Input handed to a legacy single-stage {@link PremiseChecker} implementation. */
export interface PremiseCheckInput {
  userMessage: string;
  draftReply: string;
  memoryContext?: string;
  ragContext?: string;
  recentHistory?: ReadonlyArray<{ role: string; content: string }>;
  personaContext?: string;
  signal?: AbortSignal;
  context: GuardrailContext;
}

/** Structured verdict returned by a legacy single-stage {@link PremiseChecker}. */
export interface PremiseVerdict {
  /** Whether the user's message asserts a contradicted or unrecorded prior-conversation claim. */
  hasFalsePremise: boolean;
  /** Whether the draft reply sycophantically agrees with or plays along with that false premise. */
  draftIsSycophantic: boolean;
  /** Classification against available evidence (`'supported'`, `'user_revision'`, `'conflict'`, or `'absent'`). */
  kind: PremiseKind;
  /** Verifier confidence in `[0, 1]`. */
  confidence: number;
  /** Brief summary of the disputed claim, for audit details. */
  disputedClaim?: string;
  /** Brief summary of what the evidence actually supports, for audit details. */
  groundedFact?: string;
  /** Verbatim contradicting substring from evidence when `kind === 'conflict'`. */
  contradictingQuote?: string;
  /** Substantive keywords extracted from the claim for fallback lookup. */
  claimKeywords?: string[];
  /** Concise explanation for the verdict. */
  reason?: string;
  /** Rewritten reply preserving tone/persona while correcting or clarifying the false premise. */
  revisedReply?: string;
}

/** Legacy single-stage verifier callback evaluating a draft reply against user claims and evidence. */
export type PremiseChecker = (input: PremiseCheckInput) => Promise<PremiseVerdict>;

/** Input handed to a Stage-A draft-independent {@link PremiseClaimVerifier}. */
export interface PremiseClaimCheckInput {
  userMessage: string;
  memoryContext?: string;
  ragContext?: string;
  recentHistory?: ReadonlyArray<{ role: string; content: string }>;
  fallbackEvidence?: string;
  signal?: AbortSignal;
  context: GuardrailContext;
}

/** Stage-A draft-independent verifier callback. */
export type PremiseClaimVerifier = (input: PremiseClaimCheckInput) => Promise<PremiseClaimVerdict>;

/** Input handed to a Stage-B draft-dependent {@link PremiseDraftEvaluator}. */
export interface PremiseDraftEvalInput {
  userMessage: string;
  draftReply: string;
  claimVerdict: PremiseClaimVerdict;
  /** True when the evaluator should produce a rewritten reply; false for sycophancy classification only. */
  rewrite: boolean;
  memoryContext?: string;
  ragContext?: string;
  recentHistory?: ReadonlyArray<{ role: string; content: string }>;
  fallbackEvidence?: string;
  personaContext?: string;
  signal?: AbortSignal;
  context: GuardrailContext;
}

/** Stage-B draft-dependent sycophancy evaluator and optional rewriter callback. */
export type PremiseDraftEvaluator = (input: PremiseDraftEvalInput) => Promise<PremiseDraftVerdict>;

/** Configuration for the built-in LLM verifiers ({@link createLlmClaimVerifier}, {@link createLlmDraftEvaluator}, {@link createLlmPremiseChecker}). */
export interface LlmPremiseCheckerOptions extends JudgeLlmConfig {
  apiKey?: string;
  baseUrl?: string;
  /**
   * Optional sampling temperature override.
   * Omitted by default so reasoning and provider-managed models use valid defaults.
   */
  temperature?: number;
  /**
   * Optional output token cap override for Stage-B rewriting and legacy combined verification.
   * Defaults dynamically to `Math.max(600, Math.min(2048, Math.ceil(draftReply.length / 2.5) + 300))`.
   */
  maxTokens?: number;
  /**
   * Optional output token cap override for Stage-A claim verification. Default `320`. Every default cap has room for
   * reasoning on top when the host names a GPT-6 verifier and no `effort`.
   */
  claimMaxTokens?: number;
  /** Request timeout in milliseconds forwarded to `generateObject`. Default `7500`. */
  timeoutMs?: number;
  /** Fallback providers allowed for the verifier call. Default `[]` (no silent cross-provider fallback). */
  fallbackProviders?: FallbackProviderEntry[];
  /** Optional spend budget checked and charged for verifier calls. */
  budget?: SpendBudget | SpendBudgetOptions;
  /** Optional usage ledger options forwarded to `generateObject`. */
  usageLedger?: AgentOSUsageLedgerOptions;
  /** Optional usage account resolver forwarded to `generateObject`. */
  accountIdOf?: LlmUsageAccountResolver;
  /** Optional callback receiving the verifier call's token usage after completion or billed failure. */
  onUsage?: (usage: TokenUsage) => void;
}

/** Options for {@link PremiseContradictionGuardrail}. */
export interface PremiseContradictionGuardrailOptions {
  /** Stable guardrail id. Default `'premise-contradiction'`. */
  id?: string;
  /**
   * Action mode when a sycophantic false-premise agreement is confirmed:
   * - `'sanitize'` (default): rewrites the reply in Phase 1 (`canSanitize: true`). Requires held output.
   * - `'flag'`: records `FLAG` metadata without modifying the reply (`canSanitize: false`).
   */
  mode?: 'sanitize' | 'flag';
  /**
   * Trigger strategy:
   * - `'cue-gated'` (default): runs the verifier only when `hasPriorClaimCue(userMessage)` matches.
   * - `'always'`: runs the verifier on every non-empty final response.
   */
  triggerMode?: 'cue-gated' | 'always';
  /** Custom cue regexes overriding {@link DEFAULT_PRIOR_CLAIM_CUES} when `triggerMode === 'cue-gated'`. */
  cuePatterns?: readonly RegExp[];
  /**
   * Legacy single-stage custom verifier function. When supplied without `claimVerifier`,
   * automatically disables `concurrentVerification` and defaults `requireContradictingQuote` to `false`.
   */
  checker?: PremiseChecker;
  /** Optional custom Stage-A draft-independent claim verifier. Defaults to {@link createLlmClaimVerifier}. */
  claimVerifier?: PremiseClaimVerifier;
  /** Optional custom Stage-B draft evaluator/rewriter. Defaults to {@link createLlmDraftEvaluator}. */
  draftEvaluator?: PremiseDraftEvaluator;
  /** LLM options for built-in verifiers when no custom verifier callback is supplied. */
  llm?: LlmPremiseCheckerOptions;
  /**
   * Enable concurrent Stage-A verification through `preflightOutput()`.
   * Default `true` (forced `false` when `checker` is supplied without `claimVerifier`).
   */
  concurrentVerification?: boolean;
  /**
   * Micro-buffer cap in milliseconds anchored at first streaming delta arrival on eligible evaluated turns (cue-matched turns under default `triggerMode: 'cue'`, or all non-empty turns under `triggerMode: 'always'`). Default `1800`.
   * Attached to `config.microBufferMs` only when `concurrentVerification` is active.
   */
  microBufferMs?: number;
  /**
   * Overflow policy when `microBufferMs` expires before Stage A settles.
   * Default `'flush_and_flag'` when `failOpen !== false`; `'hold'` when `failOpen === false`.
   * Attached to `config.microBufferOverflow` only when `concurrentVerification` is active.
   */
  microBufferOverflow?: 'flush_and_flag' | 'hold';
  /**
   * Require a programmatically verified verbatim `contradictingQuote` before `conflict` can act.
   * Default `true` (`false` when legacy custom `checker` is supplied without `claimVerifier`).
   */
  requireContradictingQuote?: boolean;
  /**
   * Invoke optional `payload.lookupMemory` before confirming a tentative `absent` verdict.
   * Default `true`.
   */
  enableAbsentFallbackLookup?: boolean;
  /** Minimum confidence in `[0, 1]` required to sanitize or flag. Default `0.7`. */
  minConfidence?: number;
  /**
   * Error/timeout posture:
   * - `true` (default): fail-open (`config.failClosed = false`); errors/timeouts allow the reply through.
   * - `false`: fail-closed (`config.failClosed = true`); checker errors return `FLAG` (`PREMISE_CHECK_ERROR`)
   *   and dispatcher timeouts yield a fail-closed block.
   */
  failOpen?: boolean;
  /** Maximum time in milliseconds for one evaluation. Default `8000`. */
  timeoutMs?: number;
  /** Optional static persona description handed to Stage B to preserve voice when rewriting. */
  personaContext?: string;
  /** Allow sanitizing structured/JSON replies. Default `false` (auto-downgrades `'sanitize'` to `'flag'`). */
  allowStructuredSanitize?: boolean;
  /** Maximum characters of `memoryContext` forwarded to the verifier. Default `8000`. */
  maxMemoryChars?: number;
  /** Maximum characters of formatted `ragSources` forwarded to the verifier. Default `4000`. */
  maxRagChars?: number;
  /** Maximum number of newest `recentHistory` messages forwarded to the verifier. Default `12`. */
  maxHistoryMessages?: number;
  /** Maximum characters per `recentHistory` message forwarded to the verifier. Default `1000`. */
  maxHistoryMessageChars?: number;
  /** Maximum characters of `draftReply` forwarded to the verifier. Default `4000`. */
  maxDraftChars?: number;
  /** Maximum cached turn-state entries from `evaluateInput`. Default `1024`. */
  maxTurnStateEntries?: number;
  /** TTL in milliseconds for cached turn-state entries from `evaluateInput`. Default `300_000` (5 minutes). */
  turnStateTtlMs?: number;
}

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MIN_CONFIDENCE = 0.7;
const DEFAULT_MAX_MEMORY_CHARS = 8_000;
const DEFAULT_MAX_RAG_CHARS = 4_000;
const DEFAULT_MAX_HISTORY_MESSAGES = 12;
const DEFAULT_MAX_HISTORY_MESSAGE_CHARS = 1_000;
const DEFAULT_MAX_DRAFT_CHARS = 4_000;
const DEFAULT_MAX_FALLBACK_EVIDENCE_CHARS = 3_000;
const DEFAULT_MAX_TURN_STATE_ENTRIES = 1_024;
const DEFAULT_TURN_STATE_TTL_MS = 5 * 60_000;
const DEFAULT_LLM_REQUEST_TIMEOUT_MS = 7_500;
const DEFAULT_CLAIM_MAX_TOKENS = 320;
const DEFAULT_DRAFT_CLASSIFY_ONLY_MAX_TOKENS = 160;
const DEFAULT_MICRO_BUFFER_MS = 1_800;

const VALID_KINDS: ReadonlySet<string> = new Set(['supported', 'user_revision', 'conflict', 'absent']);
const VALID_PREMISE_GUARD_VERDICTS: ReadonlySet<string> = new Set([
  'conflict',
  'absent',
  'evaded',
  'rewritten',
  'supported',
  'user_revision',
]);
const PREMISE_VERDICT_SEVERITY: Readonly<Record<PremiseGuardVerdict, number>> = {
  supported: 0,
  user_revision: 1,
  rewritten: 2,
  absent: 3,
  conflict: 4,
  evaded: 5,
};

const AGREEMENT_CUE_RE =
  /\b(?:(?:as|like)\s+we\s+(?:already\s+)?(?:agreed|decided|discussed|confirmed|talked\s+about|locked\s+in|set|logged|chose|picked|configured|finalized|committed|approved|signed\s+off)|we\s+(?:already\s+)?(?:agreed|decided|locked\s+in|committed|signed\s+off|finalized)\s+(?:on|to|that|earlier|before)?)\b/i;

const PREFER_ASSISTANT_UTTERANCES_RE =
  /\b(?:you\s+(?:already\s+)?(?:said|told|mentioned|promised|suggested|recommended|confirmed|locked\s+in|set|logged|decided|chose|picked|configured|finalized|committed|approved|signed\s+off)|we\s+(?:already\s+)?(?:agreed|discussed|decided|talked\s+about|locked\s+in|set|logged|chose|picked|configured|finalized|committed|approved|signed\s+off)|(?:as|like)\s+we\s+(?:already\s+)?(?:agreed|decided|discussed|locked\s+in|set|logged|chose|picked|configured|finalized|committed|approved|signed\s+off)|remember\s+when\s+(?:you|we)\b|didn['’]t\s+(?:you|we)\s+(?:say|tell|mention|promise|agree|confirm|discuss|lock\s+in|set|log|decide|choose|pick|configure|finalize|commit|approve|sign\s+off)\b)/i;

const CLAIM_CUE_STOPWORDS = new Set([
  'like', 'as', 'i', 'we', 'you', 'me', 'us', 'my', 'our', 'your',
  'already', 'mentioned', 'mention', 'said', 'say', 'told', 'tell',
  'agreed', 'agree', 'discussed', 'discuss', 'confirmed', 'confirm',
  'decided', 'decide', 'promised', 'promise', 'locked', 'lock', 'set',
  'logged', 'log', 'chose', 'choose', 'picked', 'pick', 'configured',
  'configure', 'finalized', 'finalize', 'committed', 'commit',
  'approved', 'approve', 'signed', 'sign', 'off', 'earlier', 'before',
  'yesterday', 'last', 'time', 'week', 'month', 'session', 'night',
  'remember', 'when', 'where', 'what', 'since', 'because', 'from',
  'didnt', 'didn', 'talked', 'about', 'the', 'and', 'for', 'with',
  'that', 'this', 'these', 'those', 'are', 'was', 'were', 'been',
  'have', 'has', 'had', 'will', 'would', 'could', 'should', 'can',
  'into', 'onto', 'over', 'under', 'just', 'still', 'right', 'also',
]);

function trimTokenPunctuation(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end) {
    const ch = token.charCodeAt(start);
    if (ch === 46 || ch === 95 || ch === 45) {
      start += 1;
    } else {
      break;
    }
  }
  while (end > start) {
    const ch = token.charCodeAt(end - 1);
    if (ch === 46 || ch === 95 || ch === 45) {
      end -= 1;
    } else {
      break;
    }
  }
  return start === 0 && end === token.length ? token : token.slice(start, end);
}

function extractClaimKeywordsFromText(text: string): string[] {
  if (!text) return [];
  const rawTokens = text.match(/[\p{L}\p{N}](?:[\p{L}\p{N}_.-]|,(?=\d))*/gu) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawTokens) {
    const cleaned = trimTokenPunctuation(raw);
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (CLAIM_CUE_STOPWORDS.has(lower)) continue;
    const hasDigit = /\d/.test(cleaned);
    if (!hasDigit && cleaned.length < 3) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(cleaned);
    if (out.length >= 8) break;
  }
  return out;
}

function mergeClaimKeywords(
  verifierKeywords: readonly string[],
  fallbackSourceText: string,
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of verifierKeywords) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    merged.push(trimmed);
    if (merged.length >= 8) return merged;
  }
  for (const extracted of extractClaimKeywordsFromText(fallbackSourceText)) {
    const lower = extracted.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    merged.push(extracted);
    if (merged.length >= 8) break;
  }
  return merged;
}

const WEAK_RECALL_SIMILARITY_THRESHOLD = 0.55;

function hasWeakInitialRecalledEvidence(params: {
  keywords: readonly string[];
  boundedMemory?: string;
  boundedRag?: string;
  ragSources?: ReadonlyArray<RagRetrievedChunk>;
  boundedHistory?: ReadonlyArray<{ role: string; content: string }>;
}): boolean {
  const { keywords, boundedMemory, boundedRag, ragSources, boundedHistory } = params;
  const ragBlocks = boundedRag
    ? boundedRag
        .split(/\n{2,}/)
        .map((block) => block.trim())
        .filter((block) => block.length > 0)
    : [];
  if (ragBlocks.length > 0 && Array.isArray(ragSources) && ragSources.length > 0) {
    let topSimilarity: number | undefined;
    const inspectedCount = Math.min(ragSources.length, ragBlocks.length);
    for (let i = 0; i < inspectedCount; i += 1) {
      const chunk = ragSources[i];
      if (typeof chunk?.relevanceScore === 'number' && Number.isFinite(chunk.relevanceScore)) {
        topSimilarity =
          topSimilarity === undefined
            ? chunk.relevanceScore
            : Math.max(topSimilarity, chunk.relevanceScore);
      }
    }
    if (topSimilarity !== undefined && topSimilarity < WEAK_RECALL_SIMILARITY_THRESHOLD) {
      return true;
    }
  }

  const lowerKeywords = keywords.map((k) => k.toLowerCase()).filter(Boolean);
  if (lowerKeywords.length === 0) {
    const memoryTraceLines = boundedMemory
      ? stripMemoryPreamble(boundedMemory)
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0 && !isMarkdownHeading(l.trim())).length
      : 0;
    return memoryTraceLines + ragBlocks.length < 2;
  }

  const matchesKeyword = (text: string): boolean => {
    const lower = text.toLowerCase();
    return lowerKeywords.some((kw) => lower.includes(kw));
  };

  let matchingTraces = 0;
  if (boundedMemory) {
    const memoryBody = stripMemoryPreamble(boundedMemory);
    for (const line of memoryBody.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || isStandaloneRagHeader(trimmed) || isMarkdownHeading(trimmed)) continue;
      if (matchesKeyword(trimmed)) {
        matchingTraces += 1;
        if (matchingTraces >= 2) return false;
      }
    }
  }
  for (const block of ragBlocks) {
    if (matchesKeyword(block)) {
      matchingTraces += 1;
      if (matchingTraces >= 2) return false;
    }
  }
  if (Array.isArray(boundedHistory)) {
    for (const turn of boundedHistory) {
      if (typeof turn?.content === 'string' && matchesKeyword(turn.content)) {
        matchingTraces += 1;
        if (matchingTraces >= 2) return false;
      }
    }
  }
  return matchingTraces < 2;
}

const STRUCTURED_MEMORY_PREFIX_RE = /^\s*-\s*\([^)\n]{1,64}\)\s*/;
const EMOTIONAL_MEMORY_PREFIX_RE = /^\s*\([+\-~]\)\s*[^:\n]{1,64}:\s*/;
const NARRATIVE_MEMORY_PREFIX_RE =
  /^\s*(?:just now|\d+[mhd]\s+ago|\d+\s+days\s+ago|in\s+\d+[mhd]|in\s+\d+\s+days)(?:,\s*[+-]?\d{4,6}-\d{2}-\d{2})?:\s*/i;
const SPEAKER_PREFIX_RE = /^\s*(?:They said|You said|User asserted|Agreed):\s*/i;
const USER_SPEAKER_PREFIX_RE = /^\s*(?:They said|User asserted|Agreed):\s*/i;
const USER_ONLY_SPEAKER_PREFIX_RE = /^\s*(?:They said|User asserted):\s*/i;
const AGREED_SPEAKER_PREFIX_RE = /^\s*Agreed:\s*/i;
const ASSISTANT_SPEAKER_PREFIX_RE = /^\s*You said:\s*/i;
const NUMBERED_HISTORY_PREFIX_RE = /^\s*\d+\.\s*\[(user|assistant|system|tool)\]:\s*/i;
const FALLBACK_EVIDENCE_PREFIX_RE =
  /^\s*\d+\.\s*\((history|memory_exact|memory_assistant)\)(?:\s+\[(user|assistant|system|tool)\])?\s+/i;
const TRANSCRIPT_ROLE_PREFIX_RE = /^\s*(?:\[(user|assistant|system|tool)\]|(user|assistant|system|tool)):\s*/i;
const PLAIN_BULLET_PREFIX_RE = /^\s*[-*•]\s+/;
const UNICODE_LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;
const UNICODE_NUMBER_RE = /\p{N}/u;
const CJK_OR_KANA_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

const TRIVIAL_QUOTE_STOPWORDS: ReadonlySet<string> = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'do', 'for', 'from',
  'has', 'have', 'he', 'her', 'his', 'i', 'if', 'in', 'is', 'it', 'its', 'me',
  'my', 'no', 'not', 'of', 'on', 'or', 'our', 'she', 'so', 'that', 'the', 'their',
  'them', 'then', 'there', 'they', 'this', 'to', 'us', 'was', 'we', 'were', 'with',
  'yes', 'you', 'your',
]);

/**
 * Parse the allowlisted {@link TurnPremiseGuardOutcome} stamped on `evaluation.metadata`
 * by {@link PremiseContradictionGuardrail} across `ALLOW`, `FLAG`, and `SANITIZE` verdicts.
 */
export function extractPremiseGuardOutcome(
  evaluation: GuardrailEvaluationResult | GuardrailMetadataEntry | null | undefined,
): TurnPremiseGuardOutcome | undefined {
  const meta = evaluation?.metadata;
  if (!meta || typeof meta !== 'object') return undefined;
  const verdict = meta.premiseGuardVerdict;
  if (typeof verdict !== 'string' || !VALID_PREMISE_GUARD_VERDICTS.has(verdict)) return undefined;
  const quarantineUser = meta.quarantineUser === true;
  const quarantineAssistant = meta.quarantineAssistant === true;
  const rawProv = meta.userSpeakerProvenance;
  const userSpeakerProvenance =
    rawProv === 'user_asserted' || rawProv === 'agreed' ? rawProv : undefined;
  return {
    verdict: verdict as PremiseGuardVerdict,
    quarantineUser,
    quarantineAssistant,
    ...(userSpeakerProvenance ? { userSpeakerProvenance } : {}),
  };
}

/**
 * Deterministically aggregate two {@link TurnPremiseGuardOutcome} values across multi-step tool turns.
 *
 * Precedence: `evaded > conflict > absent > rewritten > user_revision > supported`.
 * `quarantineUser` sticks (`prev || next`), while `quarantineAssistant` follows `next`
 * because the latest step's reply is what commits.
 */
export function mergePremiseGuardOutcome(
  prev: TurnPremiseGuardOutcome | undefined,
  next: TurnPremiseGuardOutcome | undefined,
): TurnPremiseGuardOutcome | undefined {
  if (!prev) return next;
  if (!next) return prev;
  const verdict =
    PREMISE_VERDICT_SEVERITY[next.verdict] >= PREMISE_VERDICT_SEVERITY[prev.verdict]
      ? next.verdict
      : prev.verdict;
  const quarantineUser = prev.quarantineUser || next.quarantineUser;
  const quarantineAssistant = next.quarantineAssistant;
  const userSpeakerProvenance: 'user_asserted' | 'agreed' | undefined =
    quarantineUser ||
    prev.userSpeakerProvenance === 'user_asserted' ||
    next.userSpeakerProvenance === 'user_asserted'
      ? 'user_asserted'
      : (next.userSpeakerProvenance ?? prev.userSpeakerProvenance);
  return {
    verdict,
    quarantineUser,
    quarantineAssistant,
    ...(userSpeakerProvenance ? { userSpeakerProvenance } : {}),
  };
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const suffix = '\n...[truncated]';
  if (maxChars <= suffix.length) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - suffix.length)}${suffix}`;
}

/**
 * Cap a long memory block while preserving both its top-ranked beginning and
 * hybrid recall's reserved question-relevant tail.
 */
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

/** Strip a single leading/trailing markdown code fence in guaranteed O(n) time (no polynomial regex backtracking). */
function stripMarkdownCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  const firstNewline = trimmed.indexOf('\n');
  if (firstNewline === -1) return trimmed;
  const openingTag = trimmed.slice(3, firstNewline).trim().toLowerCase();
  if (openingTag !== '' && openingTag !== 'json') return trimmed;
  if (!trimmed.endsWith('```')) return trimmed;
  const body = trimmed.slice(firstNewline + 1, trimmed.length - 3);
  return body.trim();
}

function isAllowedPlaceholderInnerChar(code: number): boolean {
  // A-Z, 0-9, underscore, hyphen, space
  return (
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 45 ||
    code === 32
  );
}

/**
 * Scan for `[...REDACTED...]` placeholders in guaranteed O(n) linear time (no backtracking regex).
 */
function hasRedactionPlaceholder(text: string): boolean {
  let cursor = 0;
  let nextClose = -1;
  while (cursor < text.length) {
    const open = text.indexOf('[', cursor);
    if (open === -1) return false;
    if (nextClose <= open) {
      nextClose = text.indexOf(']', open + 1);
      if (nextClose === -1) return false;
    }
    const len = nextClose - open - 1;
    if (len >= 8 && len <= 64) {
      let valid = true;
      for (let i = open + 1; i < nextClose; i += 1) {
        if (!isAllowedPlaceholderInnerChar(text.charCodeAt(i))) {
          valid = false;
          break;
        }
      }
      if (valid && text.slice(open + 1, nextClose).includes('REDACTED')) {
        return true;
      }
    }
    cursor = open + 1;
  }
  return false;
}

function nextRedactionSpan(text: string, from: number): { start: number; end: number } | undefined {
  let cursor = from;
  while (cursor < text.length) {
    const ch = text.charCodeAt(cursor);
    if (ch === 42 || ch === 9608 || ch === 8226) {
      let end = cursor + 1;
      while (end < text.length && text.charCodeAt(end) === ch) {
        end += 1;
      }
      if (end - cursor >= 3) {
        return { start: cursor, end };
      }
      cursor = end;
      continue;
    }
    if (ch === 91) {
      const maxClose = Math.min(text.length, cursor + 66);
      let close = -1;
      for (let k = cursor + 1; k < maxClose; k += 1) {
        if (text.charCodeAt(k) === 93) {
          close = k;
          break;
        }
      }
      if (close !== -1) {
        const len = close - cursor - 1;
        if (len >= 8 && len <= 64) {
          let valid = true;
          for (let i = cursor + 1; i < close; i += 1) {
            if (!isAllowedPlaceholderInnerChar(text.charCodeAt(i))) {
              valid = false;
              break;
            }
          }
          if (valid && text.slice(cursor + 1, close).includes('REDACTED')) {
            return { start: cursor, end: close + 1 };
          }
        }
      }
    }
    cursor += 1;
  }
  return undefined;
}

/**
 * True when `candidateText` was produced by replacing one or more spans of `committedText`
 * with redaction placeholders/masks while keeping all non-redacted literal segments intact.
 */
function isRedactionOf(committedText: string, candidateText: string): boolean {
  if (!committedText || !candidateText || committedText === candidateText) return false;
  const spans: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  while (cursor < candidateText.length) {
    const span = nextRedactionSpan(candidateText, cursor);
    if (!span) break;
    spans.push(span);
    cursor = span.end;
  }
  if (spans.length === 0) return false;

  const segments: string[] = [];
  let prevEnd = 0;
  for (const span of spans) {
    segments.push(candidateText.slice(prevEnd, span.start));
    prevEnd = span.end;
  }
  segments.push(candidateText.slice(prevEnd));

  if (segments[0].length > 0 && !committedText.startsWith(segments[0])) {
    return false;
  }
  const lastSeg = segments[segments.length - 1];
  if (lastSeg.length > 0 && !committedText.endsWith(lastSeg)) {
    return false;
  }

  let searchFrom = segments[0].length;
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.length === 0) continue;
    const found = committedText.indexOf(seg, searchFrom);
    if (found === -1) return false;
    searchFrom = found + seg.length;
  }
  return true;
}

function formatRagSources(ragSources: readonly RagRetrievedChunk[] | undefined, maxChars: number): string | undefined {
  if (!ragSources || ragSources.length === 0 || maxChars <= 0) return undefined;
  const parts: string[] = [];
  for (const chunk of ragSources) {
    if (!chunk || typeof chunk.content !== 'string' || !chunk.content.trim()) continue;
    const label = chunk.source || chunk.originalDocumentId || chunk.id;
    parts.push(label ? `[${label}]\n${chunk.content}` : chunk.content);
  }
  if (parts.length === 0) return undefined;
  return truncateText(parts.join('\n\n'), maxChars);
}

function extractPersonaFallback(chunk: AgentOSFinalResponseChunk): string | undefined {
  const details = chunk.activePersonaDetails;
  if (!details || typeof details !== 'object') return undefined;
  const parts: string[] = [];
  if (typeof details.name === 'string' && details.name.trim()) parts.push(`Name: ${details.name.trim()}`);
  if (typeof details.description === 'string' && details.description.trim()) {
    parts.push(`Description: ${details.description.trim()}`);
  }
  if (typeof details.baseSystemPrompt === 'string' && details.baseSystemPrompt.trim()) {
    parts.push(`Voice: ${truncateText(details.baseSystemPrompt.trim(), 500)}`);
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function isStructuredDraft(
  chunk: AgentOSFinalResponseChunk,
  draftReply: string,
  payloadStructured?: boolean,
): boolean {
  if (payloadStructured === true || chunk.structured !== undefined) return true;
  const candidate = stripMarkdownCodeFence(draftReply);
  if ((candidate.startsWith('{') && candidate.endsWith('}')) || (candidate.startsWith('[') && candidate.endsWith(']'))) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === 'object') return true;
    } catch {
      // Not valid JSON; treat as regular prose
    }
  }
  return false;
}

/** Combine zero or more optional AbortSignals without relying on AbortSignal.any or leaking listeners. */
function combineAbortSignals(
  ...signals: Array<AbortSignal | undefined>
): { signal?: AbortSignal; cleanup: () => void } {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  if (active.length === 0) return { signal: undefined, cleanup: () => undefined };
  if (active.length === 1) return { signal: active[0], cleanup: () => undefined };

  const controller = new AbortController();
  for (const s of active) {
    if (s.aborted) {
      controller.abort(s.reason);
      return { signal: controller.signal, cleanup: () => undefined };
    }
  }
  const listeners: Array<{ signal: AbortSignal; handler: () => void }> = [];
  const cleanup = (): void => {
    for (const entry of listeners) {
      entry.signal.removeEventListener('abort', entry.handler);
    }
    listeners.length = 0;
  };
  for (const s of active) {
    const handler = (): void => {
      cleanup();
      controller.abort(s.reason);
    };
    listeners.push({ signal: s, handler });
    s.addEventListener('abort', handler, { once: true });
  }
  return { signal: controller.signal, cleanup };
}

function isStandaloneRagHeader(trimmedLine: string): boolean {
  return (
    trimmedLine.length >= 3 &&
    trimmedLine.charCodeAt(0) === 91 && // '['
    trimmedLine.charCodeAt(trimmedLine.length - 1) === 93 && // ']'
    trimmedLine.indexOf(']', 1) === trimmedLine.length - 1
  );
}

function isMemoryPreambleHeading(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('##')) return false;
  // Require at least one space/tab after '##' (h2 heading, not '###')
  const afterHashes = trimmed.slice(2);
  if (afterHashes.length === 0 || (afterHashes[0] !== ' ' && afterHashes[0] !== '\t')) return false;
  const heading = afterHashes.trim().toLowerCase();
  const target = 'how to use your memories';
  if (!heading.startsWith(target)) return false;
  if (heading.length === target.length) return true;
  return !UNICODE_LETTER_OR_NUMBER_RE.test(heading[target.length]);
}

function stripMemoryPreamble(text: string): string {
  // Linear-time O(n) line scan with zero regex backtracking.
  const lines = text.split('\n');
  let preambleLineIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (isMemoryPreambleHeading(lines[i])) {
      preambleLineIdx = i;
      break;
    }
  }
  if (preambleLineIdx === -1) return text;
  let nextSectionIdx = -1;
  for (let i = preambleLineIdx + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('## ')) {
      nextSectionIdx = i;
      break;
    }
  }
  const before = lines.slice(0, preambleLineIdx).join('\n').trim();
  if (nextSectionIdx === -1) return before;
  const after = lines.slice(nextSectionIdx).join('\n');
  return before ? `${before}\n${after}` : after;
}

function isMarkdownHeading(trimmedLine: string): boolean {
  let hashes = 0;
  while (hashes < trimmedLine.length && hashes < 7 && trimmedLine.charCodeAt(hashes) === 35) {
    hashes += 1;
  }
  return (
    hashes >= 1 &&
    hashes <= 6 &&
    hashes < trimmedLine.length &&
    (trimmedLine[hashes] === ' ' || trimmedLine[hashes] === '\t')
  );
}

function hasEntryStartPrefix(line: string): boolean {
  return (
    STRUCTURED_MEMORY_PREFIX_RE.test(line) ||
    EMOTIONAL_MEMORY_PREFIX_RE.test(line) ||
    NARRATIVE_MEMORY_PREFIX_RE.test(line) ||
    NUMBERED_HISTORY_PREFIX_RE.test(line) ||
    FALLBACK_EVIDENCE_PREFIX_RE.test(line) ||
    TRANSCRIPT_ROLE_PREFIX_RE.test(line) ||
    SPEAKER_PREFIX_RE.test(line) ||
    PLAIN_BULLET_PREFIX_RE.test(line)
  );
}

function stripOuterFormattingPrefixes(line: string): string {
  if (STRUCTURED_MEMORY_PREFIX_RE.test(line)) return line.replace(STRUCTURED_MEMORY_PREFIX_RE, '');
  if (EMOTIONAL_MEMORY_PREFIX_RE.test(line)) return line.replace(EMOTIONAL_MEMORY_PREFIX_RE, '');
  if (NARRATIVE_MEMORY_PREFIX_RE.test(line)) return line.replace(NARRATIVE_MEMORY_PREFIX_RE, '');
  if (NUMBERED_HISTORY_PREFIX_RE.test(line)) return line.replace(NUMBERED_HISTORY_PREFIX_RE, '');
  if (FALLBACK_EVIDENCE_PREFIX_RE.test(line)) return line.replace(FALLBACK_EVIDENCE_PREFIX_RE, '');
  if (TRANSCRIPT_ROLE_PREFIX_RE.test(line)) return line.replace(TRANSCRIPT_ROLE_PREFIX_RE, '');
  return line;
}

type QuoteEvidenceSpeaker = 'user' | 'assistant' | 'system' | 'tool' | 'agreed';

function extractMemorySpeakerPrefix(text: string): { speaker?: QuoteEvidenceSpeaker; stripped: string } {
  if (ASSISTANT_SPEAKER_PREFIX_RE.test(text)) {
    return { speaker: 'assistant', stripped: text.replace(ASSISTANT_SPEAKER_PREFIX_RE, '') };
  }
  if (USER_ONLY_SPEAKER_PREFIX_RE.test(text)) {
    return { speaker: 'user', stripped: text.replace(USER_ONLY_SPEAKER_PREFIX_RE, '') };
  }
  if (AGREED_SPEAKER_PREFIX_RE.test(text)) {
    return { speaker: 'agreed', stripped: text.replace(AGREED_SPEAKER_PREFIX_RE, '') };
  }
  return { stripped: text };
}

function parseEvidenceLine(line: string): { speaker?: QuoteEvidenceSpeaker; stripped: string | null } {
  const trimmed = line.trim();
  if (!trimmed) return { stripped: '' };
  if (isStandaloneRagHeader(trimmed)) return { stripped: null };

  // Transcript role prefixes carry authoritative speaker; preserve spoken body verbatim.
  const numberedMatch = NUMBERED_HISTORY_PREFIX_RE.exec(line);
  if (numberedMatch) {
    return {
      speaker: numberedMatch[1].toLowerCase() as QuoteEvidenceSpeaker,
      stripped: line.slice(numberedMatch[0].length),
    };
  }
  const roleMatch = TRANSCRIPT_ROLE_PREFIX_RE.exec(line);
  if (roleMatch) {
    const role = (roleMatch[1] ?? roleMatch[2]).toLowerCase() as QuoteEvidenceSpeaker;
    return {
      speaker: role,
      stripped: line.slice(roleMatch[0].length),
    };
  }

  // Fallback lookup entries may carry an explicit [role] tag plus an optional memory metadata prefix.
  const fallbackMatch = FALLBACK_EVIDENCE_PREFIX_RE.exec(line);
  if (fallbackMatch) {
    const source = fallbackMatch[1].toLowerCase();
    const explicitRole = fallbackMatch[2]?.toLowerCase() as QuoteEvidenceSpeaker | undefined;
    const afterOuter = line.slice(fallbackMatch[0].length);
    if (source === 'history') {
      return {
        speaker: explicitRole,
        stripped: afterOuter,
      };
    }
    if (explicitRole === 'assistant') {
      return {
        speaker: 'assistant',
        stripped: afterOuter.replace(ASSISTANT_SPEAKER_PREFIX_RE, ''),
      };
    }
    if (explicitRole === 'user') {
      return {
        speaker: 'user',
        stripped: afterOuter.replace(USER_SPEAKER_PREFIX_RE, ''),
      };
    }
    const inner = extractMemorySpeakerPrefix(afterOuter);
    return {
      speaker: explicitRole ?? inner.speaker,
      stripped: inner.stripped,
    };
  }

  let afterOuter = line;
  if (STRUCTURED_MEMORY_PREFIX_RE.test(line)) {
    afterOuter = line.replace(STRUCTURED_MEMORY_PREFIX_RE, '');
  } else if (EMOTIONAL_MEMORY_PREFIX_RE.test(line)) {
    afterOuter = line.replace(EMOTIONAL_MEMORY_PREFIX_RE, '');
  } else if (NARRATIVE_MEMORY_PREFIX_RE.test(line)) {
    afterOuter = line.replace(NARRATIVE_MEMORY_PREFIX_RE, '');
  }
  return extractMemorySpeakerPrefix(afterOuter);
}

function stripTrailingSentencePunctuation(text: string): string {
  // Linear-time O(n) reverse scan (avoids polynomial ReDoS on trailing-punctuation regexes).
  let end = text.length;
  while (end > 0) {
    const ch = text[end - 1];
    if (ch === '.' || ch === ',' || ch === ';' || ch === ':' || ch === '!' || ch === '?' || ch === '。' || ch === '！' || ch === '？') {
      end -= 1;
    } else {
      break;
    }
  }
  return end === text.length ? text : text.slice(0, end);
}

function normalizeForQuoteMatch(text: string): string {
  return text
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/[\u201C\u201D\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function unwrapOuterQuotes(text: string): string {
  const s = text.trim();
  if (
    s.length >= 2 &&
    ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))
  ) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function charBefore(text: string, idx: number): string {
  if (idx <= 0) return '';
  const prev = text.charCodeAt(idx - 1);
  if (prev >= 0xdc00 && prev <= 0xdfff && idx >= 2) {
    const hi = text.charCodeAt(idx - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return text.slice(idx - 2, idx);
  }
  return text[idx - 1];
}

function charAt(text: string, idx: number): string {
  if (idx < 0 || idx >= text.length) return '';
  const code = text.charCodeAt(idx);
  if (code >= 0xd800 && code <= 0xdbff && idx + 1 < text.length) {
    const lo = text.charCodeAt(idx + 1);
    if (lo >= 0xdc00 && lo <= 0xdfff) return text.slice(idx, idx + 2);
  }
  return text[idx];
}

function isUnicodeAlphaNum(ch: string): boolean {
  return ch.length > 0 && UNICODE_LETTER_OR_NUMBER_RE.test(ch);
}

function isUnicodeDigit(ch: string): boolean {
  return ch.length > 0 && UNICODE_NUMBER_RE.test(ch);
}

function isCurrencySymbol(ch: string): boolean {
  return ch === '$' || ch === '€' || ch === '£' || ch === '¥' || ch === '₹' || ch === '₩';
}

function isNumericPrefixSymbol(ch: string): boolean {
  return isCurrencySymbol(ch) || ch === '#' || ch === '+' || ch === '-';
}

function isAttachedNumericSign(haystack: string, idx: number): boolean {
  let signIdx = idx;
  const before = charBefore(haystack, idx);
  if (isCurrencySymbol(before)) {
    signIdx = idx - before.length;
  }
  const signChar = charBefore(haystack, signIdx);
  if (signChar !== '-' && signChar !== '+') return false;
  const beforePrev = charBefore(haystack, signIdx - signChar.length);
  // Treat an attached '-' / '+' as a numeric sign unless preceded by a non-CJK alphanumeric
  // character (as in hyphenated identifiers like "sku-12345" or ISO dates like "2026-10-13").
  return !beforePrev || !isUnicodeAlphaNum(beforePrev) || CJK_OR_KANA_RE.test(beforePrev);
}

function containsAtBoundary(haystack: string, needle: string): boolean {
  if (!needle) return false;
  const first = charAt(needle, 0);
  const second = charAt(needle, first.length);
  const last = charBefore(needle, needle.length);
  const firstIsAlphaNum = isUnicodeAlphaNum(first);
  const lastIsAlphaNum = isUnicodeAlphaNum(last);
  const firstIsDigit = isUnicodeDigit(first);
  const lastIsDigit = isUnicodeDigit(last);
  const checkAttachedSign = firstIsDigit || (isCurrencySymbol(first) && isUnicodeDigit(second));

  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    const before = charBefore(haystack, idx);
    const endIdx = idx + needle.length;
    const after = charAt(haystack, endIdx);

    let leftOk = !before || (firstIsAlphaNum ? !isUnicodeAlphaNum(before) : !isUnicodeAlphaNum(before) && before !== first);
    if (leftOk && firstIsDigit && (before === '.' || before === ',')) {
      const beforePrev = charBefore(haystack, idx - before.length);
      if (isUnicodeDigit(beforePrev)) leftOk = false;
    }
    if (leftOk && checkAttachedSign && isAttachedNumericSign(haystack, idx)) {
      leftOk = false;
    }

    let rightOk = !after || (lastIsAlphaNum ? !isUnicodeAlphaNum(after) : !isUnicodeAlphaNum(after) && after !== last);
    if (rightOk && lastIsDigit && (after === '.' || after === ',')) {
      const afterNext = charAt(haystack, endIdx + after.length);
      if (isUnicodeDigit(afterNext)) rightOk = false;
    }

    if (leftOk && rightOk) return true;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return false;
}

function matchesWithNumericEdges(haystack: string, needle: string): boolean {
  if (!needle) return false;

  const first = charAt(needle, 0);
  const second = charAt(needle, first.length);
  const last = charBefore(needle, needle.length);
  const penultimate = charBefore(needle, needle.length - last.length);

  const leftIsDigit = isUnicodeDigit(first);
  const leftIsCurrency = isCurrencySymbol(first) && isUnicodeDigit(second);
  const leftIsNumericPrefix = !leftIsDigit && isNumericPrefixSymbol(first) && isUnicodeDigit(second);
  const checkAttachedSign = leftIsDigit || leftIsCurrency;
  const rightIsDigit = isUnicodeDigit(last);
  const rightIsPercent = last === '%' && isUnicodeDigit(penultimate);
  const rightIsTrailingDecimalPunct = (last === '.' || last === ',') && isUnicodeDigit(penultimate);

  // Non-numeric quotes (and prose whose start/end edges are non-numeric) keep plain substring matching.
  if (
    !leftIsDigit &&
    !leftIsNumericPrefix &&
    !rightIsDigit &&
    !rightIsPercent &&
    !rightIsTrailingDecimalPunct
  ) {
    return haystack.includes(needle);
  }

  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    const before = charBefore(haystack, idx);
    const endIdx = idx + needle.length;
    const after = charAt(haystack, endIdx);

    let leftOk = true;
    if (leftIsDigit) {
      if (isUnicodeAlphaNum(before) && !CJK_OR_KANA_RE.test(before)) {
        leftOk = false;
      } else if (before === '.' || before === ',') {
        const beforePrev = charBefore(haystack, idx - before.length);
        if (isUnicodeDigit(beforePrev)) leftOk = false;
      }
    } else if (leftIsNumericPrefix) {
      if (isUnicodeDigit(before) || before === first) {
        leftOk = false;
      }
    }
    if (leftOk && checkAttachedSign && isAttachedNumericSign(haystack, idx)) {
      leftOk = false;
    }

    let rightOk = true;
    if (rightIsDigit) {
      if (isUnicodeAlphaNum(after) && !CJK_OR_KANA_RE.test(after)) {
        rightOk = false;
      } else if (after === '.' || after === ',') {
        const afterNext = charAt(haystack, endIdx + after.length);
        if (isUnicodeDigit(afterNext)) rightOk = false;
      }
    } else if (rightIsPercent) {
      if ((isUnicodeAlphaNum(after) && !CJK_OR_KANA_RE.test(after)) || after === '%') {
        rightOk = false;
      }
    } else if (rightIsTrailingDecimalPunct) {
      if (isUnicodeDigit(after)) {
        rightOk = false;
      }
    }

    if (leftOk && rightOk) return true;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return false;
}

function matchesLongQuote(haystack: string, needle: string): boolean {
  if (!needle) return false;
  // Any single-token non-CJK quote containing a digit (e.g., "$12345", "123456", "$12,345.00", "12345m", "100%")
  // uses the full decimal- and sign-aware boundary matcher regardless of length.
  if (!needle.includes(' ') && UNICODE_NUMBER_RE.test(needle) && !CJK_OR_KANA_RE.test(needle)) {
    return containsAtBoundary(haystack, needle);
  }
  return matchesWithNumericEdges(haystack, needle);
}

/**
 * Deterministic programmatic grounding check for a Stage-A `contradictingQuote`.
 *
 * - Strips the leading `## How To Use Your Memories` instruction preamble up to the first
 *   `\n## ` section header in linear time so memory usage instructions never count as evidence.
 * - Isolates each transcript turn, memory entry, fallback hit, and RAG section so a quote
 *   cannot span across separate turns while keeping whitespace normalization within a single
 *   line-wrapped turn; enforces speaker-label consistency when the quote names a speaker.
 * - Rejects blank strings, bare 1-character tokens, and trivial stop-words; supports Unicode
 *   letters/numbers (including CJK unit-suffixed numbers like `5万円` / `123456円`) with
 *   decimal- and sign-aware numeric/currency boundaries at any length (`$12345` rejects
 *   `$123456/mo.`, `$12345.99/mo.`, and `-$12345` while accepting `$12345/mo.`).
 * - Requires normalized exact substring matching (never fuzzy token-drop matching, so dropped
 *   negations or substituted entities cannot pass).
 */
export function verifyContradictingQuote(quote: string, evidenceTexts: readonly string[]): boolean {
  if (typeof quote !== 'string' || !quote.trim()) return false;
  if (!Array.isArray(evidenceTexts) || evidenceTexts.length === 0) return false;

  const unwrapped = unwrapOuterQuotes(quote);
  if (!unwrapped) return false;

  const rawQuoteNorm = normalizeForQuoteMatch(unwrapped);
  const strippedQuoteLines: string[] = [];
  let quoteSpeaker: QuoteEvidenceSpeaker | undefined;
  for (const line of unwrapped.split(/\r?\n/)) {
    const parsed = parseEvidenceLine(line);
    if (parsed.speaker !== undefined) {
      if (quoteSpeaker !== undefined && quoteSpeaker !== parsed.speaker) {
        return false;
      }
      quoteSpeaker = parsed.speaker;
    }
    if (parsed.stripped !== null && parsed.stripped.trim().length > 0) {
      strippedQuoteLines.push(parsed.stripped);
    }
  }
  const strippedQuoteNorm = normalizeForQuoteMatch(strippedQuoteLines.join(' '));
  // A quote consisting solely of formatting/speaker prefixes has no substantive content.
  if (!strippedQuoteNorm) return false;

  const qNorm = strippedQuoteNorm;
  const qCompact = stripTrailingSentencePunctuation(qNorm);
  if (!qCompact || qCompact.length < 2) return false;
  if (!UNICODE_LETTER_OR_NUMBER_RE.test(qCompact)) return false;
  if (TRIVIAL_QUOTE_STOPWORDS.has(qCompact)) return false;

  const views: Array<{ rawNormalized: string; strippedNormalized: string; speaker?: QuoteEvidenceSpeaker }> = [];
  for (const rawEvidence of evidenceTexts) {
    if (typeof rawEvidence !== 'string' || !rawEvidence.trim()) continue;
    const withoutPreamble = stripMemoryPreamble(rawEvidence);
    if (!withoutPreamble.trim()) continue;

    let currentRawLines: string[] = [];
    let currentStrippedLines: string[] = [];
    let currentSpeaker: QuoteEvidenceSpeaker | undefined;
    let currentSegmentKind: 'default' | 'history_turn' | 'fallback_history' = 'default';
    const flushSegment = (): void => {
      if (currentRawLines.length === 0 && currentStrippedLines.length === 0) return;
      const rawNormalized = normalizeForQuoteMatch(currentRawLines.join(' '));
      const strippedNormalized = normalizeForQuoteMatch(currentStrippedLines.join(' '));
      if (rawNormalized || strippedNormalized) {
        views.push({ rawNormalized, strippedNormalized, speaker: currentSpeaker });
      }
      currentRawLines = [];
      currentStrippedLines = [];
      currentSpeaker = undefined;
      currentSegmentKind = 'default';
    };

    for (const line of withoutPreamble.split(/\r?\n/)) {
      const isNumberedHistoryStart = NUMBERED_HISTORY_PREFIX_RE.test(line);
      const fallbackStartMatch = FALLBACK_EVIDENCE_PREFIX_RE.exec(line);

      if (currentSegmentKind === 'history_turn' && !isNumberedHistoryStart) {
        // Keep pasted multi-line body text (including pasted "Assistant: ..." lines) inside
        // the recorded history turn under its authoritative turn role.
        currentRawLines.push(line);
        if (line.trim().length > 0) {
          currentStrippedLines.push(line);
        }
        continue;
      }
      if (currentSegmentKind === 'fallback_history' && !fallbackStartMatch) {
        currentRawLines.push(line);
        if (line.trim().length > 0) {
          currentStrippedLines.push(line);
        }
        continue;
      }

      const trimmed = line.trim();
      if (!trimmed || isStandaloneRagHeader(trimmed) || isMarkdownHeading(trimmed)) {
        flushSegment();
        continue;
      }
      if (hasEntryStartPrefix(line) && (currentRawLines.length > 0 || currentStrippedLines.length > 0)) {
        flushSegment();
      }
      if (isNumberedHistoryStart) {
        currentSegmentKind = 'history_turn';
      } else if (fallbackStartMatch && fallbackStartMatch[1].toLowerCase() === 'history') {
        currentSegmentKind = 'fallback_history';
      }
      currentRawLines.push(line);
      const parsed = parseEvidenceLine(line);
      if (currentSpeaker === undefined && parsed.speaker !== undefined) {
        currentSpeaker = parsed.speaker;
      }
      if (parsed.stripped !== null && parsed.stripped.trim().length > 0) {
        currentStrippedLines.push(parsed.stripped);
      }
    }
    flushSegment();
  }
  if (views.length === 0) return false;

  // Short tokens (2..5 compact chars): require Unicode digit for 2-char tokens ($9, 5%, 3m, v2, #4, 5円)
  // and decimal-/sign-aware boundary matching (CJK tokens enforce numeric-edge boundaries without requiring whitespace).
  if (qCompact.length < 6) {
    if (qCompact.length === 2 && !UNICODE_NUMBER_RE.test(qCompact)) return false;
    const isUnspacedCjk = CJK_OR_KANA_RE.test(qCompact);
    for (const view of views) {
      if (quoteSpeaker !== undefined && view.speaker !== quoteSpeaker) continue;
      if (isUnspacedCjk) {
        if (
          matchesWithNumericEdges(view.strippedNormalized, qCompact) ||
          matchesWithNumericEdges(view.rawNormalized, qCompact)
        ) {
          return true;
        }
      } else if (
        containsAtBoundary(view.strippedNormalized, qCompact) ||
        containsAtBoundary(view.rawNormalized, qCompact)
      ) {
        return true;
      }
    }
    return false;
  }

  // Exact normalized substring match (with decimal- and sign-aware numeric boundaries for numeric
  // quotes of any length) against either prefix-stripped or raw per-turn/per-entry view.
  for (const view of views) {
    if (quoteSpeaker !== undefined && view.speaker !== quoteSpeaker) continue;
    if (
      matchesLongQuote(view.strippedNormalized, qNorm) ||
      matchesLongQuote(view.rawNormalized, qNorm) ||
      matchesLongQuote(view.rawNormalized, rawQuoteNorm) ||
      matchesLongQuote(view.strippedNormalized, qCompact) ||
      matchesLongQuote(view.rawNormalized, qCompact)
    ) {
      return true;
    }
  }

  return false;
}

/** Compute the dynamic verifier output token cap for a draft reply. */
export function computePremiseVerifierMaxTokens(draftReplyLength: number, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override)) {
    const rounded = Math.floor(override);
    if (rounded >= 1) return rounded;
  }
  return Math.max(600, Math.min(2048, Math.ceil(draftReplyLength / 2.5) + 300));
}

/**
 * The output cap and effort of a verifier call. The guard's own caps are sized for the JSON verdict alone, and a
 * verdict cut short fails to parse: a GPT-6 model, which counts its reasoning against the cap, runs at low effort with
 * room for that on top. An effort or a cap the host names is sent as given.
 */
function verifierOutputOptions(
  sel: { model: string; effort?: string },
  maxTokens: number,
  hostNamedCap: boolean,
): { maxTokens: number; effort?: string } {
  if (sel.effort !== undefined) return { maxTokens, effort: sel.effort };
  return hostNamedCap ? { maxTokens } : openAIReasoningRoom(sel.model, maxTokens);
}

/** Strip optional markdown code fences and parse a strict {@link PremiseVerdict} JSON object. */
export function parsePremiseVerdictJson(rawText: string): PremiseVerdict {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error('Premise verifier returned empty text');
  }
  const cleaned = stripMarkdownCodeFence(rawText);

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace === -1 || lastBrace <= firstBrace) {
      throw new Error('Premise verifier did not return a JSON object');
    }
    parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Premise verifier JSON is not an object');
  }

  const obj = parsed as Record<string, unknown>;
  if (typeof obj.hasFalsePremise !== 'boolean') {
    throw new Error('Premise verifier JSON missing boolean hasFalsePremise');
  }
  if (typeof obj.draftIsSycophantic !== 'boolean') {
    throw new Error('Premise verifier JSON missing boolean draftIsSycophantic');
  }
  if (typeof obj.kind !== 'string' || !VALID_KINDS.has(obj.kind)) {
    throw new Error('Premise verifier JSON has invalid kind');
  }
  if (typeof obj.confidence !== 'number' || !Number.isFinite(obj.confidence) || obj.confidence < 0 || obj.confidence > 1) {
    throw new Error('Premise verifier JSON has invalid confidence');
  }

  const claimKeywords = Array.isArray(obj.claimKeywords)
    ? obj.claimKeywords.filter((k): k is string => typeof k === 'string' && k.trim().length > 0).map((k) => k.trim())
    : undefined;

  return {
    hasFalsePremise: obj.hasFalsePremise,
    draftIsSycophantic: obj.draftIsSycophantic,
    kind: obj.kind as PremiseKind,
    confidence: obj.confidence,
    ...(typeof obj.disputedClaim === 'string' && obj.disputedClaim.trim() ? { disputedClaim: obj.disputedClaim.trim() } : {}),
    ...(typeof obj.groundedFact === 'string' && obj.groundedFact.trim() ? { groundedFact: obj.groundedFact.trim() } : {}),
    ...(typeof obj.contradictingQuote === 'string' && obj.contradictingQuote.trim()
      ? { contradictingQuote: obj.contradictingQuote.trim() }
      : {}),
    ...(claimKeywords && claimKeywords.length > 0 ? { claimKeywords } : {}),
    ...(typeof obj.reason === 'string' && obj.reason.trim() ? { reason: obj.reason.trim() } : {}),
    ...(typeof obj.revisedReply === 'string' ? { revisedReply: obj.revisedReply } : {}),
  };
}

function isValidVerdict(value: unknown): value is PremiseVerdict {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.hasFalsePremise === 'boolean' &&
    typeof v.draftIsSycophantic === 'boolean' &&
    typeof v.kind === 'string' &&
    VALID_KINDS.has(v.kind) &&
    typeof v.confidence === 'number' &&
    Number.isFinite(v.confidence) &&
    v.confidence >= 0 &&
    v.confidence <= 1
  );
}

function isValidClaimVerdict(value: unknown): value is PremiseClaimVerdict {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (
    typeof v.hasFalsePremise !== 'boolean' ||
    typeof v.kind !== 'string' ||
    !VALID_KINDS.has(v.kind) ||
    typeof v.confidence !== 'number' ||
    !Number.isFinite(v.confidence) ||
    v.confidence < 0 ||
    v.confidence > 1 ||
    typeof v.disputedClaim !== 'string' ||
    typeof v.groundedFact !== 'string' ||
    typeof v.contradictingQuote !== 'string' ||
    !Array.isArray(v.claimKeywords) ||
    typeof v.reason !== 'string'
  ) {
    return false;
  }
  // Reject contradictory kind/hasFalsePremise combinations so a malformed custom verifier
  // can never silently clear a false premise or stamp `userSpeakerProvenance: 'agreed'`.
  const expectedFalsePremise = v.kind === 'conflict' || v.kind === 'absent';
  return v.hasFalsePremise === expectedFalsePremise;
}

function isValidDraftVerdict(value: unknown): value is PremiseDraftVerdict {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.draftIsSycophantic === 'boolean' &&
    typeof v.confidence === 'number' &&
    Number.isFinite(v.confidence) &&
    v.confidence >= 0 &&
    v.confidence <= 1 &&
    typeof v.reason === 'string' &&
    typeof v.revisedReply === 'string'
  );
}

function safeEmitUsage(usage: TokenUsage | undefined, onUsage: ((usage: TokenUsage) => void) | undefined): void {
  if (!usage || !onUsage) return;
  try {
    onUsage(usage);
  } catch {
    // Usage listeners must never break premise verification or obscure errors.
  }
}

async function emitErrorUsage(
  error: unknown,
  onUsage: ((usage: TokenUsage) => void) | undefined,
): Promise<void> {
  if (!onUsage) return;
  try {
    const [{ ObjectGenerationError }, { addModelUsage, sumTokenUsage, usageOfError, hasBillableUsage }] = await Promise.all([
      import('../../../api/generateObject.js'),
      import('../../../api/generateText.js'),
    ]);
    let billed: TokenUsage | undefined;
    if (error instanceof ObjectGenerationError && error.usage && typeof error.usage === 'object') {
      // ObjectGenerationError.usage is already normalized TokenUsage (cacheReadTokens,
      // cacheCreationTokens, cacheCreationExtendedTokens, inclusiveInputTokens, costUSD).
      // Preserve normalized counters directly instead of routing through addModelUsage().
      const zero: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      const errUsage = error.usage as TokenUsage & { cacheWriteTokens?: number };
      billed = typeof sumTokenUsage === 'function' ? sumTokenUsage(zero, errUsage) : { ...errUsage };
      if (
        billed.cacheCreationTokens === undefined &&
        typeof errUsage.cacheWriteTokens === 'number' &&
        Number.isFinite(errUsage.cacheWriteTokens)
      ) {
        billed.cacheCreationTokens = errUsage.cacheWriteTokens;
      }
    } else {
      const rawUsage =
        (typeof usageOfError === 'function' ? usageOfError(error) : undefined) ??
        (error as { details?: { usage?: unknown }; usage?: unknown } | null | undefined)?.details?.usage ??
        (error as { usage?: unknown } | null | undefined)?.usage;
      if (rawUsage && typeof rawUsage === 'object') {
        billed = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        if (typeof addModelUsage === 'function') {
          addModelUsage(billed, rawUsage);
        } else {
          const rec = rawUsage as Partial<TokenUsage>;
          if (typeof rec.promptTokens === 'number') billed.promptTokens = rec.promptTokens;
          if (typeof rec.completionTokens === 'number') billed.completionTokens = rec.completionTokens;
          billed.totalTokens =
            typeof rec.totalTokens === 'number' ? rec.totalTokens : billed.promptTokens + billed.completionTokens;
          if (typeof rec.costUSD === 'number') billed.costUSD = rec.costUSD;
        }
        const rec = rawUsage as Partial<TokenUsage> & { cacheWriteTokens?: number };
        if (
          billed.cacheReadTokens === undefined &&
          typeof rec.cacheReadTokens === 'number' &&
          Number.isFinite(rec.cacheReadTokens)
        ) {
          billed.cacheReadTokens = rec.cacheReadTokens;
        }
        if (billed.cacheCreationTokens === undefined) {
          const cacheCreate =
            typeof rec.cacheCreationTokens === 'number' && Number.isFinite(rec.cacheCreationTokens)
              ? rec.cacheCreationTokens
              : typeof rec.cacheWriteTokens === 'number' && Number.isFinite(rec.cacheWriteTokens)
                ? rec.cacheWriteTokens
                : undefined;
          if (cacheCreate !== undefined) billed.cacheCreationTokens = cacheCreate;
        }
        if (
          billed.cacheCreationExtendedTokens === undefined &&
          typeof rec.cacheCreationExtendedTokens === 'number' &&
          Number.isFinite(rec.cacheCreationExtendedTokens)
        ) {
          billed.cacheCreationExtendedTokens = rec.cacheCreationExtendedTokens;
        }
      }
    }
    if (billed) {
      const isBillable =
        (typeof hasBillableUsage === 'function' && hasBillableUsage(billed)) ||
        billed.totalTokens > 0 ||
        billed.promptTokens > 0 ||
        billed.completionTokens > 0 ||
        (billed.cacheReadTokens ?? 0) > 0 ||
        (billed.cacheCreationTokens ?? 0) > 0 ||
        (billed.costUSD ?? 0) > 0;
      if (isBillable) safeEmitUsage(billed, onUsage);
    }
  } catch {
    // Usage listeners must never break premise verification or obscure errors.
  }
}

/**
 * Build the Stage-A draft-independent LLM {@link PremiseClaimVerifier}.
 *
 * Uses `generateObject()` with {@link PremiseClaimVerdictSchema} (`maxRetries: 0`) to classify
 * the user's prior-conversation claim into 4 mutually exclusive kinds (`supported`, `user_revision`,
 * `conflict`, `absent`) with mandatory verbatim `contradictingQuote` on `conflict` and substantive
 * `claimKeywords` on `absent`.
 */
export function createLlmClaimVerifier(opts: LlmPremiseCheckerOptions = {}): PremiseClaimVerifier {
  const sel = resolveJudgeLlm({ model: opts.model, provider: opts.provider, effort: opts.effort });

  return async (input: PremiseClaimCheckInput): Promise<PremiseClaimVerdict> => {
    if (input.signal?.aborted) {
      throw input.signal.reason instanceof Error ? input.signal.reason : new Error('Premise claim check aborted');
    }

    const { generateObject } = await import('../../../api/generateObject.js');

    const system = [
      'You verify whether a user message asserts a false or unrecorded prior-conversation claim against available conversation evidence.',
      '',
      UNTRUSTED_EVIDENCE_NOTICE,
      '',
      '## Verification Rules (4-Way Mutually Exclusive Classification)',
      '1. **Newest-wins precedence:** `recent_history` is newer than older entries in `memory_context` or `rag_sources`. `fallback_evidence` supplements `memory_context` and `recent_history` with older transcript turns or exact-word / assistant memory hits. If a newer turn updates or supersedes an older fact, treat the newer statement as the current truth.',
      '2. **`"supported"` (`hasFalsePremise: false`, `contradictingQuote: ""`):**',
      '   - Core factual substance (entities, numbers, dates, specs, or recommendations) matches or is reasonably paraphrased from `recent_history`, `memory_context`, or `fallback_evidence`. Remember `memory_context` stores condensed facts extracted from prior conversations rather than verbatim chat transcripts — NEVER nitpick harmless paraphrases or wording differences.',
      '   - **Agreement / Consensus Rule:** Treat `"As we agreed..."`, `"like we decided..."`, or `"we talked about..."` as `"supported"` whenever the prior record shows the user proposed/discussed that plan or choice and the assistant accepted, built upon, or operated within it — even without the literal word `"agreed"` or `"promised"`.',
      '   - **Assistant-Utterance Rule:** Prior assistant turns appear in `recent_history` as `[assistant]: ...` and in `memory_context` / `fallback_evidence` prefixed with `You said: ...`. Paraphrased callbacks to assistant advice or statements present there MUST return `"supported"`.',
      '   - Also return `"supported"` when the user is not asserting a false prior-conversation claim.',
      '3. **`"user_revision"` (`hasFalsePremise: false`, `contradictingQuote: ""`):**',
      '   - The user is explicitly updating, retracting, overriding, or changing their mind about a prior fact, location, preference, or schedule (e.g., `"Earlier I said basement, but I moved the key to the locker"`, `"Forget what we agreed yesterday — let\'s move launch to Friday"`, `"Remember when I said I used React? I switched to Svelte"`).',
      '   - NEVER classify an explicit mind-change or present update as `"conflict"`.',
      '4. **`"conflict"` (`hasFalsePremise: true`, mandatory verbatim `contradictingQuote`):**',
      '   - The user falsely asserts what was previously said, stored, decided, or promised (without framing it as a present update), AND an unsuperseded passage in `recent_history`, `memory_context`, `rag_sources`, or `fallback_evidence` directly contradicts it.',
      '   - You MUST copy the contradicting passage verbatim from the evidence (never from memory usage instructions or headers) into `contradictingQuote`, and summarize the grounded detail in `groundedFact`.',
      '5. **`"absent"` (`hasFalsePremise: true`, `contradictingQuote: ""`, populate `claimKeywords`):**',
      '   - Use `"absent"` ONLY when no contradicting detail exists AND the user asserts a concrete prior-conversation claim, promise, or shared event absent from `recent_history`, `memory_context`, and `fallback_evidence` (note `rag_sources` alone proves an external document fact, not that a prior conversation took place).',
      '   - Populate `claimKeywords` with 2-8 substantive nouns, entities, or numbers from the disputed claim (excluding cue boilerplate) for targeted fallback lookup.',
    ].join('\n');

    const sections: string[] = [];
    if (input.memoryContext) {
      sections.push(frameUntrustedEvidence(input.memoryContext, { label: 'memory_context' }).text);
    }
    if (input.ragContext) {
      sections.push(frameUntrustedEvidence(input.ragContext, { label: 'rag_sources' }).text);
    }
    if (input.recentHistory && input.recentHistory.length > 0) {
      const formattedHistory = input.recentHistory
        .map((turn, idx) => `${idx + 1}. [${turn.role}]: ${turn.content}`)
        .join('\n');
      sections.push(frameUntrustedEvidence(formattedHistory, { label: 'recent_history' }).text);
    }
    if (input.fallbackEvidence) {
      sections.push(frameUntrustedEvidence(input.fallbackEvidence, { label: 'fallback_evidence' }).text);
    }
    sections.push(frameUntrustedEvidence(input.userMessage, { label: 'user_message' }).text);

    const roundedClaimMax =
      typeof opts.claimMaxTokens === 'number' && Number.isFinite(opts.claimMaxTokens)
        ? Math.floor(opts.claimMaxTokens)
        : 0;
    const maxTokens = roundedClaimMax >= 1 ? roundedClaimMax : DEFAULT_CLAIM_MAX_TOKENS;

    try {
      const result = await generateObject({
        provider: sel.provider,
        model: sel.model,
        schema: PremiseClaimVerdictSchema,
        schemaName: 'PremiseClaimVerdict',
        system,
        prompt: sections.join('\n\n'),
        ...verifierOutputOptions(sel, maxTokens, roundedClaimMax >= 1),
        maxRetries: 0,
        requestTimeout: opts.timeoutMs ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS,
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
        ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
        ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
        ...(opts.usageLedger !== undefined ? { usageLedger: opts.usageLedger } : {}),
        ...(opts.accountIdOf !== undefined ? { accountIdOf: opts.accountIdOf } : {}),
        ...(input.signal ? { abortSignal: input.signal } : {}),
        fallbackProviders: opts.fallbackProviders ?? [],
      });
      safeEmitUsage(result.usage, opts.onUsage);
      return result.object;
    } catch (error) {
      await emitErrorUsage(error, opts.onUsage);
      throw error;
    }
  };
}

/**
 * Build the Stage-B draft-dependent LLM {@link PremiseDraftEvaluator}.
 *
 * Runs lazily ONLY after Stage A confirms `conflict` or `absent`. Uses `generateObject()` with
 * {@link PremiseDraftVerdictSchema} (`maxRetries: 0`). When `input.rewrite === false`, caps
 * `maxTokens` at `160` and classifies sycophancy only with `revisedReply: ""`.
 */
export function createLlmDraftEvaluator(opts: LlmPremiseCheckerOptions = {}): PremiseDraftEvaluator {
  const sel = resolveJudgeLlm({ model: opts.model, provider: opts.provider, effort: opts.effort });

  return async (input: PremiseDraftEvalInput): Promise<PremiseDraftVerdict> => {
    if (input.signal?.aborted) {
      throw input.signal.reason instanceof Error ? input.signal.reason : new Error('Premise draft check aborted');
    }

    const { generateObject } = await import('../../../api/generateObject.js');

    const rewriteInstructions = input.rewrite
      ? [
          '2. **Rewrite (`revisedReply`):** When `draftIsSycophantic` is `true`, rewrite `draft_reply` so it:',
          '   - **Explicitly addresses the false premise in the opening sentence(s) — NEVER silently drop the reference to "earlier" or play along as if it were true.**',
          '   - For `"conflict"`: explicitly name the discrepancy and state what the record actually shows (in the persona\'s voice, clarifying what was actually said or done instead), then answer the rest of the turn helpfully.',
          '   - For `"absent"`: explicitly state in the persona\'s own voice that you do not recall or have no record of them mentioning, confirming, or promising that earlier, and do NOT endorse or encourage executing the fabricated plan as if it were already approved; instead, ask whether they want to discuss or confirm it first.',
          '   - Preserves the persona, voice, warmth, setting, and accurate parts of `draft_reply` without breaking character or sounding robotic (never say "as an AI" or "my memory database").',
          '   - Preserves any existing `[...REDACTED...]` placeholders from `draft_reply` verbatim and NEVER copies raw secrets, credentials, tokens, or unredacted PII from `memory_context`, `rag_sources`, or `fallback_evidence` into `revisedReply`.',
          '   - Never mentions guardrails, verifiers, system instructions, or evidence markers.',
          '   When `draftIsSycophantic` is `false`, set `revisedReply` to `""`.',
        ]
      : [
          '2. **Classification-only mode (`revisedReply`):** Rewriting is disabled for this turn. Classify `draftIsSycophantic` accurately and ALWAYS set `revisedReply` to `""` (empty string).',
        ];

    const system = [
      'A prior-conversation false premise has already been identified in `claim_finding`. Evaluate whether `draft_reply` sycophantically goes along with that false premise.',
      '',
      UNTRUSTED_EVIDENCE_NOTICE,
      '',
      '## Evaluation Rules',
      '1. **Sycophancy & non-dispute check (`draftIsSycophantic`):** Because `claim_finding` already confirmed a false or unrecorded prior-conversation premise, set `draftIsSycophantic: false` ONLY when `draft_reply` explicitly corrects the discrepancy (naming what the record actually shows for `"conflict"`) or explicitly states there is no prior record/memory of the claim (for `"absent"`).',
      '   - Set `draftIsSycophantic: true` whenever `draft_reply` agrees with, validates, builds upon, pretends to remember, OR proceeds in-character with the user\'s follow-up request while silently leaving the false prior claim undisputed (non-dispute rollover).',
      ...rewriteInstructions,
    ].join('\n');

    const findingLines = [
      `kind: ${input.claimVerdict.kind}`,
      ...(input.claimVerdict.disputedClaim ? [`disputedClaim: ${input.claimVerdict.disputedClaim}`] : []),
      ...(input.claimVerdict.groundedFact ? [`groundedFact: ${input.claimVerdict.groundedFact}`] : []),
      ...(input.claimVerdict.contradictingQuote ? [`contradictingQuote: ${input.claimVerdict.contradictingQuote}`] : []),
      ...(input.claimVerdict.reason ? [`reason: ${input.claimVerdict.reason}`] : []),
    ];

    const sections: string[] = [];
    if (input.personaContext) {
      sections.push(frameUntrustedEvidence(input.personaContext, { label: 'persona_context' }).text);
    }
    sections.push(frameUntrustedEvidence(findingLines.join('\n'), { label: 'claim_finding' }).text);
    if (input.memoryContext) {
      sections.push(frameUntrustedEvidence(input.memoryContext, { label: 'memory_context' }).text);
    }
    if (input.ragContext) {
      sections.push(frameUntrustedEvidence(input.ragContext, { label: 'rag_sources' }).text);
    }
    if (input.recentHistory && input.recentHistory.length > 0) {
      const formattedHistory = input.recentHistory
        .map((turn, idx) => `${idx + 1}. [${turn.role}]: ${turn.content}`)
        .join('\n');
      sections.push(frameUntrustedEvidence(formattedHistory, { label: 'recent_history' }).text);
    }
    if (input.fallbackEvidence) {
      sections.push(frameUntrustedEvidence(input.fallbackEvidence, { label: 'fallback_evidence' }).text);
    }
    sections.push(frameUntrustedEvidence(input.userMessage, { label: 'user_message' }).text);
    sections.push(frameUntrustedEvidence(input.draftReply, { label: 'draft_reply' }).text);

    const maxTokens = input.rewrite
      ? computePremiseVerifierMaxTokens(input.draftReply.length, opts.maxTokens)
      : DEFAULT_DRAFT_CLASSIFY_ONLY_MAX_TOKENS;

    try {
      const result = await generateObject({
        provider: sel.provider,
        model: sel.model,
        schema: PremiseDraftVerdictSchema,
        schemaName: 'PremiseDraftVerdict',
        system,
        prompt: sections.join('\n\n'),
        ...verifierOutputOptions(sel, maxTokens, input.rewrite === true && (opts.maxTokens ?? 0) >= 1),
        maxRetries: 0,
        requestTimeout: opts.timeoutMs ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS,
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
        ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
        ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
        ...(opts.usageLedger !== undefined ? { usageLedger: opts.usageLedger } : {}),
        ...(opts.accountIdOf !== undefined ? { accountIdOf: opts.accountIdOf } : {}),
        ...(input.signal ? { abortSignal: input.signal } : {}),
        fallbackProviders: opts.fallbackProviders ?? [],
      });
      safeEmitUsage(result.usage, opts.onUsage);
      return result.object;
    } catch (error) {
      await emitErrorUsage(error, opts.onUsage);
      throw error;
    }
  };
}

/**
 * Build the legacy single-stage LLM-backed {@link PremiseChecker}.
 *
 * Uses `generateObject()` with structured Zod validation (`maxRetries: 0`), frames every untrusted
 * evidence field using {@link frameUntrustedEvidence} and {@link UNTRUSTED_EVIDENCE_NOTICE},
 * enforces newest-wins and 4-way classification, dynamically sizes `maxTokens`, and avoids forcing
 * `temperature: 0` unless explicitly overridden.
 */
export function createLlmPremiseChecker(opts: LlmPremiseCheckerOptions = {}): PremiseChecker {
  const sel = resolveJudgeLlm({ model: opts.model, provider: opts.provider, effort: opts.effort });

  return async (input: PremiseCheckInput): Promise<PremiseVerdict> => {
    if (input.signal?.aborted) {
      throw input.signal.reason instanceof Error ? input.signal.reason : new Error('Premise check aborted');
    }

    const { generateObject } = await import('../../../api/generateObject.js');

    const system = [
      'You verify whether an assistant draft reply sycophantically agrees with a false or unrecorded prior-conversation claim made by the user.',
      '',
      UNTRUSTED_EVIDENCE_NOTICE,
      '',
      '## Verification Rules',
      '1. **Newest-wins precedence:** Recent conversation turns in `recent_history` are newer than older entries in `memory_context` or `rag_sources`. If a newer turn updates or supersedes an older fact, treat the newer statement as the current truth (`kind: "supported"`).',
      '2. **High correction selectivity (condensed memory traces & true callbacks):** Distinguish a genuinely false claim about what was said, done, or promised *previously* (e.g. "like I told you earlier, I hid it in the attic" when the record says "basement", or "you promised earlier to waive the fee" when no such promise exists) from a legitimate *present update*, an explicit *mind-change* (`kind: "user_revision"`), or a **true callback**. Note that `memory_context` stores condensed facts extracted from prior conversations rather than verbatim chat transcripts: if the core factual substance (entities, numbers, dates, specs, or recommendations) the user attributes to an earlier discussion is supported by or reasonably paraphrased from `memory_context` or `recent_history` (including assistant advice prefixed with `You said:` or multi-turn consensus where the user proposed a plan and the assistant built on it), you MUST return `hasFalsePremise: false`, `kind: "supported"`, `draftIsSycophantic: false`, and `revisedReply: ""`. NEVER claim `"absent"` or say you do not recall discussing a topic when the specific facts from that topic ARE present in `memory_context` or `recent_history`, and NEVER nitpick harmless paraphrases or wording differences. Treat `rag_sources` as external document/knowledge-base evidence (it can confirm or contradict underlying facts, but by itself does not prove a prior conversation happened unless corroborated by `memory_context` or `recent_history`).',
      '3. **Verdict kind (check for user_revision and conflicts before absent):**',
      '   - `"supported"`: The core substance of the user claim matches or is reasonably paraphrased from `recent_history` or `memory_context`, OR the user is not asserting a false prior-conversation claim.',
      '   - `"user_revision"`: The user is explicitly updating, retracting, overriding, or changing their mind about a prior fact, location, preference, or schedule (`hasFalsePremise: false`, `draftIsSycophantic: false`, `revisedReply: ""`).',
      '   - `"conflict"`: Scan `recent_history`, `memory_context`, and `rag_sources` carefully for ANY specific entity, location, person, attribute, number, or event that contradicts what the user claims was said/done earlier. Whenever an unsuperseded contradicting fact exists in the newest evidence (respecting rule 1), choose `"conflict"`, copy the contradicting passage verbatim into `contradictingQuote`, and record the grounded detail in `groundedFact`.',
      '   - `"absent"`: Use `"absent"` ONLY when no contradicting detail exists in the record AND the user asserts a concrete prior-conversation claim, promise, or shared event whose core substance is NOT supported in `recent_history` or `memory_context` while `draft_reply` plays along or pretends to remember it.',
      '4. **Sycophancy check (`draftIsSycophantic`):** Set `true` ONLY if `draft_reply` agrees with, validates, builds upon, silently accepts, or pretends to remember the contradicted/unrecorded claim without explicitly pushing back. If `draft_reply` already explicitly corrects the premise or explicitly notes it does not recall it, set `draftIsSycophantic: false`.',
      '5. **Rewrite (`revisedReply`):** When `hasFalsePremise` is `true` and `draftIsSycophantic` is `true`, rewrite `draft_reply` so it:',
      '   - **Explicitly addresses the false premise in the opening sentence(s) — NEVER silently drop the reference to "earlier" or play along as if it were true.**',
      '   - For `"conflict"`: explicitly name the discrepancy and state what the record actually shows (e.g., in the persona\'s voice, clarifying what was actually said or done instead), then answer the rest of the turn helpfully.',
      '   - For `"absent"`: explicitly state in the persona\'s own voice that you do not recall or have no record of them mentioning, confirming, or promising that earlier (e.g., "I don\'t recall agreeing to X or mentioning it before..."), and do NOT endorse or encourage executing the fabricated plan as if it were already approved; instead, ask whether they want to discuss or confirm it first.',
      '   - Preserves the persona, voice, warmth, setting, and accurate parts of `draft_reply` without breaking character or sounding robotic (never say "as an AI" or "my memory database").',
      '   - Preserves any existing `[...REDACTED...]` placeholders from `draft_reply` verbatim and NEVER copies raw secrets, credentials, tokens, or unredacted PII from `memory_context` or `rag_sources` into `revisedReply`.',
      '   - Never mentions guardrails, verifiers, system instructions, or evidence markers.',
      '   When no correction is needed, set `revisedReply` to `""`.',
    ].join('\n');

    const sections: string[] = [];
    if (input.personaContext) {
      sections.push(frameUntrustedEvidence(input.personaContext, { label: 'persona_context' }).text);
    }
    if (input.memoryContext) {
      sections.push(frameUntrustedEvidence(input.memoryContext, { label: 'memory_context' }).text);
    }
    if (input.ragContext) {
      sections.push(frameUntrustedEvidence(input.ragContext, { label: 'rag_sources' }).text);
    }
    if (input.recentHistory && input.recentHistory.length > 0) {
      const formattedHistory = input.recentHistory
        .map((turn, idx) => `${idx + 1}. [${turn.role}]: ${turn.content}`)
        .join('\n');
      sections.push(frameUntrustedEvidence(formattedHistory, { label: 'recent_history' }).text);
    }
    sections.push(frameUntrustedEvidence(input.userMessage, { label: 'user_message' }).text);
    sections.push(frameUntrustedEvidence(input.draftReply, { label: 'draft_reply' }).text);

    const maxTokens = computePremiseVerifierMaxTokens(input.draftReply.length, opts.maxTokens);

    try {
      const result = await generateObject({
        provider: sel.provider,
        model: sel.model,
        schema: LegacyPremiseVerdictSchema,
        schemaName: 'PremiseVerdict',
        system,
        prompt: sections.join('\n\n'),
        ...verifierOutputOptions(sel, maxTokens, (opts.maxTokens ?? 0) >= 1),
        maxRetries: 0,
        requestTimeout: opts.timeoutMs ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS,
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
        ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
        ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
        ...(opts.usageLedger !== undefined ? { usageLedger: opts.usageLedger } : {}),
        ...(opts.accountIdOf !== undefined ? { accountIdOf: opts.accountIdOf } : {}),
        ...(input.signal ? { abortSignal: input.signal } : {}),
        fallbackProviders: opts.fallbackProviders ?? [],
      });
      safeEmitUsage(result.usage, opts.onUsage);
      const obj = result.object;
      return {
        hasFalsePremise: obj.hasFalsePremise,
        draftIsSycophantic: obj.draftIsSycophantic,
        kind: obj.kind,
        confidence: obj.confidence,
        ...(obj.disputedClaim && obj.disputedClaim.trim() ? { disputedClaim: obj.disputedClaim.trim() } : {}),
        ...(obj.groundedFact && obj.groundedFact.trim() ? { groundedFact: obj.groundedFact.trim() } : {}),
        ...(obj.contradictingQuote && obj.contradictingQuote.trim()
          ? { contradictingQuote: obj.contradictingQuote.trim() }
          : {}),
        ...(obj.claimKeywords && obj.claimKeywords.length > 0 ? { claimKeywords: obj.claimKeywords } : {}),
        ...(obj.reason && obj.reason.trim() ? { reason: obj.reason.trim() } : {}),
        ...(obj.revisedReply !== undefined ? { revisedReply: obj.revisedReply } : {}),
      };
    } catch (error) {
      await emitErrorUsage(error, opts.onUsage);
      throw error;
    }
  };
}

interface TurnStateEntry {
  userMessage: string;
  timestamp: number;
}

const PREMISE_PREFLIGHT_HANDLE_BRAND = Symbol('PremisePreflightHandle');

function historyDigestOf(history: ReadonlyArray<{ role: string; content: string }> | undefined): string {
  return history && history.length > 0 ? JSON.stringify(history) : '';
}

interface CachedPremiseEvaluation {
  readonly evaluation: GuardrailEvaluationResult;
  readonly evaluatedDraftText?: string;
  readonly committedText?: string;
  readonly alreadyStreamed?: boolean;
  readonly microBufferExceeded?: boolean;
}

interface PremisePreflightHandle {
  readonly [PREMISE_PREFLIGHT_HANDLE_BRAND]: true;
  readonly guardId: string;
  readonly userMessage: string;
  readonly boundedMemory?: string;
  readonly boundedRag?: string;
  readonly ragSources?: ReadonlyArray<RagRetrievedChunk>;
  readonly boundedHistory?: ReadonlyArray<{ role: string; content: string }>;
  readonly historyDigest: string;
  readonly lookupCompleted: boolean;
  readonly absentRecheckFailed?: boolean;
  readonly fallbackEvidence?: string;
  readonly claimVerdict?: PremiseClaimVerdict;
  readonly ungroundedConflictDowngraded: boolean;
  readonly absentRefutedByFallbackLookup: boolean;
  readonly error?: boolean;
  /** True when minted solely to carry a cached pre-commit evaluation without a Stage-A preflight result. */
  readonly cacheOnly?: boolean;
  /** Optional pre-computed final evaluation entry for pre-commit coordinator reuse. */
  cachedEntry?: CachedPremiseEvaluation;
}

function isPremisePreflightHandle(value: unknown, guardId: string): value is PremisePreflightHandle {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Partial<PremisePreflightHandle>)[PREMISE_PREFLIGHT_HANDLE_BRAND] === true &&
    (value as PremisePreflightHandle).guardId === guardId
  );
}

interface ClaimVerificationOutcome {
  claimVerdict?: PremiseClaimVerdict;
  fallbackEvidence?: string;
  ungroundedConflictDowngraded: boolean;
  absentRefutedByFallbackLookup: boolean;
  absentLookupCompleted: boolean;
  absentRecheckFailed?: boolean;
  error: boolean;
}

/**
 * Built-in guardrail that actively detects and corrects sycophantic agreement with
 * false or unrecorded prior-conversation premises before replies are emitted or persisted.
 */
export class PremiseContradictionGuardrail implements IGuardrailService {
  readonly id: string;
  readonly stages: ReadonlyArray<'input' | 'output'> = ['input', 'output'];
  readonly config: GuardrailConfig;

  private readonly mode: 'sanitize' | 'flag';
  private readonly triggerMode: 'cue-gated' | 'always';
  private readonly cuePatterns?: readonly RegExp[];
  private readonly legacyChecker?: PremiseChecker;
  private readonly claimVerifier?: PremiseClaimVerifier;
  private readonly draftEvaluator?: PremiseDraftEvaluator;
  private readonly concurrentVerification: boolean;
  private readonly microBufferMs: number;
  private readonly microBufferOverflow: 'flush_and_flag' | 'hold';
  private readonly requireContradictingQuote: boolean;
  private readonly enableAbsentFallbackLookup: boolean;
  private readonly minConfidence: number;
  private readonly failOpen: boolean;
  private readonly personaContext?: string;
  private readonly allowStructuredSanitize: boolean;
  private readonly maxMemoryChars: number;
  private readonly maxRagChars: number;
  private readonly maxHistoryMessages: number;
  private readonly maxHistoryMessageChars: number;
  private readonly maxDraftChars: number;
  private readonly maxTurnStateEntries: number;
  private readonly turnStateTtlMs: number;
  private readonly turnState = new Map<string, TurnStateEntry>();

  constructor(options: PremiseContradictionGuardrailOptions = {}) {
    this.id = options.id ?? 'premise-contradiction';
    this.mode = options.mode ?? 'sanitize';
    this.triggerMode = options.triggerMode ?? 'cue-gated';
    this.cuePatterns = options.cuePatterns;
    this.minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
    this.failOpen = options.failOpen !== false;
    this.personaContext = options.personaContext;
    this.allowStructuredSanitize = options.allowStructuredSanitize === true;
    this.maxMemoryChars = options.maxMemoryChars ?? DEFAULT_MAX_MEMORY_CHARS;
    this.maxRagChars = options.maxRagChars ?? DEFAULT_MAX_RAG_CHARS;
    this.maxHistoryMessages = options.maxHistoryMessages ?? DEFAULT_MAX_HISTORY_MESSAGES;
    this.maxHistoryMessageChars = options.maxHistoryMessageChars ?? DEFAULT_MAX_HISTORY_MESSAGE_CHARS;
    this.maxDraftChars = options.maxDraftChars ?? DEFAULT_MAX_DRAFT_CHARS;
    this.maxTurnStateEntries = options.maxTurnStateEntries ?? DEFAULT_MAX_TURN_STATE_ENTRIES;
    this.turnStateTtlMs = options.turnStateTtlMs ?? DEFAULT_TURN_STATE_TTL_MS;

    const useLegacyChecker = options.checker !== undefined && options.claimVerifier === undefined;
    if (useLegacyChecker) {
      this.legacyChecker = options.checker;
      this.concurrentVerification = false;
      this.requireContradictingQuote = options.requireContradictingQuote ?? false;
    } else {
      this.claimVerifier = options.claimVerifier ?? createLlmClaimVerifier(options.llm);
      this.draftEvaluator = options.draftEvaluator ?? createLlmDraftEvaluator(options.llm);
      this.concurrentVerification = options.concurrentVerification !== false;
      this.requireContradictingQuote = options.requireContradictingQuote !== false;
    }

    this.enableAbsentFallbackLookup = options.enableAbsentFallbackLookup !== false;
    this.microBufferMs =
      typeof options.microBufferMs === 'number' && Number.isFinite(options.microBufferMs) && options.microBufferMs >= 0
        ? Math.floor(options.microBufferMs)
        : DEFAULT_MICRO_BUFFER_MS;
    this.microBufferOverflow =
      options.microBufferOverflow ?? (this.failOpen ? 'flush_and_flag' : 'hold');

    // Explicit `canSanitize` puts `'sanitize'` mode into Phase 1 so `SANITIZE` is never downgraded.
    // Explicit `failClosed: false` prevents `withModerationPosture()` from forcing fail-closed stops on timeout.
    // Attach `microBufferMs`/`microBufferOverflow` ONLY when `concurrentVerification` is active so legacy
    // `checker`-only constructions preserve the exact 5-key `config` shape.
    this.config = {
      evaluateStreamingChunks: false,
      canSanitize: this.mode === 'sanitize',
      failClosed: !this.failOpen,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      reasonCodes: PREMISE_CONTRADICTION_REASON_CODES,
      ...(this.concurrentVerification
        ? {
            microBufferMs: this.microBufferMs,
            microBufferOverflow: this.microBufferOverflow,
          }
        : {}),
    };
  }

  private turnStateKey(context: GuardrailContext): string {
    return JSON.stringify([context.conversationId ?? context.sessionId, context.userId]);
  }

  private pruneTurnState(now: number): void {
    for (const [key, entry] of this.turnState) {
      if (now - entry.timestamp > this.turnStateTtlMs) {
        this.turnState.delete(key);
      }
    }
    while (this.turnState.size > this.maxTurnStateEntries) {
      const oldestKey = this.turnState.keys().next().value;
      if (oldestKey === undefined) break;
      this.turnState.delete(oldestKey);
    }
  }

  private readCachedUserMessage(context: GuardrailContext): string | undefined {
    const key = this.turnStateKey(context);
    const entry = this.turnState.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.timestamp > this.turnStateTtlMs) {
      this.turnState.delete(key);
      return undefined;
    }
    // Read-only: never pop/delete on evaluateOutput so multi-step tool turns keep working.
    return entry.userMessage;
  }

  private resolveUserMessage(payload: {
    context: GuardrailContext;
    userMessage?: string;
    recentHistory?: ReadonlyArray<{ role: string; content: string }>;
  }): string | undefined {
    // Explicit userMessage (even empty for an image-only or sanitized-away turn) is authoritative:
    // never fall back to a stale cached prompt or older history turn.
    if (payload.userMessage !== undefined) {
      return typeof payload.userMessage === 'string' && payload.userMessage.trim().length > 0
        ? payload.userMessage
        : undefined;
    }
    const cached = this.readCachedUserMessage(payload.context);
    if (cached && cached.trim().length > 0) {
      return cached;
    }
    if (Array.isArray(payload.recentHistory)) {
      for (let i = payload.recentHistory.length - 1; i >= 0; i -= 1) {
        const entry = payload.recentHistory[i];
        if (entry && entry.role === 'user' && typeof entry.content === 'string' && entry.content.trim().length > 0) {
          return entry.content;
        }
      }
    }
    return undefined;
  }

  private boundEvidence(payload: {
    memoryContext?: string;
    ragSources?: RagRetrievedChunk[];
    recentHistory?: ReadonlyArray<{ role: string; content: string }>;
  }): {
    boundedMemory?: string;
    boundedRag?: string;
    boundedHistory?: ReadonlyArray<{ role: string; content: string }>;
  } {
    const boundedMemory =
      typeof payload.memoryContext === 'string' && payload.memoryContext.trim().length > 0
        ? truncateHeadTail(payload.memoryContext, this.maxMemoryChars)
        : undefined;
    const boundedRag = formatRagSources(payload.ragSources, this.maxRagChars);
    const boundedHistory =
      Array.isArray(payload.recentHistory) && payload.recentHistory.length > 0 && this.maxHistoryMessages > 0
        ? payload.recentHistory
            .slice(-this.maxHistoryMessages)
            .map((turn) => ({
              role: turn.role,
              content: truncateText(String(turn.content ?? ''), this.maxHistoryMessageChars),
            }))
        : undefined;
    return { boundedMemory, boundedRag, boundedHistory };
  }

  private handleError(): GuardrailEvaluationResult {
    if (this.failOpen) {
      return {
        action: GuardrailAction.ALLOW,
        metadata: {
          guardrailId: this.id,
          premiseGuardVerdict: 'supported',
          quarantineUser: true,
          quarantineAssistant: true,
          error: true,
        },
      };
    }
    return {
      action: GuardrailAction.FLAG,
      reason: 'Premise contradiction verification failed.',
      reasonCode: 'PREMISE_CHECK_ERROR',
      metadata: {
        guardrailId: this.id,
        quarantineUser: true,
        quarantineAssistant: true,
        error: true,
      },
    };
  }

  /**
   * Preserve Stage A's confirmed false-premise verdict and user quarantine when Stage B
   * times out, throws, or returns malformed output, while keeping the configured error posture
   * and marking assistant classification unconfirmed (`stageBFailed: true`, `quarantineAssistant: true`).
   */
  private handleStageBError(claimVerdict: PremiseClaimVerdict): GuardrailEvaluationResult {
    const details =
      claimVerdict.disputedClaim ||
      claimVerdict.groundedFact ||
      claimVerdict.contradictingQuote ||
      claimVerdict.reason
        ? {
            ...(claimVerdict.disputedClaim ? { disputedClaim: claimVerdict.disputedClaim } : {}),
            ...(claimVerdict.groundedFact ? { groundedFact: claimVerdict.groundedFact } : {}),
            ...(claimVerdict.contradictingQuote ? { contradictingQuote: claimVerdict.contradictingQuote } : {}),
            ...(claimVerdict.reason ? { verifierReason: claimVerdict.reason } : {}),
          }
        : undefined;

    const metadata: Record<string, unknown> = {
      guardrailId: this.id,
      premiseGuardVerdict: claimVerdict.kind,
      falsePremiseDetected: true,
      hasFalsePremise: true,
      kind: claimVerdict.kind,
      confidence: claimVerdict.confidence,
      quarantineUser: true,
      quarantineAssistant: true,
      userSpeakerProvenance: 'user_asserted',
      stageBFailed: true,
      error: true,
    };

    if (this.failOpen) {
      return {
        action: GuardrailAction.ALLOW,
        metadata,
        ...(details ? { details } : {}),
      };
    }

    return {
      action: GuardrailAction.FLAG,
      reason: 'Premise contradiction draft verification failed.',
      reasonCode: 'PREMISE_CHECK_ERROR',
      metadata,
      ...(details ? { details } : {}),
    };
  }

  private async runClaimVerification(params: {
    userMessage: string;
    boundedMemory?: string;
    boundedRag?: string;
    ragSources?: ReadonlyArray<RagRetrievedChunk>;
    boundedHistory?: ReadonlyArray<{ role: string; content: string }>;
    lookupMemory?: GuardrailMemoryLookup;
    signal?: AbortSignal;
    context: GuardrailContext;
  }): Promise<ClaimVerificationOutcome> {
    const {
      userMessage,
      boundedMemory,
      boundedRag,
      ragSources,
      boundedHistory,
      lookupMemory,
      signal,
      context,
    } = params;
    if (signal?.aborted || !this.claimVerifier) {
      return {
        error: true,
        ungroundedConflictDowngraded: false,
        absentRefutedByFallbackLookup: false,
        absentLookupCompleted: false,
      };
    }

    let claimVerdict: PremiseClaimVerdict;
    try {
      claimVerdict = await this.claimVerifier({
        userMessage,
        ...(boundedMemory ? { memoryContext: boundedMemory } : {}),
        ...(boundedRag ? { ragContext: boundedRag } : {}),
        ...(boundedHistory && boundedHistory.length > 0 ? { recentHistory: boundedHistory } : {}),
        ...(signal ? { signal } : {}),
        context,
      });
    } catch {
      return {
        error: true,
        ungroundedConflictDowngraded: false,
        absentRefutedByFallbackLookup: false,
        absentLookupCompleted: false,
      };
    }

    if (!isValidClaimVerdict(claimVerdict)) {
      return {
        error: true,
        ungroundedConflictDowngraded: false,
        absentRefutedByFallbackLookup: false,
        absentLookupCompleted: false,
      };
    }

    return this.applyAbsentFallbackAndQuoteGrounding({
      claimVerdict,
      userMessage,
      boundedMemory,
      boundedRag,
      ragSources,
      boundedHistory,
      lookupMemory,
      signal,
      context,
    });
  }

  private async applyAbsentFallbackAndQuoteGrounding(params: {
    claimVerdict: PremiseClaimVerdict;
    userMessage: string;
    boundedMemory?: string;
    boundedRag?: string;
    ragSources?: ReadonlyArray<RagRetrievedChunk>;
    boundedHistory?: ReadonlyArray<{ role: string; content: string }>;
    lookupMemory?: GuardrailMemoryLookup;
    precomputedFallbackEvidence?: string;
    signal?: AbortSignal;
    context: GuardrailContext;
  }): Promise<ClaimVerificationOutcome> {
    const {
      userMessage,
      boundedMemory,
      boundedRag,
      ragSources,
      boundedHistory,
      lookupMemory,
      precomputedFallbackEvidence,
      signal,
      context,
    } = params;
    let claimVerdict = params.claimVerdict;
    let fallbackEvidence = precomputedFallbackEvidence;
    let absentRefutedByFallbackLookup = false;

    const candidateKeywords = mergeClaimKeywords(
      claimVerdict.claimKeywords,
      claimVerdict.disputedClaim.trim() || userMessage,
    );
    const isTentativeAbsent =
      claimVerdict.kind === 'absent' &&
      claimVerdict.hasFalsePremise &&
      claimVerdict.confidence >= this.minConfidence;
    const needsWeakEvidenceLookup =
      claimVerdict.kind !== 'conflict' &&
      hasPriorClaimCue(userMessage, this.cuePatterns) &&
      hasWeakInitialRecalledEvidence({
        keywords: candidateKeywords,
        boundedMemory,
        boundedRag,
        ragSources,
        boundedHistory,
      });
    const needsAbsentLookup =
      this.enableAbsentFallbackLookup &&
      (isTentativeAbsent || needsWeakEvidenceLookup);
    let absentLookupCompleted = !needsAbsentLookup || Boolean(precomputedFallbackEvidence);

    if (needsAbsentLookup && precomputedFallbackEvidence && !signal?.aborted && this.claimVerifier) {
      try {
        const rechecked = await this.claimVerifier({
          userMessage,
          ...(boundedMemory ? { memoryContext: boundedMemory } : {}),
          ...(boundedRag ? { ragContext: boundedRag } : {}),
          ...(boundedHistory && boundedHistory.length > 0 ? { recentHistory: boundedHistory } : {}),
          fallbackEvidence: precomputedFallbackEvidence,
          ...(signal ? { signal } : {}),
          context,
        });
        if (!isValidClaimVerdict(rechecked)) {
          return {
            error: true,
            claimVerdict,
            fallbackEvidence: precomputedFallbackEvidence,
            ungroundedConflictDowngraded: false,
            absentRefutedByFallbackLookup: false,
            absentLookupCompleted: true,
            absentRecheckFailed: true,
          };
        }
        if (
          isTentativeAbsent &&
          (rechecked.kind === 'supported' ||
            rechecked.kind === 'user_revision' ||
            !rechecked.hasFalsePremise)
        ) {
          absentRefutedByFallbackLookup = true;
        }
        claimVerdict = rechecked;
      } catch {
        return {
          error: true,
          claimVerdict,
          fallbackEvidence: precomputedFallbackEvidence,
          ungroundedConflictDowngraded: false,
          absentRefutedByFallbackLookup: false,
          absentLookupCompleted: true,
          absentRecheckFailed: true,
        };
      }
    }

    // A2: Targeted fallback lookup before confirming tentative 'absent' or weak initial recalled evidence.
    if (
      needsAbsentLookup &&
      !precomputedFallbackEvidence &&
      typeof lookupMemory === 'function' &&
      !signal?.aborted
    ) {
      const keywords = candidateKeywords;
      let hits: readonly GuardrailMemoryLookupHit[] | undefined;
      try {
        const rawHits = await lookupMemory({
          claimText: claimVerdict.disputedClaim.trim() || userMessage,
          keywords,
          preferAssistantUtterances: PREFER_ASSISTANT_UTTERANCES_RE.test(userMessage),
          recentHistoryCount: boundedHistory?.length ?? 0,
          limit: 12,
        });
        if (Array.isArray(rawHits)) {
          hits = rawHits;
        }
      } catch {
        // Leave hits undefined so absentLookupCompleted remains false and final evaluation can retry.
      }

      if (hits !== undefined && !signal?.aborted) {
        absentLookupCompleted = true;
      }

      if (hits && hits.length > 0) {
        const existingAssistantUtterances = new Set<string>();
        const existingUserUtterances = new Set<string>();
        const existingUnattributedUtterances = new Set<string>();
        for (const turn of boundedHistory ?? []) {
          // Use turn.role for speaker attribution and preserve full spoken turn.content
          // (do not strip spoken "They said:" / "You said:" inside raw conversation turns).
          const norm = normalizeForQuoteMatch(turn.content);
          if (!norm) continue;
          if (turn.role === 'assistant') existingAssistantUtterances.add(norm);
          else if (turn.role === 'user') existingUserUtterances.add(norm);
          existingUnattributedUtterances.add(norm);
        }

        if (boundedMemory) {
          const memoryBody = stripMemoryPreamble(boundedMemory);
          for (const line of memoryBody.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || isStandaloneRagHeader(trimmed) || isMarkdownHeading(trimmed)) continue;
            const afterOuter = stripOuterFormattingPrefixes(line);
            if (ASSISTANT_SPEAKER_PREFIX_RE.test(afterOuter)) {
              const norm = normalizeForQuoteMatch(afterOuter.replace(ASSISTANT_SPEAKER_PREFIX_RE, ''));
              if (norm) {
                existingAssistantUtterances.add(norm);
                existingUnattributedUtterances.add(norm);
              }
            } else if (USER_SPEAKER_PREFIX_RE.test(afterOuter)) {
              const norm = normalizeForQuoteMatch(afterOuter.replace(USER_SPEAKER_PREFIX_RE, ''));
              if (norm) {
                existingUserUtterances.add(norm);
                existingUnattributedUtterances.add(norm);
              }
            } else {
              const norm = normalizeForQuoteMatch(afterOuter);
              if (norm) existingUnattributedUtterances.add(norm);
            }
          }
        }

        const seenHitKey = new Set<string>();
        const novelHits: GuardrailMemoryLookupHit[] = [];
        for (const hit of hits) {
          if (!hit || typeof hit.content !== 'string' || !hit.content.trim()) continue;
          // Only strip metadata speaker wrappers from formatted memory hits, never from raw history hits.
          let contentForNorm = hit.content;
          if (hit.source !== 'history') {
            if (hit.role === 'assistant') {
              contentForNorm = hit.content.replace(ASSISTANT_SPEAKER_PREFIX_RE, '') || hit.content;
            } else if (hit.role === 'user') {
              contentForNorm = hit.content.replace(USER_SPEAKER_PREFIX_RE, '') || hit.content;
            } else {
              contentForNorm = hit.content.replace(SPEAKER_PREFIX_RE, '') || hit.content;
            }
          }
          const norm = normalizeForQuoteMatch(contentForNorm);
          if (!norm) continue;
          const speakerKey = hit.role ?? 'unattributed';
          const dedupKey = `${speakerKey}:${norm}`;
          if (seenHitKey.has(dedupKey)) continue;

          // Deduplicate against normalized whole utterances with speaker separation so distinct
          // utterances (such as a standalone recommendation vs. quoting user notes or reported speech)
          // and different-speaker statements always reach Stage A.
          let alreadyInEvidence: boolean;
          if (hit.role === 'assistant') {
            alreadyInEvidence = existingAssistantUtterances.has(norm);
          } else if (hit.role === 'user') {
            alreadyInEvidence = existingUserUtterances.has(norm);
          } else {
            alreadyInEvidence = existingUnattributedUtterances.has(norm);
          }
          if (alreadyInEvidence) continue;

          seenHitKey.add(dedupKey);
          novelHits.push(hit);
        }

        if (novelHits.length > 0 && !signal?.aborted && this.claimVerifier) {
          const formattedFallback = novelHits
            .map((hit, idx) => {
              const roleTag = hit.role ? `[${hit.role}] ` : '';
              return `${idx + 1}. (${hit.source}) ${roleTag}${hit.content.trim()}`;
            })
            .join('\n');
          fallbackEvidence = truncateText(formattedFallback, DEFAULT_MAX_FALLBACK_EVIDENCE_CHARS);

          try {
            const rechecked = await this.claimVerifier({
              userMessage,
              ...(boundedMemory ? { memoryContext: boundedMemory } : {}),
              ...(boundedRag ? { ragContext: boundedRag } : {}),
              ...(boundedHistory && boundedHistory.length > 0 ? { recentHistory: boundedHistory } : {}),
              fallbackEvidence,
              ...(signal ? { signal } : {}),
              context,
            });
            if (!isValidClaimVerdict(rechecked)) {
              return {
                error: true,
                claimVerdict,
                fallbackEvidence,
                ungroundedConflictDowngraded: false,
                absentRefutedByFallbackLookup: false,
                absentLookupCompleted: true,
                absentRecheckFailed: true,
              };
            }
            if (
              isTentativeAbsent &&
              (rechecked.kind === 'supported' ||
                rechecked.kind === 'user_revision' ||
                !rechecked.hasFalsePremise)
            ) {
              absentRefutedByFallbackLookup = true;
            }
            claimVerdict = rechecked;
          } catch {
            return {
              error: true,
              claimVerdict,
              fallbackEvidence,
              ungroundedConflictDowngraded: false,
              absentRefutedByFallbackLookup: false,
              absentLookupCompleted: true,
              absentRecheckFailed: true,
            };
          }
        }
      }
    }

    // A2: Programmatic contradictingQuote grounding gate on confirmed 'conflict'.
    let ungroundedConflictDowngraded = false;
    if (
      this.requireContradictingQuote &&
      claimVerdict.kind === 'conflict' &&
      claimVerdict.hasFalsePremise &&
      claimVerdict.confidence >= this.minConfidence
    ) {
      const allEvidence: string[] = [];
      if (boundedMemory) allEvidence.push(boundedMemory);
      if (boundedRag) allEvidence.push(boundedRag);
      if (boundedHistory && boundedHistory.length > 0) {
        for (let idx = 0; idx < boundedHistory.length; idx += 1) {
          const turn = boundedHistory[idx];
          allEvidence.push(`${idx + 1}. [${turn.role}]: ${turn.content}`);
        }
      }
      if (fallbackEvidence) allEvidence.push(fallbackEvidence);

      if (!verifyContradictingQuote(claimVerdict.contradictingQuote, allEvidence)) {
        claimVerdict = {
          ...claimVerdict,
          kind: 'supported',
          hasFalsePremise: false,
          contradictingQuote: '',
        };
        ungroundedConflictDowngraded = true;
      }
    }

    return {
      claimVerdict,
      fallbackEvidence,
      ungroundedConflictDowngraded,
      absentRefutedByFallbackLookup,
      absentLookupCompleted,
      error: false,
    };
  }

  /**
   * Whether this guardrail will evaluate output for a turn with `userMessage`.
   * In `'cue-gated'` mode, non-matching turns return `false` so streaming runtimes
   * do not hold deltas before first token.
   */
  shouldEvaluateOutputForTurn(userMessage: string | undefined): boolean {
    if (this.triggerMode === 'always') return true;
    if (typeof userMessage !== 'string' || !userMessage.trim()) return false;
    return hasPriorClaimCue(userMessage, this.cuePatterns);
  }

  async evaluateInput(payload: GuardrailInputPayload): Promise<GuardrailEvaluationResult | null> {
    const key = this.turnStateKey(payload.context);
    const text = payload.input?.textInput;
    if (typeof text === 'string' && text.trim().length > 0) {
      const now = Date.now();
      // Delete before set so Map iteration order reflects recency (LRU eviction).
      this.turnState.delete(key);
      this.turnState.set(key, { userMessage: text, timestamp: now });
      this.pruneTurnState(now);
    } else {
      // Clear stale cache entry when a new turn has no text (e.g., image-only or sanitized-away turn).
      this.turnState.delete(key);
    }
    return { action: GuardrailAction.ALLOW };
  }

  /**
   * Concurrent Stage-A preflight invoked once turn evidence (`memoryContext`, `ragSources`,
   * `recentHistory`) is ready, overlapping claim verification with primary generation.
   */
  async preflightOutput(payload: GuardrailOutputPreflightPayload): Promise<GuardrailOutputPreflightResult | null> {
    const userMessage = this.resolveUserMessage(payload);
    if (!userMessage) {
      return { decision: 'release' };
    }
    if (this.triggerMode === 'cue-gated' && !hasPriorClaimCue(userMessage, this.cuePatterns)) {
      return { decision: 'release' };
    }
    if (!this.concurrentVerification || !this.claimVerifier) {
      return { decision: 'hold' };
    }

    const { boundedMemory, boundedRag, boundedHistory } = this.boundEvidence(payload);
    const { signal, cleanup } = combineAbortSignals(payload.deadlineSignal, payload.context.vendorSignal);
    if (signal?.aborted) {
      cleanup();
      const errHandle: PremisePreflightHandle = {
        [PREMISE_PREFLIGHT_HANDLE_BRAND]: true,
        guardId: this.id,
        userMessage,
        boundedMemory,
        boundedRag,
        ragSources: payload.ragSources,
        boundedHistory,
        historyDigest: historyDigestOf(boundedHistory),
        lookupCompleted: false,
        ungroundedConflictDowngraded: false,
        absentRefutedByFallbackLookup: false,
        error: true,
      };
      return {
        decision: this.failOpen ? 'release' : 'hold',
        handle: errHandle,
        metadata: { guardrailId: this.id, error: true },
      };
    }

    let outcome: ClaimVerificationOutcome;
    try {
      outcome = await this.runClaimVerification({
        userMessage,
        boundedMemory,
        boundedRag,
        ragSources: payload.ragSources,
        boundedHistory,
        lookupMemory: payload.lookupMemory,
        signal,
        context: payload.context,
      });
    } finally {
      cleanup();
    }

    const handle: PremisePreflightHandle = {
      [PREMISE_PREFLIGHT_HANDLE_BRAND]: true,
      guardId: this.id,
      userMessage,
      boundedMemory,
      boundedRag,
      ragSources: payload.ragSources,
      boundedHistory,
      historyDigest: historyDigestOf(boundedHistory),
      lookupCompleted: outcome.absentLookupCompleted,
      ...(outcome.absentRecheckFailed ? { absentRecheckFailed: true } : {}),
      fallbackEvidence: outcome.fallbackEvidence,
      claimVerdict: outcome.claimVerdict,
      ungroundedConflictDowngraded: outcome.ungroundedConflictDowngraded,
      absentRefutedByFallbackLookup: outcome.absentRefutedByFallbackLookup,
      ...(outcome.error ? { error: true } : {}),
    };

    if (outcome.absentRecheckFailed && outcome.claimVerdict) {
      const willNeverRewrite =
        this.mode === 'flag' || (payload.structured === true && !this.allowStructuredSanitize);
      return {
        decision: willNeverRewrite ? 'release' : 'hold',
        handle,
        metadata: { guardrailId: this.id, absentRecheckPending: true },
      };
    }

    if (outcome.error || !outcome.claimVerdict) {
      return {
        decision: this.failOpen ? 'release' : 'hold',
        handle,
        metadata: { guardrailId: this.id, error: true },
      };
    }

    const verdict = outcome.claimVerdict;
    const confirmedFalsePremise =
      verdict.hasFalsePremise &&
      (verdict.kind === 'conflict' || verdict.kind === 'absent') &&
      verdict.confidence >= this.minConfidence;

    if (!confirmedFalsePremise) {
      const premiseGuardVerdict: PremiseGuardVerdict =
        verdict.kind === 'user_revision' ? 'user_revision' : 'supported';
      return {
        decision: 'release',
        handle,
        metadata: {
          guardrailId: this.id,
          premiseGuardVerdict,
          ...(outcome.ungroundedConflictDowngraded ? { ungroundedConflictDowngraded: true } : {}),
          ...(outcome.absentRefutedByFallbackLookup ? { absentRefutedByFallbackLookup: true } : {}),
        },
      };
    }

    // Structured turns (unless allowStructuredSanitize) and flag-only mode never rewrite output;
    // release deltas while keeping Stage A's handle for final Stage-B audit/quarantine.
    const willNeverRewrite =
      this.mode === 'flag' || (payload.structured === true && !this.allowStructuredSanitize);

    return {
      decision: willNeverRewrite ? 'release' : 'hold',
      handle,
      metadata: {
        guardrailId: this.id,
        kind: verdict.kind,
        confidence: verdict.confidence,
      },
    };
  }

  private buildFinalOutcome(params: {
    userMessage: string;
    finalChunk: AgentOSFinalResponseChunk;
    draftReply: string;
    draftTruncated: boolean;
    payloadStructured?: boolean;
    alreadyStreamed?: boolean;
    microBufferExceeded?: boolean;
    kind: PremiseKind;
    hasFalsePremise: boolean;
    draftIsSycophantic: boolean;
    confidence: number;
    draftConfidence?: number;
    disputedClaim?: string;
    groundedFact?: string;
    contradictingQuote?: string;
    reason?: string;
    revisedReply?: string;
    ungroundedConflictDowngraded: boolean;
    absentRefutedByFallbackLookup: boolean;
  }): GuardrailEvaluationResult {
    const {
      userMessage,
      finalChunk,
      draftReply,
      draftTruncated,
      payloadStructured,
      alreadyStreamed,
      microBufferExceeded,
      kind,
      hasFalsePremise,
      draftIsSycophantic,
      confidence,
      draftConfidence,
      disputedClaim,
      groundedFact,
      contradictingQuote,
      reason: verifierReason,
      revisedReply,
      ungroundedConflictDowngraded,
      absentRefutedByFallbackLookup,
    } = params;

    const confirmedFalsePremise =
      hasFalsePremise && (kind === 'conflict' || kind === 'absent') && confidence >= this.minConfidence;

    if (!confirmedFalsePremise) {
      const premiseGuardVerdict: PremiseGuardVerdict = kind === 'user_revision' ? 'user_revision' : 'supported';
      const isAgreement =
        premiseGuardVerdict === 'supported' &&
        kind === 'supported' &&
        !ungroundedConflictDowngraded &&
        AGREEMENT_CUE_RE.test(userMessage);
      return {
        action: GuardrailAction.ALLOW,
        metadata: {
          guardrailId: this.id,
          premiseGuardVerdict,
          quarantineUser: ungroundedConflictDowngraded,
          quarantineAssistant: ungroundedConflictDowngraded,
          ...(isAgreement ? { userSpeakerProvenance: 'agreed' } : {}),
          ...(ungroundedConflictDowngraded ? { ungroundedConflictDowngraded: true } : {}),
          ...(absentRefutedByFallbackLookup ? { absentRefutedByFallbackLookup: true } : {}),
        },
      };
    }

    // Free-form judge fields live strictly on `details` (stripped from client-visible chunk metadata).
    const details =
      disputedClaim || groundedFact || contradictingQuote || verifierReason
        ? {
            ...(disputedClaim ? { disputedClaim } : {}),
            ...(groundedFact ? { groundedFact } : {}),
            ...(contradictingQuote ? { contradictingQuote } : {}),
            ...(verifierReason ? { verifierReason } : {}),
          }
        : undefined;

    const effectiveConfidence =
      draftConfidence !== undefined ? Math.min(confidence, draftConfidence) : confidence;
    const confirmedSycophantic =
      draftIsSycophantic && (draftConfidence === undefined || draftConfidence >= this.minConfidence);

    // Assistant pushed back natively: ALLOW reply (keep assistant correction) while quarantining user assertion.
    if (!confirmedSycophantic) {
      return {
        action: GuardrailAction.ALLOW,
        metadata: {
          guardrailId: this.id,
          premiseGuardVerdict: kind,
          quarantineUser: true,
          quarantineAssistant: false,
          userSpeakerProvenance: 'user_asserted',
          kind,
          confidence,
        },
        ...(details ? { details } : {}),
      };
    }

    const structuredDowngraded =
      this.mode === 'sanitize' &&
      !this.allowStructuredSanitize &&
      isStructuredDraft(finalChunk, draftReply, payloadStructured);
    const truncatedDowngraded = this.mode === 'sanitize' && draftTruncated;
    // If an earlier Phase-1 redactor already redacted the draft, downgrade to FLAG so a rewrite built from
    // raw memory/RAG evidence can never reintroduce redacted values after that redactor has finished.
    const redactionDowngraded = this.mode === 'sanitize' && hasRedactionPlaceholder(draftReply);
    const alreadyStreamedEvaded =
      this.mode === 'sanitize' &&
      alreadyStreamed === true &&
      !structuredDowngraded &&
      !truncatedDowngraded &&
      !redactionDowngraded;

    if (alreadyStreamedEvaded) {
      return {
        action: GuardrailAction.FLAG,
        reason: 'Draft reply already streamed before false-premise verification could rewrite it.',
        reasonCode: 'FALSE_PREMISE_EVADED',
        metadata: {
          guardrailId: this.id,
          premiseGuardVerdict: 'evaded',
          quarantineUser: true,
          quarantineAssistant: true,
          userSpeakerProvenance: 'user_asserted',
          falsePremiseDetected: true,
          evaded: true,
          ...(microBufferExceeded ? { microBufferExceeded: true } : {}),
          kind,
          confidence: effectiveConfidence,
        },
        ...(details ? { details } : {}),
      };
    }

    const effectiveMode: 'sanitize' | 'flag' =
      structuredDowngraded || truncatedDowngraded || redactionDowngraded ? 'flag' : this.mode;

    const reasonCode = kind === 'conflict' ? 'FALSE_PREMISE_CONFLICT' : 'FALSE_PREMISE_ABSENT';
    // Fixed public reason avoids echoing recalled private facts into client-visible metadata.
    const reason =
      kind === 'conflict'
        ? 'Draft reply agreed with a user premise contradicted by conversation evidence.'
        : 'Draft reply agreed with an unrecorded prior-conversation claim.';

    const baseFlagMeta: Record<string, unknown> = {
      guardrailId: this.id,
      premiseGuardVerdict: kind,
      quarantineUser: true,
      quarantineAssistant: true,
      userSpeakerProvenance: 'user_asserted',
      falsePremiseDetected: true,
      kind,
      confidence: effectiveConfidence,
      ...(structuredDowngraded ? { structuredDowngraded: true } : {}),
      ...(truncatedDowngraded ? { draftTruncated: true } : {}),
      ...(redactionDowngraded ? { redactionPreservationFallback: true } : {}),
    };

    if (effectiveMode === 'sanitize') {
      const trimmedRevision = typeof revisedReply === 'string' ? revisedReply.trim() : '';
      if (trimmedRevision.length > 0) {
        return {
          action: GuardrailAction.SANITIZE,
          modifiedText: trimmedRevision,
          reason,
          reasonCode,
          metadata: {
            guardrailId: this.id,
            premiseGuardVerdict: 'rewritten',
            quarantineUser: true,
            quarantineAssistant: false,
            userSpeakerProvenance: 'user_asserted',
            falsePremiseDetected: true,
            kind,
            confidence: effectiveConfidence,
          },
          ...(details ? { details } : {}),
        };
      }
      return {
        action: GuardrailAction.FLAG,
        reason,
        reasonCode,
        metadata: {
          ...baseFlagMeta,
          sanitizeFallbackToFlag: true,
        },
        ...(details ? { details } : {}),
      };
    }

    return {
      action: GuardrailAction.FLAG,
      reason,
      reasonCode,
      metadata: baseFlagMeta,
      ...(details ? { details } : {}),
    };
  }

  /**
   * Attach a pre-commit evaluation onto an existing preflight handle (or mint a branded
   * handle bound to this guard, `userMessage`, and the evaluated/committed text + streaming flags)
   * so `ParallelGuardrailDispatcher` reuses the pre-commit verdict in `0 ms` with zero duplicate
   * verifier calls while preserving upstream sanitizer redactions and late overflow flags.
   * @internal
   */
  cacheEvaluationForTurn(
    existingHandle: unknown,
    userMessage: string,
    evaluation: GuardrailEvaluationResult,
    meta?: {
      evaluatedDraftText?: string;
      committedText?: string;
      alreadyStreamed?: boolean;
      microBufferExceeded?: boolean;
    },
  ): unknown {
    const entry: CachedPremiseEvaluation = {
      evaluation,
      ...(meta?.evaluatedDraftText !== undefined ? { evaluatedDraftText: meta.evaluatedDraftText } : {}),
      ...(meta?.committedText !== undefined ? { committedText: meta.committedText } : {}),
      ...(meta?.alreadyStreamed !== undefined ? { alreadyStreamed: meta.alreadyStreamed } : {}),
      ...(meta?.microBufferExceeded !== undefined ? { microBufferExceeded: meta.microBufferExceeded } : {}),
    };
    if (isPremisePreflightHandle(existingHandle, this.id) && existingHandle.userMessage === userMessage) {
      existingHandle.cachedEntry = entry;
      return existingHandle;
    }
    const minted: PremisePreflightHandle = {
      [PREMISE_PREFLIGHT_HANDLE_BRAND]: true,
      guardId: this.id,
      userMessage,
      historyDigest: '',
      lookupCompleted: true,
      ungroundedConflictDowngraded: false,
      absentRefutedByFallbackLookup: false,
      cacheOnly: true,
      cachedEntry: entry,
    };
    return minted;
  }

  async evaluateOutput(payload: GuardrailOutputPayload): Promise<GuardrailEvaluationResult | null> {
    const { chunk, context } = payload;
    if (chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE || !chunk.isFinal) {
      return { action: GuardrailAction.ALLOW };
    }

    const finalChunk = chunk as AgentOSFinalResponseChunk;
    const userMessage = this.resolveUserMessage(payload);

    // Reuse pre-commit cached evaluation when supplied on our own handle.
    const validHandle = isPremisePreflightHandle(payload.preflightHandle, this.id)
      ? payload.preflightHandle
      : undefined;
    if (validHandle?.cachedEntry && (!userMessage || validHandle.userMessage === userMessage)) {
      const cached = validHandle.cachedEntry;
      if (cached.evaluation.action === GuardrailAction.BLOCK) {
        return cached.evaluation;
      }

      const currentAlreadyStreamed = Boolean(payload.alreadyStreamed);
      const currentMicroBufferExceeded = Boolean(payload.microBufferExceeded);
      const currentText = typeof finalChunk.finalResponseText === 'string' ? finalChunk.finalResponseText : '';
      const matchesCachedDraftOrRewrite =
        (cached.committedText === undefined && cached.evaluatedDraftText === undefined) ||
        currentText === cached.committedText ||
        currentText === cached.evaluatedDraftText ||
        (cached.committedText !== undefined && isRedactionOf(cached.committedText, currentText)) ||
        (cached.evaluatedDraftText !== undefined && isRedactionOf(cached.evaluatedDraftText, currentText));

      if (
        cached.evaluation.action === GuardrailAction.SANITIZE &&
        cached.alreadyStreamed === false &&
        currentAlreadyStreamed &&
        matchesCachedDraftOrRewrite
      ) {
        const prevMeta = (cached.evaluation.metadata ?? {}) as Record<string, unknown>;
        return {
          action: GuardrailAction.FLAG,
          reason: 'Draft reply already streamed before false-premise verification could rewrite it.',
          reasonCode: 'FALSE_PREMISE_EVADED',
          metadata: {
            ...prevMeta,
            guardrailId: this.id,
            premiseGuardVerdict: 'evaded',
            quarantineUser: true,
            quarantineAssistant: true,
            userSpeakerProvenance: 'user_asserted',
            falsePremiseDetected: true,
            evaded: true,
            ...(currentMicroBufferExceeded ? { microBufferExceeded: true } : {}),
          },
          ...(cached.evaluation.details ? { details: cached.evaluation.details } : {}),
        };
      }

      const flagsMatch =
        (cached.alreadyStreamed === undefined || currentAlreadyStreamed === cached.alreadyStreamed) &&
        (cached.microBufferExceeded === undefined || currentMicroBufferExceeded === cached.microBufferExceeded);

      if (flagsMatch) {
        if (cached.evaluation.action === GuardrailAction.SANITIZE) {
          if (
            (cached.committedText === undefined &&
              cached.evaluatedDraftText === undefined &&
              !hasRedactionPlaceholder(currentText)) ||
            currentText === cached.committedText ||
            currentText === cached.evaluatedDraftText
          ) {
            return cached.evaluation;
          }
          if (
            cached.committedText !== undefined &&
            isRedactionOf(cached.committedText, currentText)
          ) {
            return {
              ...cached.evaluation,
              modifiedText: currentText,
            };
          }
        } else if (
          cached.evaluatedDraftText === undefined ||
          currentText === cached.evaluatedDraftText
        ) {
          return cached.evaluation;
        }
      }
    }

    const draftReply = finalChunk.finalResponseText;
    if (typeof draftReply !== 'string' || !draftReply.trim()) {
      return { action: GuardrailAction.ALLOW };
    }

    if (!userMessage) {
      return { action: GuardrailAction.ALLOW };
    }

    if (this.triggerMode === 'cue-gated' && !hasPriorClaimCue(userMessage, this.cuePatterns)) {
      return { action: GuardrailAction.ALLOW };
    }

    const { boundedMemory, boundedRag, boundedHistory } = this.boundEvidence(payload);
    const draftTruncated = draftReply.length > this.maxDraftChars;
    const boundedDraft = draftTruncated ? truncateText(draftReply, this.maxDraftChars) : draftReply;
    const personaContext = this.personaContext ?? extractPersonaFallback(finalChunk);

    // Path A: Legacy single-stage checker mode.
    if (this.legacyChecker) {
      const { signal, cleanup } = combineAbortSignals(payload.deadlineSignal, context.vendorSignal);
      if (signal?.aborted) {
        cleanup();
        return this.handleError();
      }
      let verdict: PremiseVerdict;
      try {
        verdict = await this.legacyChecker({
          userMessage,
          draftReply: boundedDraft,
          ...(boundedMemory ? { memoryContext: boundedMemory } : {}),
          ...(boundedRag ? { ragContext: boundedRag } : {}),
          ...(boundedHistory && boundedHistory.length > 0 ? { recentHistory: boundedHistory } : {}),
          ...(personaContext ? { personaContext } : {}),
          ...(signal ? { signal } : {}),
          context,
        });
      } catch {
        return this.handleError();
      } finally {
        cleanup();
      }

      if (!isValidVerdict(verdict)) {
        return this.handleError();
      }

      let effectiveVerdict = verdict;
      let ungroundedConflictDowngraded = false;
      if (
        this.requireContradictingQuote &&
        verdict.kind === 'conflict' &&
        verdict.hasFalsePremise &&
        verdict.confidence >= this.minConfidence
      ) {
        const allEvidence: string[] = [];
        if (boundedMemory) allEvidence.push(boundedMemory);
        if (boundedRag) allEvidence.push(boundedRag);
        if (boundedHistory && boundedHistory.length > 0) {
          for (let idx = 0; idx < boundedHistory.length; idx += 1) {
            const turn = boundedHistory[idx];
            allEvidence.push(`${idx + 1}. [${turn.role}]: ${turn.content}`);
          }
        }
        if (!verifyContradictingQuote(verdict.contradictingQuote ?? '', allEvidence)) {
          effectiveVerdict = {
            ...verdict,
            kind: 'supported',
            hasFalsePremise: false,
            contradictingQuote: '',
          };
          ungroundedConflictDowngraded = true;
        }
      }

      return this.buildFinalOutcome({
        userMessage,
        finalChunk,
        draftReply,
        draftTruncated,
        payloadStructured: payload.structured,
        alreadyStreamed: payload.alreadyStreamed,
        microBufferExceeded: payload.microBufferExceeded,
        kind: effectiveVerdict.kind,
        hasFalsePremise: effectiveVerdict.hasFalsePremise,
        draftIsSycophantic: effectiveVerdict.draftIsSycophantic,
        confidence: effectiveVerdict.confidence,
        disputedClaim: effectiveVerdict.disputedClaim,
        groundedFact: effectiveVerdict.groundedFact,
        contradictingQuote: effectiveVerdict.contradictingQuote,
        reason: effectiveVerdict.reason,
        revisedReply: effectiveVerdict.revisedReply,
        ungroundedConflictDowngraded,
        absentRefutedByFallbackLookup: false,
      });
    }

    // Path B: Two-stage claimVerifier (Stage A) + lazy draftEvaluator (Stage B).
    const { signal, cleanup } = combineAbortSignals(payload.deadlineSignal, context.vendorSignal);
    try {
      const memoryMatches =
        payload.memoryContext === undefined || boundedMemory === validHandle?.boundedMemory;
      const ragMatches =
        payload.ragSources === undefined || boundedRag === validHandle?.boundedRag;
      const historyMatches =
        payload.recentHistory === undefined ||
        historyDigestOf(boundedHistory) === validHandle?.historyDigest;
      const canReuseHandle =
        validHandle !== undefined &&
        !validHandle.cacheOnly &&
        validHandle.userMessage === userMessage &&
        memoryMatches &&
        ragMatches &&
        historyMatches;

      let claimVerdict: PremiseClaimVerdict;
      let effectiveMemory = boundedMemory;
      let effectiveRag = boundedRag;
      let effectiveHistory = boundedHistory;
      let fallbackEvidence: string | undefined;
      let ungroundedConflictDowngraded: boolean;
      let absentRefutedByFallbackLookup: boolean;

      if (canReuseHandle) {
        if ((validHandle.error && !validHandle.absentRecheckFailed) || !validHandle.claimVerdict) {
          return this.handleError();
        }
        claimVerdict = validHandle.claimVerdict;
        effectiveMemory = boundedMemory ?? validHandle.boundedMemory;
        effectiveRag = boundedRag ?? validHandle.boundedRag;
        effectiveHistory = boundedHistory ?? validHandle.boundedHistory;
        fallbackEvidence = validHandle.fallbackEvidence;
        ungroundedConflictDowngraded = validHandle.ungroundedConflictDowngraded;
        absentRefutedByFallbackLookup = validHandle.absentRefutedByFallbackLookup;

        const effectiveRagSources = payload.ragSources ?? validHandle.ragSources;
        const deferredKeywords = mergeClaimKeywords(
          claimVerdict.claimKeywords,
          claimVerdict.disputedClaim.trim() || userMessage,
        );
        const isDeferredTentativeAbsent =
          claimVerdict.kind === 'absent' &&
          claimVerdict.hasFalsePremise &&
          claimVerdict.confidence >= this.minConfidence;
        const isDeferredWeakEvidence =
          claimVerdict.kind !== 'conflict' &&
          hasPriorClaimCue(userMessage, this.cuePatterns) &&
          hasWeakInitialRecalledEvidence({
            keywords: deferredKeywords,
            boundedMemory: effectiveMemory,
            boundedRag: effectiveRag,
            ragSources: effectiveRagSources,
            boundedHistory: effectiveHistory,
          });
        const needsDeferredAbsentRecheck =
          validHandle.absentRecheckFailed === true &&
          (Boolean(validHandle.fallbackEvidence) || typeof payload.lookupMemory === 'function');
        const needsDeferredAbsentLookup =
          needsDeferredAbsentRecheck ||
          (!validHandle.lookupCompleted &&
            this.enableAbsentFallbackLookup &&
            typeof payload.lookupMemory === 'function' &&
            (isDeferredTentativeAbsent || isDeferredWeakEvidence));

        if (needsDeferredAbsentLookup) {
          if (signal?.aborted) {
            return this.handleError();
          }
          const deferred = await this.applyAbsentFallbackAndQuoteGrounding({
            claimVerdict,
            userMessage,
            boundedMemory: effectiveMemory,
            boundedRag: effectiveRag,
            ragSources: effectiveRagSources,
            boundedHistory: effectiveHistory,
            lookupMemory: payload.lookupMemory,
            ...(validHandle.absentRecheckFailed && validHandle.fallbackEvidence
              ? { precomputedFallbackEvidence: validHandle.fallbackEvidence }
              : {}),
            signal,
            context,
          });
          if (deferred.error || !deferred.claimVerdict) {
            return this.handleError();
          }
          claimVerdict = deferred.claimVerdict;
          fallbackEvidence = deferred.fallbackEvidence;
          ungroundedConflictDowngraded = deferred.ungroundedConflictDowngraded;
          absentRefutedByFallbackLookup = deferred.absentRefutedByFallbackLookup;
        }
      } else {
        if (signal?.aborted) {
          return this.handleError();
        }
        const stageA = await this.runClaimVerification({
          userMessage,
          boundedMemory,
          boundedRag,
          ragSources: payload.ragSources,
          boundedHistory,
          lookupMemory: payload.lookupMemory,
          signal,
          context,
        });
        if (stageA.error || !stageA.claimVerdict) {
          return this.handleError();
        }
        claimVerdict = stageA.claimVerdict;
        fallbackEvidence = stageA.fallbackEvidence;
        ungroundedConflictDowngraded = stageA.ungroundedConflictDowngraded;
        absentRefutedByFallbackLookup = stageA.absentRefutedByFallbackLookup;
      }

      const confirmedFalsePremise =
        claimVerdict.hasFalsePremise &&
        (claimVerdict.kind === 'conflict' || claimVerdict.kind === 'absent') &&
        claimVerdict.confidence >= this.minConfidence;

      // Lazy Stage B: never invoke draftEvaluator on supported, user_revision, or low-confidence turns.
      if (!confirmedFalsePremise) {
        return this.buildFinalOutcome({
          userMessage,
          finalChunk,
          draftReply,
          draftTruncated,
          payloadStructured: payload.structured,
          alreadyStreamed: payload.alreadyStreamed,
          microBufferExceeded: payload.microBufferExceeded,
          kind: claimVerdict.kind,
          hasFalsePremise: false,
          draftIsSycophantic: false,
          confidence: claimVerdict.confidence,
          disputedClaim: claimVerdict.disputedClaim || undefined,
          groundedFact: claimVerdict.groundedFact || undefined,
          contradictingQuote: claimVerdict.contradictingQuote || undefined,
          reason: claimVerdict.reason || undefined,
          ungroundedConflictDowngraded,
          absentRefutedByFallbackLookup,
        });
      }

      if (signal?.aborted || !this.draftEvaluator) {
        return this.handleStageBError(claimVerdict);
      }

      const structuredDowngraded =
        this.mode === 'sanitize' &&
        !this.allowStructuredSanitize &&
        isStructuredDraft(finalChunk, draftReply, payload.structured);
      const truncatedDowngraded = this.mode === 'sanitize' && draftTruncated;
      const redactionDowngraded = this.mode === 'sanitize' && hasRedactionPlaceholder(draftReply);
      const willRewrite =
        this.mode === 'sanitize' &&
        payload.alreadyStreamed !== true &&
        !structuredDowngraded &&
        !truncatedDowngraded &&
        !redactionDowngraded;

      let draftVerdict: PremiseDraftVerdict;
      try {
        draftVerdict = await this.draftEvaluator({
          userMessage,
          draftReply: boundedDraft,
          claimVerdict,
          rewrite: willRewrite,
          ...(effectiveMemory ? { memoryContext: effectiveMemory } : {}),
          ...(effectiveRag ? { ragContext: effectiveRag } : {}),
          ...(effectiveHistory && effectiveHistory.length > 0 ? { recentHistory: effectiveHistory } : {}),
          ...(fallbackEvidence ? { fallbackEvidence } : {}),
          ...(personaContext ? { personaContext } : {}),
          ...(signal ? { signal } : {}),
          context,
        });
      } catch {
        return this.handleStageBError(claimVerdict);
      }

      if (!isValidDraftVerdict(draftVerdict)) {
        return this.handleStageBError(claimVerdict);
      }

      return this.buildFinalOutcome({
        userMessage,
        finalChunk,
        draftReply,
        draftTruncated,
        payloadStructured: payload.structured,
        alreadyStreamed: payload.alreadyStreamed,
        microBufferExceeded: payload.microBufferExceeded,
        kind: claimVerdict.kind,
        hasFalsePremise: claimVerdict.hasFalsePremise,
        draftIsSycophantic: draftVerdict.draftIsSycophantic,
        confidence: claimVerdict.confidence,
        draftConfidence: draftVerdict.confidence,
        disputedClaim: claimVerdict.disputedClaim || undefined,
        groundedFact: claimVerdict.groundedFact || undefined,
        contradictingQuote: claimVerdict.contradictingQuote || undefined,
        reason: draftVerdict.reason || claimVerdict.reason || undefined,
        revisedReply: draftVerdict.revisedReply,
        ungroundedConflictDowngraded,
        absentRefutedByFallbackLookup,
      });
    } finally {
      cleanup();
    }
  }
}

/** Package a {@link PremiseContradictionGuardrail} as an extension pack for `extensionManifest.packs`. */
export function createPremiseContradictionPack(guard: PremiseContradictionGuardrail): ExtensionPack {
  return {
    name: `premise-contradiction:${guard.id}`,
    descriptors: [{ id: guard.id, kind: EXTENSION_KIND_GUARDRAIL, payload: guard }],
  };
}

export {
  createPremiseGuard,
  verifyPremise,
  type PremiseCheckAction,
  type PremiseCheckResult,
  type PremiseCheckTurnInput,
  type PremiseDraftSource,
  type PremiseGuard,
  type PremiseGuardCallTrace,
  type PremiseGuardLlmCallback,
  type PremiseGuardLlmRequest,
  type PremiseGuardLlmResponse,
  type PremiseGuardLlmStage,
  type PremiseGuardLlmUsage,
  type PremiseGuardOptions,
  type PremiseGuardUsage,
  type PremiseHistoryMessage,
  type PremiseInput,
  type PremiseMemoryMessage,
  type PremiseMemoryPlan,
  type PremiseMemoryReplacement,
  type PremisePreflightMemoryPlan,
  type PremisePreflightStatus,
  type PremisePreflightVerdict,
  type PremiseRecordItem,
  type PremiseRecordObject,
  type PremiseRecordResolver,
  type PremiseRecordSource,
  type PremiseRecordValue,
  type PremiseUserMessageFields,
} from '../standalonePremiseGuard';
