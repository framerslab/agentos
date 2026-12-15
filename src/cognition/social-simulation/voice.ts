/**
 * @fileoverview Prompt boundary & spoken dialogue voice guard:
 * - `translateActorStateToBehavioralCues`: Converts HEXACO + drift trajectory + PAD mood +
 *   hysteresis `SocialRelationshipStage` + 3-tier epistemics (`KNOWS / PRIVATE / RUMORS`)
 *   into a `<= 120`-token plain-English behavioral posture block with ZERO raw floats!
 * - `lintSpokenDialogueVoice`: Carbon Anti-LLM spoken & dialogue voice linter blocking
 *   contrastive `"not X, it's Y"` pivots, triad slogans, polite assistant filler, podcast
 *   throat-clearing, em-dash monologues, unverified 16+ char quotes, persona sentence-word
 *   ceilings, lexical taboos, and uncited allegations adjacent to `realm: 'real'` entities.
 *
 * @module agentos/cognition/social-simulation/voice
 */

import type { SimulationEntityRef } from './kernel.js';
import {
  DEFAULT_HEXACO_VECTOR,
  deriveSpokenWritingPhysics,
  resolveUnlockedBackstoryTier,
  type DyadicPrivateMemory,
  type EpistemicFact,
  type HexacoDriftState,
  type HexacoVector,
  type PadMoodState,
  type ScopedRumor,
  type SocialRelationshipState,
} from './mind.js';

// ============================================================================
// 1. Zero-Number Behavioral Cue Translator (<= 120 Tokens, Zero Raw Floats)
// ============================================================================

export const MAX_POSTURE_CUE_CHARS = 480;

function describeHexacoBehavioralCues(
  hx: HexacoVector,
  drift?: HexacoDriftState | null
): string {
  const cues: string[] = [];
  if (hx.conscientiousness >= 0.72) cues.push('lead with exact figures and primary receipts');
  else if (hx.conscientiousness <= 0.35) cues.push('riff instinctively and resist rigid outlines');

  if (hx.agreeableness <= 0.36) cues.push('challenge soft premises briskly without cushioning');
  else if (hx.agreeableness >= 0.72) cues.push('acknowledge fair counter-points before pivoting');

  if (hx.extraversion >= 0.72) cues.push('claim conversational tempo early');
  else if (hx.extraversion <= 0.36) cues.push('wait for an opening, then land a dry concise cut');

  if (hx.openness >= 0.74) cues.push('connect unexpected cross-domain parallels');

  if (drift) {
    const dAgree = drift.current.agreeableness - drift.authoredBaseline.agreeableness;
    const dEmo = drift.current.emotionality - drift.authoredBaseline.emotionality;
    if (dAgree <= -0.06) cues.push('growing noticeably less patient after recent clashes');
    else if (dAgree >= 0.06) cues.push('warming slightly toward trusted peers lately');
    if (dEmo >= 0.06) cues.push('carrying heightened vigilance from recent pressure');
  }

  return cues.length > 0 ? cues.slice(0, 3).join('; ') : 'steady grounded cadence';
}

function describeBondPosture(
  partnerName: string,
  rel: SocialRelationshipState
): string {
  const stageMap: Record<SocialRelationshipState['stage'], string> = {
    strained: 'strained posture, guarded and ready to counter-punch',
    guarded: 'guarded posture, verifying claims before yielding ground',
    neutral: 'working professional rhythm',
    warm: 'easy camaraderie with earned dry callbacks',
    trusted: 'deep shorthand trust, comfortable trading sharp honest pushback',
  };
  const friction =
    rel.tension >= 62
      ? 'active unresolved friction underneath'
      : rel.tension >= 38
        ? 'competitive edge active'
        : 'low background tension';
  return `With ${partnerName}: ${stageMap[rel.stage]} (${friction}).`;
}

/**
 * Translates continuous internal state (HEXACO, drift, PAD, relationship stage, epistemics,
 * and off-screen life hook) into a compact `<= 120`-token plain-English behavioral posture block.
 * Never emits raw numeric trait scores or float coordinates into prompt text.
 */
