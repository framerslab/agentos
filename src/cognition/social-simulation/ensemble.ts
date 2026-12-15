/**
 * @fileoverview Multi-actor ensemble & audience dynamics:
 * - `scoreEnsembleResponseUrges` (topic relevance, HEXACO extraversion, pair bond,
 *   recency, and direct-address vocative/@mention override)
 * - `resolveAllyChainReactions` (3rd-party social defense / barge-in when an ally is
 *   roasted or challenged, capped at `REACTION_CHAIN_LIMIT = 2`)
 * - Move-typed multi-turn `BanterExchange` grammar validator (`setup -> interrupt |
 *   rebuttal | yes-and | callback -> tag | button`, mandatory friction, pacing asymmetry)
 * - 5-tier `ScalableAudienceAggregator` (`DEAD..FLOOD` hysteresis + `GreetingBucket`
 *   + `AUDIENCE_RX` zero-hallucination guard)
 * - Tension-weighted `DSatur` conflict-graph solver for collision-free voice/role assignment
 *
 * @module agentos/cognition/social-simulation/ensemble
 */

import {
  clampNumber,
  evaluateHysteresisBand,
  hasOwnKey,
  setOwnRecordProperty,
  type HysteresisBandSpec,
  type SimulationClock,
} from './kernel.js';
import {
  DEFAULT_HEXACO_VECTOR,
  type HexacoVector,
  type PadMoodState,
  type SocialInteractionEventKind,
  type SocialRelationshipSignal,
  type SpokenDeliveryStyle,
} from './mind.js';

// ============================================================================
// 1. Multi-Actor ResponseUrgeScorer (with Direct-Address Override)
// ============================================================================

export interface EnsembleActorCandidate {
  actorId: string;
  displayName: string;
  aliases?: ReadonlyArray<string>;
  interests?: ReadonlyArray<string>;
  hexaco?: Partial<HexacoVector>;
  /** Trust `[0..100]` toward the current speaker. */
  trustTowardSpeaker?: number;
  /** Affection/camaraderie `[0..100]` toward the current speaker. */
  affectionTowardSpeaker?: number;
  /** Timestamp (ms) when this actor last spoke. */
  lastSpokeAtMs?: number;
  muted?: boolean;
}

