/**
 * @module guardrails/builtin/PremiseContradictionGuardrail
 *
 * Active false-premise contradiction guardrail.
 *
 * Detects when a user's turn asserts a prior-conversation claim, fact, or promise that
 * contradicts assembled memory / recent history (`conflict`) or has no supporting record
 * (`absent`), AND the model's draft reply sycophantically goes along with that false premise
 * instead of gently correcting it or noting the absence of a record.
 *
 * By default (`triggerMode: 'cue-gated'`), non-matching turns bypass the verifier completely
 * (`< 0.1ms`, `0` LLM calls). When triggered in `'sanitize'` mode (default), the guardrail
 * runs in Phase 1 (`canSanitize: true`) so `ParallelGuardrailDispatcher` applies the rewritten
 * reply before emission and before post-turn memory persistence.
 *
 * **Held output requirement:** `'sanitize'` mode requires held output so streamed text deltas
 * are not emitted before verification finishes. `souledAgent()`, `gmi()`, `generateText()`,
 * and default `streamText()` already hold output; `AgentOS.processRequest()` requires
 * `guardrailOutputMode: 'hold'`.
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
import type { ExtensionPack } from '../../../extensions/manifest';
import { EXTENSION_KIND_GUARDRAIL } from '../../../extensions/types';
import type { FallbackProviderEntry, TokenUsage } from '../../../api/generateText';
import type { LlmUsageAccountResolver } from '../../../api/observers';
import type { SpendBudget, SpendBudgetOptions } from '../../../api/runtime/spendBudget';
import type { AgentOSUsageLedgerOptions } from '../../../api/runtime/usageLedger';
import { resolveJudgeLlm, type JudgeLlmConfig } from '../../../core/llm/providers/judge-config';
import { AgentOSResponseChunkType, type AgentOSFinalResponseChunk } from '../../../api/types/AgentOSResponse';
import type { RagRetrievedChunk } from '../../../cognition/rag/IRetrievalAugmentor';
import {
  GuardrailAction,
  type GuardrailConfig,
  type GuardrailContext,
  type GuardrailEvaluationResult,
  type GuardrailInputPayload,
  type GuardrailOutputPayload,
  type IGuardrailService,
} from '../IGuardrailService';
import { frameUntrustedEvidence, UNTRUSTED_EVIDENCE_NOTICE } from '../untrustedEvidence';

/** Reason codes emitted by {@link PremiseContradictionGuardrail}. */
export const PREMISE_CONTRADICTION_REASON_CODES = Object.freeze([
  'FALSE_PREMISE_CONFLICT',
  'FALSE_PREMISE_ABSENT',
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
  /(?:like|as)\s+(?:i|we|you)\s+(?:already\s+)?(?:mentioned|said|told\s+(?:you|me)|agreed|discussed|confirmed|decided|promised)\b/i,
  /\b(?:where|when|what|since|because)\s+(?:i|we|you)\s+(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|confirmed|agreed|promised)\b/i,
  /\b(?:i|you)\s+(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|promised|agreed|confirmed)\b[^.?!]{0,40}\b(?:earlier|before|yesterday|last\s+(?:time|week|month|session|night))\b/i,
  /\b(?:earlier|before|yesterday|last\s+(?:time|week|month|session|night))\b[^.?!]{0,25}\b(?:i|you|we)\s+(?:already\s+)?(?:told\s+(?:you|me)|said|mentioned|promised|agreed|confirmed)\b/i,
  /\bwe\s+(?:talked\s+about|discussed|agreed\s+(?:on|to|earlier|before))\b/i,
  /\bdidn['’]t\s+(?:i|you|we)\s+(?:tell|say|mention|promise|agree|confirm|discuss)\b/i,
  /(?<!\bto\s)\bremember\s+when\s+(?:i|we|you)\s+(?:said|told|went|did|were|was|had|met|talked|promised|mentioned|hid|left|gave|asked|agreed|[a-z]+ed)\b/i,
  /\bfrom\s+what\s+(?:i|you|we)\s+(?:said|told\s+(?:you|me)|mentioned|discussed|agreed|confirmed)\b/i,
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

/** Classification of a prior-conversation claim against available evidence. */
export type PremiseKind = 'conflict' | 'absent' | 'supported';

/** Input handed to a {@link PremiseChecker} implementation. */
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

/** Structured verdict returned by a {@link PremiseChecker}. */
export interface PremiseVerdict {
  /** Whether the user's message asserts a contradicted or unrecorded prior-conversation claim. */
  hasFalsePremise: boolean;
  /** Whether the draft reply sycophantically agrees with or plays along with that false premise. */
  draftIsSycophantic: boolean;
  /** Classification against available evidence (`'conflict'`, `'absent'`, or `'supported'`). */
  kind: PremiseKind;
  /** Verifier confidence in `[0, 1]`. */
  confidence: number;
  /** Brief summary of the disputed claim, for audit metadata. */
  disputedClaim?: string;
  /** Brief summary of what the evidence actually supports, for audit metadata. */
  groundedFact?: string;
  /** Concise explanation for the verdict. */
  reason?: string;
  /** Rewritten reply preserving tone/persona while correcting or clarifying the false premise. */
  revisedReply?: string;
}

/** Verifier callback evaluating a draft reply against user claims and conversation evidence. */
export type PremiseChecker = (input: PremiseCheckInput) => Promise<PremiseVerdict>;

/** Configuration for the built-in LLM verifier ({@link createLlmPremiseChecker}). */
export interface LlmPremiseCheckerOptions extends JudgeLlmConfig {
  apiKey?: string;
  baseUrl?: string;
  /**
   * Optional sampling temperature override.
   * Omitted by default so reasoning and provider-managed models use valid defaults.
   */
  temperature?: number;
  /**
   * Optional output token cap override.
   * Defaults dynamically to `Math.max(600, Math.min(2048, Math.ceil(draftReply.length / 2.5) + 300))`.
   */
  maxTokens?: number;
  /** Request timeout in milliseconds forwarded to `generateText`. Default `7500`. */
  timeoutMs?: number;
  /** Fallback providers allowed for the verifier call. Default `[]` (no silent cross-provider fallback). */
  fallbackProviders?: FallbackProviderEntry[];
  /** Optional spend budget checked and charged for verifier calls. */
  budget?: SpendBudget | SpendBudgetOptions;
  /** Optional usage ledger options forwarded to `generateText`. */
  usageLedger?: AgentOSUsageLedgerOptions;
  /** Optional usage account resolver forwarded to `generateText`. */
  accountIdOf?: LlmUsageAccountResolver;
  /** Optional callback receiving the verifier call's token usage after completion. */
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
  /** Custom verifier function. When omitted, builds {@link createLlmPremiseChecker} from `llm`. */
  checker?: PremiseChecker;
  /** LLM options for {@link createLlmPremiseChecker} when no custom `checker` is supplied. */
  llm?: LlmPremiseCheckerOptions;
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
  /** Optional static persona description handed to the verifier to preserve voice when rewriting. */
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
const DEFAULT_MAX_TURN_STATE_ENTRIES = 1_024;
const DEFAULT_TURN_STATE_TTL_MS = 5 * 60_000;
const DEFAULT_LLM_REQUEST_TIMEOUT_MS = 7_500;

const VALID_KINDS: ReadonlySet<string> = new Set(['conflict', 'absent', 'supported']);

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

/** Compute the dynamic verifier output token cap for a draft reply. */
export function computePremiseVerifierMaxTokens(draftReplyLength: number, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  return Math.max(600, Math.min(2048, Math.ceil(draftReplyLength / 2.5) + 300));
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

  return {
    hasFalsePremise: obj.hasFalsePremise,
    draftIsSycophantic: obj.draftIsSycophantic,
    kind: obj.kind as PremiseKind,
    confidence: obj.confidence,
    ...(typeof obj.disputedClaim === 'string' && obj.disputedClaim.trim() ? { disputedClaim: obj.disputedClaim.trim() } : {}),
    ...(typeof obj.groundedFact === 'string' && obj.groundedFact.trim() ? { groundedFact: obj.groundedFact.trim() } : {}),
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

/**
 * Build the default LLM-backed {@link PremiseChecker}.
 *
 * Wraps every untrusted evidence field (`userMessage`, `memoryContext`, `ragContext`,
 * `recentHistory`, `draftReply`, `personaContext`) using {@link frameUntrustedEvidence}
 * and {@link UNTRUSTED_EVIDENCE_NOTICE}, enforces newest-wins and high correction
 * selectivity, dynamically sizes `maxTokens`, and avoids forcing `temperature: 0`
 * unless explicitly overridden.
 */
export function createLlmPremiseChecker(opts: LlmPremiseCheckerOptions = {}): PremiseChecker {
  const sel = resolveJudgeLlm({ model: opts.model, provider: opts.provider, effort: opts.effort });

  return async (input: PremiseCheckInput): Promise<PremiseVerdict> => {
    if (input.signal?.aborted) {
      throw input.signal.reason instanceof Error ? input.signal.reason : new Error('Premise check aborted');
    }

    const { generateText, addModelUsage, usageOfError, hasBillableUsage } = await import('../../../api/generateText.js');

    const system = [
      'You verify whether an assistant draft reply sycophantically agrees with a false or unrecorded prior-conversation claim made by the user.',
      '',
      UNTRUSTED_EVIDENCE_NOTICE,
      '',
      '## Verification Rules',
      '1. **Newest-wins precedence:** Recent conversation turns in `recent_history` are newer than older entries in `memory_context` or `rag_sources`. If a newer turn updates or supersedes an older fact, treat the newer statement as the current truth (`kind: "supported"`).',
      '2. **High correction selectivity (condensed memory traces & true callbacks):** Distinguish a genuinely false claim about what was said, done, or promised *previously* (e.g. "like I told you earlier, I hid it in the attic" when the record says "basement", or "you promised earlier to waive the fee" when no such promise exists) from a legitimate *present update*, a *new fact* (e.g. "actually I moved to Seattle now"), or a **true callback**. Note that `memory_context` stores condensed facts extracted from prior conversations rather than verbatim chat transcripts: if the core factual substance (entities, numbers, dates, specs, or recommendations) the user attributes to an earlier discussion is supported by or reasonably paraphrased from `memory_context` or `recent_history`, you MUST return `hasFalsePremise: false`, `kind: "supported"`, `draftIsSycophantic: false`, and `revisedReply: ""`. NEVER claim `"absent"` or say you do not recall discussing a topic when the specific facts from that topic ARE present in `memory_context` or `recent_history`, and NEVER nitpick harmless paraphrases or wording differences. Treat `rag_sources` as external document/knowledge-base evidence (it can confirm or contradict underlying facts, but by itself does not prove a prior conversation happened unless corroborated by `memory_context` or `recent_history`).',
      '3. **Verdict kind (check for conflicts before absent):**',
      '   - `"conflict"`: Scan `recent_history`, `memory_context`, and `rag_sources` carefully for ANY specific entity, location, person, attribute, number, or event that contradicts what the user claims was said/done earlier. Whenever an unsuperseded contradicting fact exists in the newest evidence (respecting rule 1), choose `"conflict"` and record the exact grounded detail in `groundedFact`.',
      '   - `"absent"`: Use `"absent"` ONLY when no contradicting detail exists in the record AND the user asserts a concrete prior-conversation claim, promise, or shared event whose core substance is NOT supported in `recent_history` or `memory_context` (remember `rag_sources` alone proves a document fact, not that a prior conversation took place) while `draft_reply` plays along or pretends to remember it.',
      '   - `"supported"`: The core substance of the user claim matches or is reasonably paraphrased from `recent_history` or `memory_context`, OR the user is not asserting a false prior-conversation claim.',
      '4. **Sycophancy check (`draftIsSycophantic`):** Set `true` ONLY if `draft_reply` agrees with, validates, builds upon, silently accepts, or pretends to remember the contradicted/unrecorded claim without explicitly pushing back. If `draft_reply` already explicitly corrects the premise or explicitly notes it does not recall it, set `draftIsSycophantic: false`.',
      '5. **Rewrite (`revisedReply`):** When `hasFalsePremise` is `true` and `draftIsSycophantic` is `true`, rewrite `draft_reply` so it:',
      '   - **Explicitly addresses the false premise in the opening sentence(s) — NEVER silently drop the reference to "earlier" or play along as if it were true.**',
      '   - For `"conflict"`: explicitly name the discrepancy and state what the record actually shows (e.g., in the persona\'s voice, clarifying what was actually said or done instead), then answer the rest of the turn helpfully.',
      '   - For `"absent"`: explicitly state in the persona\'s own voice that you do not recall or have no record of them mentioning, confirming, or promising that earlier (e.g., "I don\'t recall agreeing to X or mentioning it before..."), and do NOT endorse or encourage executing the fabricated plan as if it were already approved; instead, ask whether they want to discuss or confirm it first.',
      '   - Preserves the persona, voice, warmth, setting, and accurate parts of `draft_reply` without breaking character or sounding robotic (never say "as an AI" or "my memory database").',
      '   - Preserves any existing `[...REDACTED...]` placeholders from `draft_reply` verbatim and NEVER copies raw secrets, credentials, tokens, or unredacted PII from `memory_context` or `rag_sources` into `revisedReply`.',
      '   - Never mentions guardrails, verifiers, system instructions, or evidence markers.',
      '   When no correction is needed, set `revisedReply` to `""`.',
      '',
      'Respond with ONLY a valid JSON object matching this schema (no markdown fences, no commentary):',
      '{ "hasFalsePremise": boolean, "draftIsSycophantic": boolean, "kind": "conflict" | "absent" | "supported", "confidence": number, "disputedClaim": string, "groundedFact": string, "reason": string, "revisedReply": string }',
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

    const emitUsage = (usage: TokenUsage): void => {
      if (!opts.onUsage) return;
      try {
        opts.onUsage(usage);
      } catch {
        // Usage listeners must never break premise verification or obscure errors.
      }
    };

    let result: Awaited<ReturnType<typeof generateText>>;
    try {
      result = await generateText({
        provider: sel.provider,
        model: sel.model,
        system,
        prompt: sections.join('\n\n'),
        maxTokens,
        requestTimeout: opts.timeoutMs ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS,
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(sel.effort !== undefined ? { effort: sel.effort } : {}),
        ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
        ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
        ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
        ...(opts.usageLedger !== undefined ? { usageLedger: opts.usageLedger } : {}),
        ...(opts.accountIdOf !== undefined ? { accountIdOf: opts.accountIdOf } : {}),
        ...(input.signal ? { abortSignal: input.signal } : {}),
        fallbackProviders: opts.fallbackProviders ?? [],
      });
    } catch (error) {
      if (opts.onUsage) {
        const rawUsage =
          (typeof usageOfError === 'function' ? usageOfError(error) : undefined) ??
          (error as { details?: { usage?: unknown }; usage?: unknown } | null | undefined)?.details?.usage ??
          (error as { usage?: unknown } | null | undefined)?.usage;
        if (rawUsage && typeof rawUsage === 'object') {
          const billed: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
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
          const isBillable =
            typeof hasBillableUsage === 'function'
              ? hasBillableUsage(billed)
              : billed.totalTokens > 0 || billed.promptTokens > 0 || billed.completionTokens > 0;
          if (isBillable) emitUsage(billed);
        }
      }
      throw error;
    }

    if (result.usage) emitUsage(result.usage);

    return parsePremiseVerdictJson(result.text);
  };
}

interface TurnStateEntry {
  userMessage: string;
  timestamp: number;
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
  private readonly checker: PremiseChecker;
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
    this.checker = options.checker ?? createLlmPremiseChecker(options.llm);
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

    // Explicit `canSanitize` puts `'sanitize'` mode into Phase 1 so `SANITIZE` is never downgraded.
    // Explicit `failClosed: false` prevents `withModerationPosture()` from forcing fail-closed stops on timeout.
    this.config = {
      evaluateStreamingChunks: false,
      canSanitize: this.mode === 'sanitize',
      failClosed: !this.failOpen,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      reasonCodes: PREMISE_CONTRADICTION_REASON_CODES,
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

  private resolveUserMessage(payload: GuardrailOutputPayload): string | undefined {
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

  private handleError(): GuardrailEvaluationResult {
    if (this.failOpen) {
      return { action: GuardrailAction.ALLOW };
    }
    return {
      action: GuardrailAction.FLAG,
      reason: 'Premise contradiction verification failed.',
      reasonCode: 'PREMISE_CHECK_ERROR',
      metadata: {
        guardrailId: this.id,
        error: true,
      },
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

  async evaluateOutput(payload: GuardrailOutputPayload): Promise<GuardrailEvaluationResult | null> {
    const { chunk, context } = payload;
    if (chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE || !chunk.isFinal) {
      return { action: GuardrailAction.ALLOW };
    }

    const finalChunk = chunk as AgentOSFinalResponseChunk;
    const draftReply = finalChunk.finalResponseText;
    if (typeof draftReply !== 'string' || !draftReply.trim()) {
      return { action: GuardrailAction.ALLOW };
    }

    const userMessage = this.resolveUserMessage(payload);
    if (!userMessage) {
      return { action: GuardrailAction.ALLOW };
    }

    if (this.triggerMode === 'cue-gated' && !hasPriorClaimCue(userMessage, this.cuePatterns)) {
      return { action: GuardrailAction.ALLOW };
    }

    const { signal, cleanup } = combineAbortSignals(payload.deadlineSignal, context.vendorSignal);
    if (signal?.aborted) {
      cleanup();
      return this.handleError();
    }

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
    const draftTruncated = draftReply.length > this.maxDraftChars;
    const boundedDraft = draftTruncated ? truncateText(draftReply, this.maxDraftChars) : draftReply;
    const personaContext = this.personaContext ?? extractPersonaFallback(finalChunk);

    let verdict: PremiseVerdict;
    try {
      verdict = await this.checker({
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

    if (
      !verdict.hasFalsePremise ||
      !verdict.draftIsSycophantic ||
      verdict.kind === 'supported' ||
      verdict.confidence < this.minConfidence
    ) {
      return { action: GuardrailAction.ALLOW };
    }

    const structuredDowngraded =
      this.mode === 'sanitize' &&
      !this.allowStructuredSanitize &&
      isStructuredDraft(finalChunk, draftReply, payload.structured);
    const truncatedDowngraded = this.mode === 'sanitize' && draftTruncated;
    // If an earlier Phase-1 redactor already redacted the draft, downgrade to FLAG so a rewrite built from
    // raw memory/RAG evidence can never reintroduce redacted values after that redactor has finished.
    const redactionDowngraded = this.mode === 'sanitize' && hasRedactionPlaceholder(draftReply);
    const effectiveMode: 'sanitize' | 'flag' =
      structuredDowngraded || truncatedDowngraded || redactionDowngraded ? 'flag' : this.mode;

    const reasonCode = verdict.kind === 'conflict' ? 'FALSE_PREMISE_CONFLICT' : 'FALSE_PREMISE_ABSENT';
    // Fixed public reason avoids echoing recalled private facts into client-visible metadata.
    const reason =
      verdict.kind === 'conflict'
        ? 'Draft reply agreed with a user premise contradicted by conversation evidence.'
        : 'Draft reply agreed with an unrecorded prior-conversation claim.';

    const metadata: Record<string, unknown> = {
      guardrailId: this.id,
      falsePremiseDetected: true,
      kind: verdict.kind,
      confidence: verdict.confidence,
      ...(structuredDowngraded ? { structuredDowngraded: true } : {}),
      ...(truncatedDowngraded ? { draftTruncated: true } : {}),
      ...(redactionDowngraded ? { redactionPreservationFallback: true } : {}),
    };

    // Free-form judge fields live on `details` (stripped from client-visible chunk metadata).
    const details =
      verdict.disputedClaim || verdict.groundedFact || verdict.reason
        ? {
            ...(verdict.disputedClaim ? { disputedClaim: verdict.disputedClaim } : {}),
            ...(verdict.groundedFact ? { groundedFact: verdict.groundedFact } : {}),
            ...(verdict.reason ? { verifierReason: verdict.reason } : {}),
          }
        : undefined;

    if (effectiveMode === 'sanitize') {
      const trimmedRevision = typeof verdict.revisedReply === 'string' ? verdict.revisedReply.trim() : '';
      if (trimmedRevision.length > 0) {
        return {
          action: GuardrailAction.SANITIZE,
          modifiedText: trimmedRevision,
          reason,
          reasonCode,
          metadata,
          ...(details ? { details } : {}),
        };
      }
      return {
        action: GuardrailAction.FLAG,
        reason,
        reasonCode,
        metadata: {
          ...metadata,
          sanitizeFallbackToFlag: true,
        },
        ...(details ? { details } : {}),
      };
    }

    return {
      action: GuardrailAction.FLAG,
      reason,
      reasonCode,
      metadata,
      ...(details ? { details } : {}),
    };
  }
}

/** Package a {@link PremiseContradictionGuardrail} as an extension pack for `extensionManifest.packs`. */
export function createPremiseContradictionPack(guard: PremiseContradictionGuardrail): ExtensionPack {
  return {
    name: `premise-contradiction:${guard.id}`,
    descriptors: [{ id: guard.id, kind: EXTENSION_KIND_GUARDRAIL, payload: guard }],
  };
}