export function translateActorStateToBehavioralCues(input: {
  actorName: string;
  partnerName?: string;
  hexaco?: Partial<HexacoVector>;
  drift?: HexacoDriftState | null;
  mood?: Pick<PadMoodState, 'pleasure' | 'arousal' | 'dominance'>;
  relationship?: SocialRelationshipState | null;
  stressLevel?: number;
  offScreenHook?: string | null;
  knowsFacts?: ReadonlyArray<EpistemicFact>;
  privateMemories?: ReadonlyArray<DyadicPrivateMemory>;
  rumors?: ReadonlyArray<ScopedRumor>;
  maxChars?: number;
}): string {
  const maxChars = Math.max(180, Math.min(900, input.maxChars ?? MAX_POSTURE_CUE_CHARS));
  const hx: HexacoVector = { ...DEFAULT_HEXACO_VECTOR, ...input.hexaco };
  const mood = input.mood ?? { pleasure: 0.1, arousal: 0, dominance: 0.05 };
  const physics = deriveSpokenWritingPhysics(mood);

  const parts: string[] = [
    `${input.actorName} posture: ${physics.region} mood (${physics.preferredDelivery} delivery, keep turns tight): ${describeHexacoBehavioralCues(hx, input.drift)}.`,
  ];

  if (input.partnerName && input.relationship) {
    parts.push(describeBondPosture(input.partnerName, input.relationship));
  }

  if (input.offScreenHook) {
    parts.push(`Off-clock carry-over: ${input.offScreenHook.trim().replace(/\.$/, '')}.`);
  }

  if (input.knowsFacts && input.knowsFacts.length > 0) {
    parts.push(`Verified canon: ${input.knowsFacts[0].claim}`);
  }

  if (input.relationship && input.privateMemories && input.privateMemories.length > 0) {
    const unlock = resolveUnlockedBackstoryTier({
      relationshipStage: input.relationship.stage,
      stressLevel: input.stressLevel,
      arousal: mood.arousal,
    });
    if (unlock.tier >= 2) {
      parts.push(`Shared private memory (hint subtly, do not exposition-dump): ${input.privateMemories[0].note}`);
    }
  }

  if (input.rumors && input.rumors.length > 0) {
    parts.push(
      `Unverified backstage hearsay (may be false, never state as verified fact): ${input.rumors[0].claim}`
    );
  }

  const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
  // Strip any accidental decimal float patterns (`0.75`) so zero raw trait floats ever cross the boundary
  const floatFree = joined.replace(/\b0\.\d{2,}\b/g, '').replace(/\s{2,}/g, ' ').trim();
  if (floatFree.length <= maxChars) return floatFree;
  return `${floatFree.slice(0, maxChars - 1).trimEnd()}.`;
}

// ============================================================================
// 2. Carbon Anti-LLM Spoken & Dialogue Voice Linter + Real-Entity Allegation Gate
// ============================================================================

const CONTRASTIVE_REVEAL_RX =
  /\b(?:it(?:'s|\s+is)\s+not\s+(?:just\s+)?[^.,;!?]{2,45},\s*it(?:'s|\s+is)\s+|this\s+isn't\s+about\s+[^.,;!?]{2,45},\s*it(?:'s|\s+is)\s+about\s+|less\s+like\s+[^.,;!?]{2,35}\s+and\s+more\s+like\s+)/i;

const TRIAD_SLOGAN_RX =
  /\bno\s+[a-z0-9-]{2,20}[.,;]\s*no\s+[a-z0-9-]{2,20}[.,;]\s*(?:no\s+[a-z0-9-]{2,20}|just\s+)/i;