export interface ActorResponseUrgeScore {
  actorId: string;
  urge: number;
  directlyAddressed: boolean;
  components: {
    topicRelevance: number;
    extraversion: number;
    relationship: number;
    recency: number;
    directAddress: number;
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Distinguishes an opening vocative or `@mention` direct address (`"Alice, check that spread"`,
 * `"@alice"`) from a passive mid-sentence mention (`"I agree with Alice's Tuesday note"`).
 * Enforces full handle boundaries (`[a-z0-9_-]`) so `@alex-west` never matches `alex`.
 */
export function detectActorAddressKind(
  stimulusText: string,
  actor: Pick<EnsembleActorCandidate, 'actorId' | 'displayName' | 'aliases'>
): 'direct' | 'mention' | 'none' {
  const text = stimulusText.trim();
  if (!text) return 'none';

  const names = [
    actor.displayName,
    actor.displayName.split(/\s+/)[0] ?? '',
    actor.actorId,
    ...(actor.aliases ?? []),
  ]
    .map((n) => n.trim())
    .filter((n) => n.length >= 2);

  for (const name of names) {
    const escaped = escapeRegExp(name);
    const atMentionRx = new RegExp(`(?:^|\\s)@${escaped}(?![\\p{L}\\p{N}_-])`, 'iu');
    const openingVocativeRx = new RegExp(
      `^(?:hey\\s+|yo\\s+|listen\\s+|wait\\s+)?${escaped}(?![\\p{L}\\p{N}_-])\\s*[,:—?-]`,
      'iu'
    );
    if (atMentionRx.test(text) || openingVocativeRx.test(text)) {
      return 'direct';
    }
  }
  for (const name of names) {
    const escaped = escapeRegExp(name);
    const mentionRx = new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, 'iu');
    if (mentionRx.test(text)) {
      return 'mention';
    }
  }
  return 'none';
}

function computeTopicRelevance(text: string, interests?: ReadonlyArray<string>): number {
  if (!interests || interests.length === 0 || !text.trim()) return 0.35;
  const lower = text.toLowerCase();
  let hits = 0;
  for (const raw of interests) {
    const kw = raw.trim().toLowerCase();
    if (kw.length >= 2 && lower.includes(kw)) {
      hits += 1;
    }
  }
  if (hits === 0) return 0.15;
  return clampNumber(0.4 + hits * 0.25, 0, 1);
}

/**
 * Pure multi-actor response urge scorer (`$0` LLM spend).
 * When one or more actors are directly addressed (`@name` or `"Name, ..."`), unaddressed actors
 * yield (`urge = 0`) so bystanders do not talk over a targeted remark.
 */
export function scoreEnsembleResponseUrges(
  stimulusText: string,
  candidates: ReadonlyArray<EnsembleActorCandidate>,
  clock: SimulationClock,
  opts?: { speakerId?: string; recencyHorizonMs?: number }
): ActorResponseUrgeScore[] {
  const recencyHorizonMs = Math.max(10_000, opts?.recencyHorizonMs ?? 120_000);
  const eligible = candidates.filter(
    (c) => !c.muted && (!opts?.speakerId || c.actorId !== opts.speakerId)
  );

  const addressByActor = new Map<string, 'direct' | 'mention' | 'none'>();
  let anyDirectAddress = false;
  for (const c of eligible) {
    const kind = detectActorAddressKind(stimulusText, c);
    addressByActor.set(c.actorId, kind);
    if (kind === 'direct') anyDirectAddress = true;
  }

  const scored: ActorResponseUrgeScore[] = eligible.map((c) => {
    const addr = addressByActor.get(c.actorId) ?? 'none';
    const topicRelevance = computeTopicRelevance(stimulusText, c.interests);
    const extraversion = clampNumber(
      c.hexaco?.extraversion ?? DEFAULT_HEXACO_VECTOR.extraversion,
      0,
      1
    );
    const trust = clampNumber(c.trustTowardSpeaker ?? 54, 0, 100);
    const affection = clampNumber(c.affectionTowardSpeaker ?? 48, 0, 100);
    const relationship = clampNumber((trust + affection) / 200, 0, 1);
    const elapsedSinceSpoke =
      c.lastSpokeAtMs !== undefined ? Math.max(0, clock.nowMs - c.lastSpokeAtMs) : recencyHorizonMs;
    const recency = clampNumber(elapsedSinceSpoke / recencyHorizonMs, 0, 1);
    const directAddress = addr === 'direct' ? 1 : addr === 'mention' ? 0.65 : 0;

    if (anyDirectAddress && addr !== 'direct') {
      return {
        actorId: c.actorId,
        urge: 0,
        directlyAddressed: false,
        components: { topicRelevance, extraversion, relationship, recency, directAddress: 0 },
      };
    }

    const rawUrge =
      topicRelevance * 0.3 +
      extraversion * 0.2 +
      relationship * 0.2 +
      recency * 0.15 +
      directAddress * 0.15;

    return {
      actorId: c.actorId,
      urge: Number(clampNumber(addr === 'direct' ? Math.max(0.75, rawUrge) : rawUrge, 0, 1).toFixed(4)),
      directlyAddressed: addr === 'direct',
      components: {
        topicRelevance: Number(topicRelevance.toFixed(3)),
        extraversion: Number(extraversion.toFixed(3)),
        relationship: Number(relationship.toFixed(3)),
        recency: Number(recency.toFixed(3)),
        directAddress: Number(directAddress.toFixed(3)),
      },
    };
  });

  return scored.sort((a, b) => b.urge - a.urge);
}

// ============================================================================
// 2. 3rd-Party Ally Social Chain Reactions (Capped at REACTION_CHAIN_LIMIT = 2)
// ============================================================================

/**
 * Maximum number of 3rd-party observer reactions (`defend-ally`, `mediate`, `pile-on`)
 * emitted from a single adversarial beat so group scenes never cascade into unbounded dogpiles.
 */
export const REACTION_CHAIN_LIMIT = 2;

export interface ObserverChainCandidate {
  observerId: string;
  hexaco?: Partial<HexacoVector>;
  /** Observer's affection/camaraderie `[0..100]` toward the target being challenged/roasted. */
  affectionTowardTarget: number;
  /** Observer's trust `[0..100]` toward the instigator. */
  trustTowardInstigator: number;
}

export interface AllyChainReaction {
  observerId: string;
  reactionMove: 'defend-ally' | 'pile-on' | 'mediate';
  urgeBoost: number;
  instigatorTensionDelta: number;
  targetAffectionDelta: number;
  triggersBargeIn: boolean;
}

const ADVERSARIAL_EVENTS: ReadonlySet<SocialInteractionEventKind> = new Set([
  'roast-landed',
  'roast-missed',
  'interrupted',
  'boundary-crossed',
]);

/**
 * Computes 3rd-party ensemble chain reactions when `instigatorId` challenges, roasts,
 * or crosses a boundary against `targetId`. High-affection allies jump in to defend `targetId`!
 */
export function resolveAllyChainReactions(opts: {
  instigatorId: string;
  targetId: string;
  event: SocialInteractionEventKind;
  intensity: number;
  observers: ReadonlyArray<ObserverChainCandidate>;
}): AllyChainReaction[] {
  if (!ADVERSARIAL_EVENTS.has(opts.event)) return [];
  const k = clampNumber(opts.intensity, 0.1, 1);
  const severity = opts.event === 'boundary-crossed' ? 1.35 : opts.event === 'roast-missed' ? 1.1 : 0.85;

  const reactions: AllyChainReaction[] = [];
  for (const obs of opts.observers) {
    if (obs.observerId === opts.instigatorId || obs.observerId === opts.targetId) continue;
    const agreeableness = clampNumber(
      obs.hexaco?.agreeableness ?? DEFAULT_HEXACO_VECTOR.agreeableness,
      0,
      1
    );
    const extraversion = clampNumber(
      obs.hexaco?.extraversion ?? DEFAULT_HEXACO_VECTOR.extraversion,
      0,
      1
    );

    if (obs.affectionTowardTarget >= 62 && obs.trustTowardInstigator <= 58) {
      const urgeBoost = Number(
        clampNumber(
          ((obs.affectionTowardTarget - 50) / 50) * 0.45 * severity * k + extraversion * 0.25,
          0,
          1
        ).toFixed(3)
      );
      if (urgeBoost >= 0.28) {
        reactions.push({
          observerId: obs.observerId,
          reactionMove: agreeableness >= 0.72 && opts.event !== 'boundary-crossed' ? 'mediate' : 'defend-ally',
          urgeBoost,
          instigatorTensionDelta: Number((6 * severity * k).toFixed(2)),
          targetAffectionDelta: Number((3.5 * k).toFixed(2)),
          triggersBargeIn: urgeBoost >= 0.52 || opts.event === 'boundary-crossed',
        });
      }
    } else if (
      obs.affectionTowardTarget <= 32 &&
      obs.trustTowardInstigator >= 65 &&
      agreeableness < 0.45 &&
      opts.event === 'roast-landed'
    ) {
      const urgeBoost = Number(clampNumber(0.25 + extraversion * 0.25 * k, 0, 0.85).toFixed(3));
      reactions.push({
        observerId: obs.observerId,
        reactionMove: 'pile-on',
        urgeBoost,
        instigatorTensionDelta: -1,
        targetAffectionDelta: Number((-2.5 * k).toFixed(2)),
        triggersBargeIn: false,
      });
    }
  }

  return reactions
    .sort((a, b) => b.urgeBoost - a.urgeBoost)
    .slice(0, REACTION_CHAIN_LIMIT);
}

// ============================================================================
// 3. Move-Typed Multi-Turn Banter Grammar Validator (TV + Group Party Chat)
// ============================================================================

export type BanterMoveKind =
  | 'setup'
  | 'interrupt'
  | 'rebuttal'
  | 'yes-and'
  | 'callback'
  | 'tag'
  | 'button';

const MIDDLE_BANTER_MOVES: ReadonlySet<BanterMoveKind> = new Set([
  'interrupt',
  'rebuttal',
  'yes-and',
  'callback',
]);

export type BanterRegisterMode = 'straight' | 'wry' | 'parody';

export interface BanterEvidenceRef {
  kind: 'headline' | 'chat' | 'rumor' | 'callback' | 'fact';
  id: string;
}

export interface MultiTurnBanterTurn {
  speakerId: string;
  move: BanterMoveKind;
  text: string;
  respondsTo: number;
  cutIn: boolean;
  delivery: SpokenDeliveryStyle;
  refs: ReadonlyArray<BanterEvidenceRef>;
}

export interface MultiTurnBanterExchange {
  topicId: string;
  register: BanterRegisterMode;
  turns: ReadonlyArray<MultiTurnBanterTurn>;
  relSignals?: ReadonlyArray<SocialRelationshipSignal>;
  rumorTouch?: { rumorId: string; stance: 'hint' | 'deny' | 'deflect' } | null;
  audienceAck?: { messageId: string; readHandle: boolean } | null;
}

export interface MultiTurnBanterValidationContext {
  allowedSpeakerIds: ReadonlySet<string>;
  audienceTier: AudienceVolumeTier;
  knownRefIds: {
    headline?: ReadonlySet<string>;
    chat?: ReadonlySet<string>;
    rumor?: ReadonlySet<string>;
    callback?: ReadonlySet<string>;
    fact?: ReadonlySet<string>;
  };
  enforcePacingAsymmetry?: boolean;
  customLineValidator?: (text: string) => ReadonlyArray<string>;
}

/** Audience/crowd phrases forbidden whenever the room/stream is in the `DEAD` (`0` unique chatters) tier. */
export const AUDIENCE_HALLUCINATION_RX =
  /\b(chat(?:'s|\s+is|\s+just|\s+says|\s+wants|\s+went)?|chatters?|viewers?\s+(?:are|in\s+chat|saying)|a\s+lot\s+of\s+you|so\s+many\s+of\s+you|you\s+guys\s+in\s+chat|everyone\s+in\s+chat|someone\s+(?:in\s+chat|just\s+said)|folks\s+in\s+the\s+stream)\b/i;

export function validateMultiTurnBanter(
  exchange: MultiTurnBanterExchange,
  ctx: MultiTurnBanterValidationContext
): string[] {
  const errors: string[] = [];
  if (!Array.isArray(exchange.turns) || exchange.turns.length < 3 || exchange.turns.length > 6) {
    errors.push('turn_count_must_be_3_to_6');
    return errors;
  }
  const turns: ReadonlyArray<MultiTurnBanterTurn> = exchange.turns;
  if (turns[0].move !== 'setup') {
    errors.push('must_open_with_setup');
  }
  const finalMove = turns[turns.length - 1].move;
  if (finalMove !== 'tag' && finalMove !== 'button') {
    errors.push('must_close_with_tag_or_button');
  }
  if (!turns.some((t) => t.move === 'interrupt' || t.move === 'rebuttal')) {
    errors.push('missing_interrupt_or_rebuttal_friction');
  }

  let callbackMoves = 0;
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    if (!turn.text || !turn.text.trim()) {
      errors.push(`empty_turn_text_at_${i}`);
    }
    if (!ctx.allowedSpeakerIds.has(turn.speakerId)) {
      errors.push(`unknown_speaker:${turn.speakerId}`);
    }
    if (i > 0 && turn.speakerId === turns[i - 1].speakerId) {
      errors.push(`consecutive_same_speaker_at_${i}`);
    }
    if (i > 0 && i < turns.length - 1 && !MIDDLE_BANTER_MOVES.has(turn.move)) {
      errors.push(`invalid_middle_move_at_${i}:${turn.move}`);
    }
    if (i === 0 && (!Number.isInteger(turn.respondsTo) || turn.respondsTo !== -1)) {
      errors.push('turn_0_respondsTo_must_be_minus_1');
    }
    if (
      i > 0 &&
      (!Number.isInteger(turn.respondsTo) || turn.respondsTo < 0 || turn.respondsTo >= i)
    ) {
      errors.push(`invalid_respondsTo_at_${i}`);
    }
    if (turn.move === 'callback') callbackMoves += 1;

    if (ctx.audienceTier === 'DEAD' && AUDIENCE_HALLUCINATION_RX.test(turn.text)) {
      errors.push(`phantom_audience_mention_in_dead_tier_at_${i}`);
    }
    if (ctx.customLineValidator) {
      for (const v of ctx.customLineValidator(turn.text)) {
        errors.push(`turn_${i}_voice:${v}`);
      }
    }
    for (const ref of turn.refs) {
      const bucket = hasOwnKey(ctx.knownRefIds, ref.kind)
        ? ctx.knownRefIds[ref.kind]
        : undefined;
      if (!bucket || !bucket.has(ref.id)) {
        errors.push(`unverified_ref:${ref.kind}:${ref.id}`);
      }
    }
  }

  if (callbackMoves > 1) {
    errors.push('at_most_one_callback_per_exchange');
  }
  if (exchange.audienceAck) {
    if (ctx.audienceTier === 'DEAD') {
      errors.push('audienceAck_forbidden_in_dead_tier');
    } else if (!ctx.knownRefIds.chat?.has(exchange.audienceAck.messageId)) {
      errors.push(`unverified_audienceAck:${exchange.audienceAck.messageId}`);
    }
  }
  if (exchange.rumorTouch && !ctx.knownRefIds.rumor?.has(exchange.rumorTouch.rumorId)) {
    errors.push(`unverified_rumorTouch:${exchange.rumorTouch.rumorId}`);
  }

  if (ctx.enforcePacingAsymmetry) {
    const wordCounts = turns.map((t) => t.text.trim().split(/\s+/).filter(Boolean).length);
    const minW = Math.min(...wordCounts);
    const maxW = Math.max(...wordCounts);
    if (minW > 9) {
      errors.push(`pacing_uniform_wall_min_words_${minW}`);
    }
    if (minW > 0 && maxW / minW < 1.8) {
      errors.push(`pacing_flat_spread_${(maxW / minW).toFixed(2)}`);
    }
  }

  return errors;
}

// ============================================================================
// 4. 5-Tier Scalable Audience / Multiplayer Room Aggregator (`DEAD..FLOOD`)
// ============================================================================

export type AudienceVolumeTier = 'DEAD' | 'TRICKLE' | 'ACTIVE' | 'BUSY' | 'FLOOD';

export interface AudienceMessageInput {
  id: string;
  authorId: string;
  handle: string;
  text: string;
  timestampMs: number;
  moderatedOk?: boolean;
}

export interface AudienceDigestSnapshot {
  tier: AudienceVolumeTier;
  uniqueAuthors5m: number;
  greetingCount5m: number;
  greetingAction: 'none' | 'single_nod' | 'combined_wave' | 'suppress_roll_call';
  topSubstantivePick: AudienceMessageInput | null;
  /** True when `uniqueAuthors5m === 0` (`tier === 'DEAD'`) while 5-to-10-minute history still exists. */
  hasDormant10mTrail?: boolean;
}

const AUDIENCE_TIER_BANDS: ReadonlyArray<HysteresisBandSpec<AudienceVolumeTier>> = [
  { band: 'DEAD', enterAt: 0, exitBelow: 0 },
  { band: 'TRICKLE', enterAt: 1, exitBelow: 1 },
  { band: 'ACTIVE', enterAt: 4, exitBelow: 3 },
  { band: 'BUSY', enterAt: 31, exitBelow: 24 },
  { band: 'FLOOD', enterAt: 301, exitBelow: 240 },
];

const GREETING_STEMS = new Set([
  'hi',
  'hey',
  'hello',
  'helo',
  'yo',
  'sup',
  'gm',
  'gn',
  'evening',
  'morning',
  'afternoon',
  'howdy',
  'hiya',
  'hola',
  'salut',
]);

const GREETING_TRAILERS = new Set([
  'there',
  'all',
  'everyone',
  'everybody',
  'folks',
  'chat',
  'team',
  'guys',
  'yall',
  'fam',
  'gang',
  'friends',
  'crew',
  'stream',
]);

/**
 * Classifies pure 1-to-3-word greeting waves (`"hi"`, `"hey there"`, `"good morning chat"`,
 * `"hiiii!!!"`) so `summarizeAudienceWindow` can collapse greeting spam into `GreetingBucket`.
 * Preserves Unicode scripts and never classifies questions (`?`), empty/emoji-only messages,
 * or short substantive remarks (`"hey check spreads"`) as greeting-only.
 */
export function isGreetingOnlyMessage(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.includes('?') || trimmed.includes('\uff1f')) {
    return false;
  }
  const normalized = trimmed
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .replace(/(.)\1{2,}/gu, '$1');
  if (!normalized) return false;
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 3) return false;

