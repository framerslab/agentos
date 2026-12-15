/**
 * @fileoverview Prompt boundary & spoken dialogue voice guard:
 * - `translateActorStateToBehavioralCues`: Converts HEXACO + drift trajectory + PAD mood +
 *   hysteresis `SocialRelationshipStage` + 3-tier epistemics (`KNOWS / PRIVATE / RUMORS`)
 *   into a `<= 120`-token plain-English behavioral posture block with ZERO raw trait floats!
 * - `lintSpokenDialogueVoice`: Carbon Anti-LLM spoken & dialogue voice linter blocking
 *   contrastive `"not X, it's Y"` pivots, triad slogans, polite assistant filler, podcast
 *   throat-clearing, em-dash monologues, unverified 16+ char quotes, persona sentence-word
 *   ceilings, lexical taboos, and uncited allegations adjacent to `realm: 'real'` entities.
 *
 * @module agentos/cognition/social-simulation/voice
 */

import { clampNumber, type SimulationClock, type SimulationEntityRef } from './kernel.js';
import {
  DEFAULT_HEXACO_VECTOR,
  SOCIAL_RELATIONSHIP_STAGE_RANK,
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
export const MAX_POSTURE_CUE_TOKENS = 120;

/**
 * Conservative browser-safe BPE upper-bound token estimator: counts Latin/digit runs,
 * standalone punctuation symbols, and non-ASCII/CJK characters individually so dense
 * multilingual or symbol-heavy strings cannot exceed `maxTokens`.
 */
export function estimateConservativeTokenCount(text: string): number {
  if (!text) return 0;
  const matches = text.match(/[A-Za-z0-9]+(?:'[A-Za-z0-9]+)?|[^\sA-Za-z0-9]/gu);
  if (!matches) return 0;
  let tokens = 0;
  for (const tok of matches) {
    tokens += tok.length > 6 ? Math.ceil(tok.length / 4) : 1;
  }
  return tokens;
}

function truncateToTokenAndCharBudget(
  text: string,
  maxChars: number,
  maxTokens: number,
  estimateTokens: (s: string) => number
): string {
  const candidate = text.length <= maxChars ? text : `${text.slice(0, maxChars - 1).trimEnd()}.`;
  if (estimateTokens(candidate) <= maxTokens) return candidate;

  let lo = 1;
  let hi = candidate.length;
  let best = `${candidate.slice(0, 1).trimEnd()}.`;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const probe = `${candidate.slice(0, mid).trimEnd()}.`;
    if (probe.length <= maxChars && estimateTokens(probe) <= maxTokens) {
      best = probe;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function extractCompactSourceHost(sourceUrl?: string): string | null {
  if (!sourceUrl) return null;
  const host = sourceUrl
    .trim()
    .replace(/^https?:\/\/(?:www\.)?/i, '')
    .split(/[/?#]/)[0]
    ?.trim();
  return host || null;
}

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
 *
 * Security & Epistemic Guarantees:
 * - Never emits internal HEXACO/PAD float coordinates, while preserving real numeric data inside
 *   verified `knowsFacts`, `offScreenHook`, `privateMemories`, and `rumors`.
 * - `privateMemories` render ONLY when `actorId`, `partnerId`, and `clock` are provided, matching
 *   an unexpired note belonging to the exact `{actorId, partnerId}` dyad whose `revealStage`
 *   is reached (acute `stressLevel >= 78` + `arousal >= 0.55` may relax `revealStage`, never
 *   dyad identity or expiration).
 * - `rumors` render ONLY when `contextId` and `clock` are provided, matching an unexpired rumor
 *   whose `knownByContextIds` includes `contextId`.
 * - Real-subject `knowsFacts` are labeled `Verified canon` only when `fact.sourceVerified === true`.
 */
export function translateActorStateToBehavioralCues(input: {
  actorName: string;
  actorId?: string;
  partnerName?: string;
  partnerId?: string;
  contextId?: string;
  clock?: SimulationClock;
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
  maxTokens?: number;
  estimateTokens?: (text: string) => number;
}): string {
  const maxChars = clampNumber(input.maxChars ?? MAX_POSTURE_CUE_CHARS, 120, 480);
  const maxTokens = clampNumber(input.maxTokens ?? MAX_POSTURE_CUE_TOKENS, 32, MAX_POSTURE_CUE_TOKENS);
  const tokenCounter = input.estimateTokens ?? estimateConservativeTokenCount;

  const hx: HexacoVector = { ...DEFAULT_HEXACO_VECTOR, ...input.hexaco };
  const mood = input.mood ?? { pleasure: 0.1, arousal: 0, dominance: 0.05 };
  const physics = deriveSpokenWritingPhysics(mood);

  const synthesizedParts: string[] = [
    `${input.actorName} posture: ${physics.region} mood (${physics.preferredDelivery} delivery, keep turns tight): ${describeHexacoBehavioralCues(hx, input.drift)}.`,
  ];

  if (input.partnerName && input.relationship) {
    synthesizedParts.push(describeBondPosture(input.partnerName, input.relationship));
  }

  // Scrub accidental raw trait decimals strictly from synthesized posture templates, preserving real decimals in facts/hooks
  const cleanPosturePrefix = synthesizedParts
    .join(' ')
    .replace(/\b0\.\d{2,}\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const parts: string[] = [cleanPosturePrefix];

  if (input.offScreenHook) {
    parts.push(`Off-clock carry-over: ${input.offScreenHook.trim().replace(/\.$/, '')}.`);
  }

  if (input.knowsFacts && input.knowsFacts.length > 0) {
    const fact = input.knowsFacts[input.knowsFacts.length - 1];
    const isRealUnverified =
      fact.subject !== undefined &&
      fact.subject.realm !== 'fictional' &&
      fact.subject.realm !== 'cast' &&
      !fact.sourceVerified;
    const srcHost = extractCompactSourceHost(fact.sourceUrl);
    if (isRealUnverified) {
      const srcNote = srcHost ? ` (${srcHost})` : '';
      parts.push(
        `Unverified cited claim${srcNote} (attribute cautiously, do not state as established fact): ${fact.claim}`
      );
    } else {
      const provenance = srcHost ? ` [source: ${srcHost}]` : '';
      parts.push(`Verified canon: ${fact.claim}${provenance}`);
    }
  }

  if (
    input.relationship &&
    input.actorId &&
    input.partnerId &&
    input.clock &&
    input.privateMemories &&
    input.privateMemories.length > 0
  ) {
    const unlock = resolveUnlockedBackstoryTier({
      relationshipStage: input.relationship.stage,
      stressLevel: input.stressLevel,
      arousal: mood.arousal,
    });
    const currentStageRank = SOCIAL_RELATIONSHIP_STAGE_RANK[input.relationship.stage];
    const nowMs = input.clock.nowMs;
    const eligibleMemory = [...input.privateMemories]
      .reverse()
      .find((mem) => {
        if (mem.expiresAtMs !== undefined && mem.expiresAtMs <= nowMs) return false;
        const matchesDyad =
          (mem.participantAId === input.actorId && mem.participantBId === input.partnerId) ||
          (mem.participantAId === input.partnerId && mem.participantBId === input.actorId);
        if (!matchesDyad) return false;
        const requiredRank = SOCIAL_RELATIONSHIP_STAGE_RANK[mem.revealStage];
        return currentStageRank >= requiredRank || unlock.involuntaryStressLeak;
      });
    if (eligibleMemory) {
      parts.push(`Shared private memory (hint subtly): ${eligibleMemory.note}`);
    }
  }

  if (input.contextId && input.clock && input.rumors && input.rumors.length > 0) {
    const nowMs = input.clock.nowMs;
    const eligibleRumor = [...input.rumors]
      .reverse()
      .find((r) => r.expiresAtMs > nowMs && r.knownByContextIds.includes(input.contextId!));
    if (eligibleRumor) {
      parts.push(
        `Unverified backstage hearsay (may be false, never state as verified fact): ${eligibleRumor.claim}`
      );
    }
  }

  const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
  return truncateToTokenAndCharBudget(joined, maxChars, maxTokens, tokenCounter);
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
  /\b(defraud(?:s|ed|ing)?|fraud(?:s|ulent)?|embezzl(?:e|ed|es|ing|ement|er|ers)?|brib(?:e|ed|es|ing|ery)?|launder(?:s|ed|ing)?|criminal(?:s)?|ponzi|extort(?:s|ed|ing|ion)?|scam(?:s|med|ming|mer|mers)?|corrupt(?:s|ed|ion)?|felon(?:s|y|ies)?|stole|stolen|stealing|insider\s+trading)\b/i;

const GENERIC_ENTITY_SUFFIXES = new Set([
  'inc',
  'corp',
  'corporation',
  'company',
  'co',
  'llc',
  'ltd',
  'plc',
  'holdings',
  'group',
  'systems',
  'technologies',
  'partners',
  'capital',
  'the',
  'and',
]);

function escapeRx(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildRealEntityNameMatchers(entity: SimulationEntityRef): RegExp[] {
  const candidates = new Set<string>();
  const rawNames = [entity.displayName ?? '', entity.id];
  for (const raw of rawNames) {
    const clean = raw.trim().toLowerCase();
    if (clean.length >= 2) candidates.add(clean);
  }
  if (entity.displayName) {
    const tokens = entity.displayName
      .trim()
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !GENERIC_ENTITY_SUFFIXES.has(t));
    for (const tok of tokens) {
      candidates.add(tok);
    }
  }
  return Array.from(candidates).map(
    (token) => new RegExp(`(?<![a-z0-9_-])${escapeRx(token)}(?![a-z0-9_-])`, 'i')
  );
}

export interface PersonaLexicalFingerprint {
  /** Hard per-sentence word ceiling (e.g., `12` for clipped tape-readers, `26` for raconteurs). */
  maxWordsPerSentence?: number;
  /** Words or phrases this specific character refuses to utter. */
  lexicalTaboos?: ReadonlyArray<string>;
}

export interface SpokenVoiceLintOptions {
  allowVerifiedQuotes?: boolean;
  fingerprint?: PersonaLexicalFingerprint;
  /** Real-world entities present in the current context; triggers sentence-level allegation citation gate. */
  realEntitiesInScope?: ReadonlyArray<SimulationEntityRef>;
  /**
   * Claim-bound verified sentence excerpts/substrings (`>= 8` chars) substantiated by primary sources.
   * Each sentence making an allegation against a `realm: 'real'` entity is checked individually.
   */
  verifiedSentenceSubstrings?: ReadonlyArray<string>;
  /**
   * Shorthand attestation for single-sentence turns backed by a verified primary `KNOWS` `sourceUrl`.
   * Does not exempt additional uncited sentences in a multi-sentence turn.
   */
  hasVerifiedSourceCitation?: boolean;
}

export interface SpokenVoiceLintResult {
  ok: boolean;
  violations: string[];
}

/**
 * Shared spoken & in-character dialogue voice linter across broadcast anchors and game NPCs.
 * Enforces anti-LLM prose discipline, persona lexical fingerprints, and sentence-level
 * defamation safety around `realm: 'real'` entities.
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

  const sentences = trimmed
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (opts?.fingerprint?.maxWordsPerSentence && opts.fingerprint.maxWordsPerSentence > 0) {
    const cap = opts.fingerprint.maxWordsPerSentence;
    const fineSentences = trimmed
      .split(/[.!?]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of fineSentences) {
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

  if (opts?.realEntitiesInScope && opts.realEntitiesInScope.length > 0) {
    const realEntities = opts.realEntitiesInScope
      .filter((e) => e.realm !== 'fictional' && e.realm !== 'cast')
      .map((entity) => ({ entity, matchers: buildRealEntityNameMatchers(entity) }));
    const verifiedSpans = (opts.verifiedSentenceSubstrings ?? [])
      .map((v) => v.trim().toLowerCase())
      .filter((v) => v.length >= 8);
    const singleSentenceAttested = opts.hasVerifiedSourceCitation === true && sentences.length === 1;

    let flaggedEntityId: string | null = null;
    for (const sentence of sentences) {
      if (!ALLEGATION_TERMS_RX.test(sentence)) continue;
      const sentenceLower = sentence.toLowerCase();
      const sentenceVerified =
        singleSentenceAttested || verifiedSpans.some((span) => sentenceLower.includes(span));
      if (sentenceVerified) continue;

      for (const { entity, matchers } of realEntities) {
        if (matchers.some((rx) => rx.test(sentence))) {
          flaggedEntityId = entity.id;
          break;
        }
      }
      if (flaggedEntityId) break;
    }

    if (flaggedEntityId) {
      violations.push(`uncited_allegation_near_real_entity:${flaggedEntityId}`);
    }
  }

  return { ok: violations.length === 0, violations };
}
