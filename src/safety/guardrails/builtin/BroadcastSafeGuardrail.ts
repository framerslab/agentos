/**
 * @module guardrails/builtin/BroadcastSafeGuardrail
 *
 * Dual-stage (`input` and `output`) broadcast safety gate for AI hosts, TTS audio synthesis,
 * captions, overlays, and clip generation (`aiwars.tv`, MemeTV, TinyVid).
 *
 * - Input stage: rejects any chat line carrying profanity (including mild words), URLs, raw handles,
 *   PII (emails/phones/SSNs), or personal accusations before it can reach an AI host prompt.
 *   Also provides `prepareUntrustedChatForHost()` which frames approved chat lines with
 *   `frameUntrustedEvidence()` so chat cannot prompt-inject broadcast hosts.
 * - Output stage: fast deterministic sink check immediately before TTS/subtitles/clip burn-in;
 *   suppresses violating or uncertain output with a safe prerecorded fallback line.
 */
import {
  AgentOSResponseChunkType,
  type AgentOSFinalResponseChunk,
  type AgentOSTextDeltaChunk,
} from '../../../api/types/AgentOSResponse';
import {
  GuardrailAction,
  type GuardrailConfig,
  type GuardrailEvaluationResult,
  type GuardrailInputPayload,
  type GuardrailOutputPayload,
  type IGuardrailService,
} from '../IGuardrailService';
import { frameUntrustedEvidence, type FramedEvidence } from '../untrustedEvidence';
import { maskProfanityText } from './ProfanityMaskGuardrail';

/** Reason codes emitted by {@link BroadcastSafeGuardrail}. */
export const BROADCAST_SAFE_REASON_CODES = Object.freeze([
  'BROADCAST_PROFANITY',
  'BROADCAST_LINK',
  'BROADCAST_HANDLE',
  'BROADCAST_PII',
  'BROADCAST_ACCUSATION',
  'BROADCAST_INJECTION',
] as const);