  if (tokens[0] === 'good' && tokens.length >= 2) {
    if (!['morning', 'afternoon', 'evening', 'night'].includes(tokens[1])) {
      return false;
    }
    return tokens.length === 2 || GREETING_TRAILERS.has(tokens[2]);
  }

  if (!GREETING_STEMS.has(tokens[0])) return false;
  for (let i = 1; i < tokens.length; i += 1) {
    if (!GREETING_TRAILERS.has(tokens[i])) return false;
  }
  return true;
}

function scoreSubstantiveMessage(msg: AudienceMessageInput, topicKeywords?: ReadonlyArray<string>): number {
  const clean = msg.text.trim();
  if (clean.length < 6 || clean.length > 160) return -1;
  if (/https?:\/\/\S+/i.test(clean)) return -1;
  if ((clean.match(/[\p{L}\p{N}]{2,}/gu) ?? []).length < 2) return -1;
  let score = 0.25;
  if (clean.includes('?') || clean.includes('\uff1f')) score += 0.35;
  if (/\d/.test(clean)) score += 0.15;
  if (topicKeywords && topicKeywords.length > 0) {
    const lower = clean.toLowerCase();
    for (const kw of topicKeywords) {
      if (kw.length >= 3 && lower.includes(kw.toLowerCase())) {
        score += 0.25;
        break;
      }
    }
  }
  return clampNumber(score, 0, 1);
}