const BANNED_SPOKEN_CLICHES: ReadonlyArray<RegExp> = [
  /\blet(?:'s|\s+us)\s+(?:dive\s+(?:right\s+)?in|unpack(?:\s+this|\s+that)?)\b/i,
  /\bbuckle\s+up\b/i,
  /\bat\s+the\s+end\s+of\s+the\s+day\b/i,
  /\bmake\s+no\s+mistake\b/i,
  /\bhere(?:'s|\s+is)\s+the\s+kicker\b/i,
  /\bquiet\s+part\s+out\s+loud\b/i,
  /\bwild\s+ride\b/i,
  /\bgame[- ]changer\b/i,
  /\bparadigm\s+shift\b/i,
  /\bdouble[- ]edged\s+sword\b/i,
  /\bin\s+today(?:'s)?\s+(?:fast[- ]paced|ever[- ]evolving)\b/i,
  /\bin\s+the\s+ever[- ]evolving\s+landscape\b/i,
  /\bonly\s+time\s+will\s+tell\b/i,
];

const POLITE_ASSISTANT_AGREEMENT_RX =
  /^(?:that(?:'s|\s+is)\s+(?:such\s+)?a\s+(?:great|fantastic|wonderful|brilliant)\s+point|you\s+(?:totally\s+|completely\s+)?nailed\s+it|couldn't\s+agree\s+more|spot\s+on,\s+[a-z]+)/i;

const ALLEGATION_TERMS_RX =
  /\b(fraud|embezzl(?:ed|ement)|bribe(?:d|ry)?|launder(?:ed|ing)|criminal|ponzi|extort(?:ed|ion)|scam(?:med|mer)?|corrupt(?:ion)?|felon(?:y)?|stole|insider\s+trading)\b/i;

export interface PersonaLexicalFingerprint {
  /** Hard per-sentence word ceiling (e.g., `12` for clipped tape-readers, `26` for raconteurs). */
  maxWordsPerSentence?: number;
  /** Words or phrases this specific character refuses to utter. */
  lexicalTaboos?: ReadonlyArray<string>;
}

export interface SpokenVoiceLintOptions {
  allowVerifiedQuotes?: boolean;
  fingerprint?: PersonaLexicalFingerprint;
  /** Real-world entities present in the current context; triggers allegation citation gate. */
  realEntitiesInScope?: ReadonlyArray<SimulationEntityRef>;
  /** True only when the claim is backed by a verified primary `KNOWS` `sourceUrl`. */
  hasVerifiedSourceCitation?: boolean;
}

export interface SpokenVoiceLintResult {
  ok: boolean;
  violations: string[];
}

/**
 * Shared spoken & in-character dialogue voice linter across broadcast anchors and game NPCs.
 * Enforces anti-LLM prose discipline, persona lexical fingerprints, and defamation safety
 * around `realm: 'real'` entities.
 */
export function lintSpokenDialogueVoice(
  text: string,
  opts?: SpokenVoiceLintOptions
): SpokenVoiceLintResult {
  const violations: string[] = [];
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, violations: ['empty_line'] };
  }
  if (trimmed.includes('\u2014')) {
    violations.push('em_dash_monologue_pivot');
  }
  if (CONTRASTIVE_REVEAL_RX.test(trimmed)) {
    violations.push('contrastive_not_x_its_y_reveal');
  }
  if (TRIAD_SLOGAN_RX.test(trimmed)) {
    violations.push('triad_no_x_no_y_slogan');
  }
  for (const rx of BANNED_SPOKEN_CLICHES) {
    if (rx.test(trimmed)) {
      violations.push(`llm_cliche:${rx.source.slice(0, 28)}`);
      break;
    }
  }
  if (POLITE_ASSISTANT_AGREEMENT_RX.test(trimmed)) {
    violations.push('polite_assistant_agreement');
  }
  if (
    !opts?.allowVerifiedQuotes &&
    (/["\u201c][^"\u201d]{16,}["\u201d]/.test(trimmed) ||
      /(?:^|[\s(])['\u2018][^'\u2019]{16,}['\u2019](?=[\s.,!?;:)]|$)/.test(trimmed))
  ) {
    violations.push('unverified_long_direct_quote');
  }

  if (opts?.fingerprint?.maxWordsPerSentence && opts.fingerprint.maxWordsPerSentence > 0) {
    const cap = opts.fingerprint.maxWordsPerSentence;
    const sentences = trimmed
      .split(/[.!?]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of sentences) {
      const wc = s.split(/\s+/).filter(Boolean).length;
      if (wc > cap) {
        violations.push(`sentence_exceeds_persona_ceiling:${wc}>${cap}`);
        break;
      }
    }
  }

  if (opts?.fingerprint?.lexicalTaboos) {
    const lower = trimmed.toLowerCase();
    for (const taboo of opts.fingerprint.lexicalTaboos) {
      const cleanTaboo = taboo.trim().toLowerCase();
      if (cleanTaboo.length >= 2 && lower.includes(cleanTaboo)) {
        violations.push(`persona_lexical_taboo:${cleanTaboo}`);
        break;
      }
    }
  }

  if (
    !opts?.hasVerifiedSourceCitation &&
    opts?.realEntitiesInScope &&
    opts.realEntitiesInScope.length > 0 &&
    ALLEGATION_TERMS_RX.test(trimmed)
  ) {
    const lower = trimmed.toLowerCase();
    for (const entity of opts.realEntitiesInScope) {
      if (entity.realm !== 'real') continue;
      const names = [entity.displayName ?? '', entity.id]
        .map((n) => n.trim().toLowerCase())
        .filter((n) => n.length >= 2);
      if (names.some((n) => lower.includes(n))) {
        violations.push(`uncited_allegation_near_real_entity:${entity.id}`);
        break;
      }
    }
  }

  return { ok: violations.length === 0, violations };
}