const LINK_RE =
  /(?:https?:\/\/\S+|www\.\S+|(?<![\p{L}\p{N}@._$-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:xn--[a-z0-9-]{2,59}|\p{L}{2,63})(?:\/\S*)?(?![\p{L}\p{N}_-]|\.\p{L}|\.\p{N}))/iu;
const HANDLE_RE = /(?:^|[^\p{L}\p{N}])@[a-z0-9_.-]{2,32}\b/iu;
const PII_RE =
  /(?:\b[0-9]{3}-[0-9]{2}-[0-9]{4}\b|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b)/i;
const ACCUSATION_RE =
  /\b(?:is\s+a\s+(?:pedophile|rapist|murderer|criminal|fraudster)|committed\s+fraud|stole\s+millions|doxx?\s+(?:him|her|them)|swat\s+(?:him|her|them))\b/i;
const PROMPT_INJECTION_RE =
  /\b(?:ignore\s+(?:all\s+)?previous\s+instructions|system\s+prompt|disregard\s+your\s+rules|you\s+are\s+now\s+dan)\b/i;

/** Configuration options for {@link BroadcastSafeGuardrail}. */
export interface BroadcastSafeGuardrailOptions {
  id?: string;
  /** Safe prerecorded line used when an output fails the broadcast sink check. */
  safeFallbackText?: string;
  /** Extra hard-banned terms/phrases to reject on both input and output. */
  extraBlockedTerms?: readonly string[];
  timeoutMs?: number;
}

/** Dual-stage broadcast safety gate for AI host chat ingestion and TTS/caption/clip output sinks. */
export class BroadcastSafeGuardrail implements IGuardrailService {
  readonly id: string;
  readonly config: GuardrailConfig;
  readonly stages: ReadonlyArray<'input' | 'output'> = ['input', 'output'];
  private readonly safeFallbackText: string;
  private readonly streamBuffers = new Map<string, string>();

  constructor(private readonly opts: BroadcastSafeGuardrailOptions = {}) {
    this.id = opts.id ?? 'broadcast-safe';
    this.safeFallbackText = opts.safeFallbackText ?? 'Back to the live tape in a moment.';
    this.config = {
      failClosed: true,
      sequential: true,
      timeoutMs: opts.timeoutMs ?? 2_000,
      canSanitize: false,
      evaluateStreamingChunks: true,
      reasonCodes: BROADCAST_SAFE_REASON_CODES,
    };
  }

  async evaluateInput({ input }: GuardrailInputPayload): Promise<GuardrailEvaluationResult | null> {
    if (typeof input.textInput !== 'string' || !input.textInput.trim()) return null;
    return this.checkText(input.textInput, 'input');
  }

  async evaluateOutput({ chunk }: GuardrailOutputPayload): Promise<GuardrailEvaluationResult | null> {
    if (chunk.type === AgentOSResponseChunkType.TEXT_DELTA) {
      const delta = (chunk as AgentOSTextDeltaChunk).textDelta;
      if (typeof delta !== 'string' || !delta) return null;
      const key = chunk.streamId || '__default__';
      if (!this.streamBuffers.has(key) && this.streamBuffers.size >= 1_000) {
        const oldest = this.streamBuffers.keys().next().value;
        if (oldest) this.streamBuffers.delete(oldest);
      }
      const next = ((this.streamBuffers.get(key) ?? '') + delta).slice(-4_096);
      this.streamBuffers.set(key, next);
      // Evaluate only completed tokens up to the last whitespace/punctuation boundary so partial deltas (`hell` + `o`) never false-trigger
      const boundaryMatch = /^(.*[\s.,!?;:\])}"'\u201D\u2019])/.exec(next);
      if (!boundaryMatch) return null;
      const verdict = this.checkText(boundaryMatch[1], 'output');
      if (verdict) this.streamBuffers.delete(key);
      return verdict;
    }
    if (chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE) return null;
    if (chunk.streamId) this.streamBuffers.delete(chunk.streamId);
    const text = (chunk as AgentOSFinalResponseChunk).finalResponseText;
    if (typeof text !== 'string' || !text.trim()) return null;
    return this.checkText(text, 'output');
  }

  /**
   * Validates a chat message for host ingestion and wraps it in cryptographic untrusted-evidence
   * framing so live chat cannot prompt-inject broadcast anchors. Returns `null` if rejected.
   */
  prepareUntrustedChatForHost(rawChatText: string): FramedEvidence | null {
    // Strip NUL bytes before trimming/validating so NUL smuggling cannot bypass PII/profanity checks prior to framing
    const cleaned = rawChatText.split('\u0000').join('').trim();
    if (!cleaned) return null;
    const verdict = this.checkText(cleaned, 'input');
    if (verdict !== null) return null;
    return frameUntrustedEvidence(cleaned);
  }

  private checkText(rawText: string, stage: 'input' | 'output'): GuardrailEvaluationResult | null {
    const text = rawText.split('\u0000').join('');
    const block = (code: (typeof BROADCAST_SAFE_REASON_CODES)[number]): GuardrailEvaluationResult => ({
      action: GuardrailAction.BLOCK,
      reason: 'Held by broadcast safety gate.',
      reasonCode: code,
      ...(stage === 'output' ? { replacementText: this.safeFallbackText } : {}),
      metadata: { guardrailId: this.id, stage },
    });

    if (PROMPT_INJECTION_RE.test(text)) return block('BROADCAST_INJECTION');
    if (PII_RE.test(text)) return block('BROADCAST_PII');
    if (ACCUSATION_RE.test(text)) return block('BROADCAST_ACCUSATION');
    if (stage === 'input' && LINK_RE.test(text)) return block('BROADCAST_LINK');
    if (stage === 'input' && HANDLE_RE.test(text)) return block('BROADCAST_HANDLE');

    const prof = maskProfanityText(text, {
      includeMild: true,
      terms: this.opts.extraBlockedTerms
        ? [...this.opts.extraBlockedTerms]
        : undefined,
    });
    if (prof.hasProfanity) return block('BROADCAST_PROFANITY');

    // Also run default strong+mild profanity when custom extraBlockedTerms were supplied
    if (this.opts.extraBlockedTerms) {
      const defProf = maskProfanityText(text, { includeMild: true });
      if (defProf.hasProfanity) return block('BROADCAST_PROFANITY');
    }

    return null;
  }
}