/**
 * Pure 5-tier crowd/chat aggregator (`0` to `10,000+` concurrent participants)
 * collapsing `"hi"` spam into a `GreetingBucket` and preventing phantom crowd hallucinations.
 * Zero active authors in the 5-minute window always resolves to `'DEAD'`.
 */
export function summarizeAudienceWindow(
  messages: ReadonlyArray<AudienceMessageInput>,
  currentTier: AudienceVolumeTier | undefined,
  clock: SimulationClock,
  opts?: { topicKeywords?: ReadonlyArray<string>; recentlyAckedAuthorIds?: ReadonlySet<string> }
): AudienceDigestSnapshot {
  const cutoff5m = clock.nowMs - 5 * 60_000;
  const cutoff10m = clock.nowMs - 10 * 60_000;

  const recent10m = messages.filter(
    (m) => m.moderatedOk !== false && m.timestampMs >= cutoff10m && m.timestampMs <= clock.nowMs
  );
  const recent5m = recent10m.filter((m) => m.timestampMs >= cutoff5m);

  if (recent5m.length === 0) {
    return {
      tier: 'DEAD',
      uniqueAuthors5m: 0,
      greetingCount5m: 0,
      greetingAction: 'none',
      topSubstantivePick: null,
      hasDormant10mTrail: recent10m.length > 0,
    };
  }

  const uniqueAuthors = new Set(recent5m.map((m) => m.authorId));
  const uniqueAuthors5m = uniqueAuthors.size;
  const tier: AudienceVolumeTier =
    uniqueAuthors5m === 0
      ? 'DEAD'
      : evaluateHysteresisBand(uniqueAuthors5m, currentTier, AUDIENCE_TIER_BANDS);

  let greetingCount5m = 0;
  let bestMsg: AudienceMessageInput | null = null;
  let bestScore = -1;

  for (const m of recent5m) {
    if (isGreetingOnlyMessage(m.text)) {
      greetingCount5m += 1;
      continue;
    }
    if (opts?.recentlyAckedAuthorIds?.has(m.authorId)) continue;
    const sc = scoreSubstantiveMessage(m, opts?.topicKeywords);
    if (sc > bestScore) {
      bestScore = sc;
      bestMsg = m;
    }
  }

  let greetingAction: AudienceDigestSnapshot['greetingAction'] = 'none';
  if (greetingCount5m >= 10) greetingAction = 'suppress_roll_call';
  else if (greetingCount5m >= 3) greetingAction = 'combined_wave';
  else if (greetingCount5m >= 1 && tier === 'TRICKLE') greetingAction = 'single_nod';

  return {
    tier,
    uniqueAuthors5m,
    greetingCount5m,
    greetingAction,
    topSubstantivePick: bestScore > 0 ? bestMsg : null,
    hasDormant10mTrail: false,
  };
}

/**
 * Computes the `[0, 0.95]` probability that an actor acknowledges live audience input on this beat.
 * Multiplies `tierBase` (`DEAD=0, TRICKLE=0.25, ACTIVE=0.55, BUSY=0.65, FLOOD=0.70`) by:
 * - Extraversion factor: `0.5 + extraversion`
 * - Off-topic openness gate: `0.2 + 0.8 * openness` when `isOffTopic` is true
 * - Hard-focus conscientiousness brake: `0.3 * (1 - conscientiousness)` during hard-focus segments
 * - Normalized arousal factor: `0.4 + 0.6 * ((arousal + 1) / 2)`
 */
export function computeAudienceEngagementProbability(opts: {
  tier: AudienceVolumeTier;
  hexaco?: Partial<HexacoVector>;
  mood?: Pick<PadMoodState, 'pleasure' | 'arousal' | 'dominance'>;
  isHardFocusSegment?: boolean;
  isOffTopic?: boolean;
  onCooldown?: boolean;
}): number {
  if (opts.tier === 'DEAD' || opts.onCooldown) return 0;
  const tierBase =
    opts.tier === 'TRICKLE'
      ? 0.25
      : opts.tier === 'ACTIVE'
        ? 0.55
        : opts.tier === 'BUSY'
          ? 0.65
          : 0.7;
  const hx = { ...DEFAULT_HEXACO_VECTOR, ...opts.hexaco };
  const normArousal = clampNumber(((opts.mood?.arousal ?? 0) + 1) * 0.5, 0, 1);
  const p =
    tierBase *
    (0.5 + hx.extraversion) *
    (opts.isOffTopic ? 0.2 + 0.8 * hx.openness : 1) *
    (opts.isHardFocusSegment ? 0.3 * (1 - hx.conscientiousness) : 1) *
    (0.4 + 0.6 * normArousal);
  return Number(clampNumber(p, 0, 0.95).toFixed(3));
}

// ============================================================================
// 5. Tension-Weighted DSatur Conflict-Graph Voice / Role Assignment
// ============================================================================

export interface ConflictGraphColoringOptions {
  /**
   * When `true`, throws an Error if the palette cannot satisfy a zero-collision coloring
   * (e.g., a clique larger than `palette.length`). Defaults to `false` (best-effort minimum
   * edge-weight fallback with optional `onCollision` callback).
   */
  strict?: boolean;
  /** Optional observer invoked whenever an exhausted palette forces a best-effort collision. */
  onCollision?: (collision: {
    actorId: string;
    color: string;
    conflictingNeighborIds: string[];
  }) => void;
}

/**
 * Assigns palette IDs (e.g., TTS voices) across an actor conflict graph using degree-of-saturation
 * (`DSatur`). Validates `preassigned` pins (dropping out-of-palette or neighbor-colliding pins so
 * conflicting neighbors are recolored cleanly), strictly prefers conflict-free palette entries
 * before usage-balance tie-breaking, and either throws (`opts.strict = true`) or falls back to
 * minimum-weight collision (`opts.strict = false`, reporting via `opts.onCollision`) when the
 * graph's chromatic number exceeds `palette.length`.
 */
export function assignConflictGraphColorsDSatur(
  actorIds: ReadonlyArray<string>,
  edges: ReadonlyArray<{ a: string; b: string; weight?: number }>,
  palette: ReadonlyArray<string>,
  preassigned: Readonly<Record<string, string>> = {},
  opts?: ConflictGraphColoringOptions
): Record<string, string> {
  if (palette.length === 0) {
    throw new Error('assignConflictGraphColorsDSatur requires a non-empty palette');
  }
  const paletteSet = new Set(palette);
  const adj = new Map<string, Map<string, number>>();
  for (const id of actorIds) {
    adj.set(id, new Map());
  }
  for (const edge of edges) {
    if (edge.a === edge.b || !adj.has(edge.a) || !adj.has(edge.b)) continue;
    const w = Number.isFinite(edge.weight) ? Math.max(1, edge.weight!) : 1;
    const mapA = adj.get(edge.a)!;
    const mapB = adj.get(edge.b)!;
    mapA.set(edge.b, Math.max(mapA.get(edge.b) ?? 0, w));
    mapB.set(edge.a, Math.max(mapB.get(edge.a) ?? 0, w));
  }

  const assignedMap = new Map<string, string>();
  const assignment: Record<string, string> = {};
  for (const id of actorIds) {
    if (!hasOwnKey(preassigned, id)) continue;
    const pinned = preassigned[id];
    if (!pinned || !paletteSet.has(pinned)) continue;
    const neighbors = adj.get(id)!;
    let collidesWithPinnedNeighbor = false;
    for (const nId of neighbors.keys()) {
      if (assignedMap.get(nId) === pinned) {
        collidesWithPinnedNeighbor = true;
        break;
      }
    }
    if (!collidesWithPinnedNeighbor) {
      assignedMap.set(id, pinned);
      setOwnRecordProperty(assignment, id, pinned);
    }
  }

  const uncolored = new Set(actorIds.filter((id) => !assignedMap.has(id)));
  const usageCounts = new Map<string, number>();
  for (const color of palette) usageCounts.set(color, 0);
  for (const color of assignedMap.values()) {
    usageCounts.set(color, (usageCounts.get(color) ?? 0) + 1);
  }

  while (uncolored.size > 0) {
    let bestId: string | null = null;
    let bestSat = -1;
    let bestWeightedDeg = -1;

    for (const id of uncolored) {
      const neighbors = adj.get(id)!;
      const neighborColors = new Set<string>();
      let weightedDeg = 0;
      for (const [nId, w] of neighbors.entries()) {
        weightedDeg += w;
        const nColor = assignedMap.get(nId);
        if (nColor !== undefined) {
          neighborColors.add(nColor);
        }
      }
      const sat = neighborColors.size;
      if (
        sat > bestSat ||
        (sat === bestSat && weightedDeg > bestWeightedDeg) ||
        (sat === bestSat && weightedDeg === bestWeightedDeg && (bestId === null || id < bestId))
      ) {
        bestId = id;
        bestSat = sat;
        bestWeightedDeg = weightedDeg;
      }
    }

    const target = bestId!;
    const neighbors = adj.get(target)!;

    let chosenConflictFree: string | null = null;
    let lowestFreeUsage = Number.POSITIVE_INFINITY;

    let chosenFallback = palette[0];
    let lowestFallbackPenalty = Number.POSITIVE_INFINITY;
    let fallbackConflicts: string[] = [];

    for (const color of palette) {
      let conflictWeight = 0;
      const collidingIds: string[] = [];
      for (const [nId, w] of neighbors.entries()) {
        if (assignedMap.get(nId) === color) {
          conflictWeight += w;
          collidingIds.push(nId);
        }
      }
      const usage = usageCounts.get(color) ?? 0;
      if (collidingIds.length === 0) {
        if (usage < lowestFreeUsage) {
          lowestFreeUsage = usage;
          chosenConflictFree = color;
        }
      } else {
        const penalty = conflictWeight * 1_000_000 + usage;
        if (penalty < lowestFallbackPenalty) {
          lowestFallbackPenalty = penalty;
          chosenFallback = color;
          fallbackConflicts = collidingIds;
        }
      }
    }

    let chosenColor: string;
    if (chosenConflictFree !== null) {
      chosenColor = chosenConflictFree;
    } else {
      if (opts?.strict) {
        throw new Error(
          `assignConflictGraphColorsDSatur palette exhausted (${palette.length} colors) at actor "${target}"`
        );
      }
      chosenColor = chosenFallback;
      opts?.onCollision?.({
        actorId: target,
        color: chosenColor,
        conflictingNeighborIds: fallbackConflicts,
      });
    }

    assignedMap.set(target, chosenColor);
    setOwnRecordProperty(assignment, target, chosenColor);
    usageCounts.set(chosenColor, (usageCounts.get(chosenColor) ?? 0) + 1);
    uncolored.delete(target);
  }

  return assignment;
}
