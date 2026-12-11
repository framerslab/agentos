/**
 * @fileoverview Deterministic written-text lexical scorer for RelationshipEngine.
 *
 * Uses `natural`'s English AFINN-165 lexicon through CJS/ESM-safe interop with
 * VADER-style 3-token clause negation, curated technical stopword neutralization,
 * pure-TS non-English lexical-coverage dampening, HEXACO sensitivity scaling,
 * and hard per-turn clamps. Zero LLM calls, zero network calls, zero new deps.
 *
 * @module agentos/cognition/relationship/scoring
 */

import * as naturalModule from 'natural';
import type { HexacoTraitValues } from '../substrate/personas/hexaco.js';
import { computeHexacoSensitivity, safeClamp } from './transitions.js';
import type { ResolvedRelationshipConfig, TurnScoreResult } from './types.js';

const natural: typeof naturalModule =
  (naturalModule as unknown as { default?: typeof naturalModule }).default ?? naturalModule;

const CLAUSE_END = /[.,;:!?…]+/u;
const SENTIMENT_WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:'[\p{L}\p{M}\p{N}]+)*/gu;
const HAS_LETTER = /\p{L}/u;
const ALL_LETTERS = /\p{L}/gu;
const LATIN_LETTERS = /\p{Script=Latin}/gu;
const NEGATION_REACH = 3;
const NEGATION_SCALAR = -0.74;
const SENTIMENT_ALPHA = 15;

const NEGATION_WORDS: ReadonlySet<string> = Object.freeze(
  new Set([
    'not',
    'never',
    'no',
    'none',
    'neither',
    'nor',
    'without',
    'hardly',
    'barely',
    'seldom',
  ]),
);

/**
 * Curated immutable technical/ops/finance/clinical terms neutralized in
 * `lexiconMode: 'technical'` before AFINN lookup.
 */
export const TECHNICAL_NEUTRAL_TERMS: ReadonlySet<string> = Object.freeze(
  new Set([
    'kill', 'killed', 'killing', 'fatal', 'crash', 'crashed', 'abort', 'aborted',
    'bug', 'bugs', 'error', 'errors', 'fail', 'failed', 'failing', 'failure',
    'dead', 'deadlock', 'panic', 'terminate', 'terminated', 'exception',
    'risk', 'risks', 'loss', 'losses', 'penalty', 'debt', 'pain', 'cancer',
    'emergency', 'attack', 'exploit', 'drop', 'dropped', 'truncate', 'destroy',
    'warning', 'critical', 'fault', 'leak', 'corrupt', 'corrupted', 'hang',
    'freeze', 'broken', 'regression', 'vulnerability', 'threat', 'breach',
    'outage', 'incident', 'degraded', 'severe', 'block', 'blocked', 'reject',
    'rejected', 'denial', 'denied', 'default', 'deficit', 'liability', 'fraud',
    'dispute', 'tumor', 'chronic', 'acute', 'symptom', 'bleeding', 'trauma',
    'fever', 'lesion', 'infection', 'fracture', 'null', 'void', 'invalid',
    'missing', 'wrong', 'bad', 'issue', 'issues', 'problem', 'problems',
    'stop', 'stopped', 'die', 'died',
  ]),
);

/**
 * Compact embedded English function-word / common-word set (~180 words) used
 * solely for pure-TS non-English lexical-coverage dampening (zero external deps).
 */
const COMMON_ENGLISH_WORDS: ReadonlySet<string> = Object.freeze(
  new Set([
    'a', 'about', 'above', 'after', 'again', 'against', 'all', 'am', 'an', 'and',
    'any', 'are', 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below',
    'between', 'both', 'but', 'by', 'can', 'could', 'did', 'do', 'does', 'doing',
    'down', 'during', 'each', 'few', 'for', 'from', 'further', 'get', 'got', 'had',
    'has', 'have', 'having', 'he', 'her', 'here', 'hers', 'herself', 'him', 'himself',
    'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'itself', 'just',
    'know', 'like', 'make', 'many', 'may', 'me', 'might', 'more', 'most', 'much',
    'must', 'my', 'myself', 'need', 'new', 'no', 'nor', 'not', 'now', 'of', 'off',
    'ok', 'okay', 'on', 'once', 'one', 'only', 'or', 'other', 'our', 'ours', 'out',
    'over', 'own', 'please', 'put', 'really', 'right', 'said', 'same', 'say', 'see',
    'she', 'should', 'so', 'some', 'something', 'still', 'such', 'sure', 'take',
    'tell', 'than', 'thank', 'thanks', 'that', 'the', 'their', 'theirs', 'them',
    'themselves', 'then', 'there', 'these', 'they', 'thing', 'think', 'this', 'those',
    'through', 'time', 'to', 'too', 'try', 'two', 'under', 'until', 'up', 'us', 'use',
    'very', 'want', 'was', 'way', 'we', 'well', 'were', 'what', 'when', 'where',
    'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'work', 'would', 'yes',
    'yet', 'you', 'your', 'yours', 'yourself', 'hello', 'hi', 'hey', 'bye', 'goodbye',
    'help', 'helpful', 'code', 'file', 'test', 'data', 'run', 'check', 'update',
    'build', 'fix', 'change', 'add', 'remove', 'list', 'show', 'explain', 'question',
    'answer', 'today', 'tomorrow', 'yesterday', 'always', 'never', 'maybe', 'great',
    'good', 'nice', 'appreciate', 'shut', 'useless', 'stupid', 'liar', 'idiot',
  ]),
);

const HOSTILITY_PATTERNS: readonly RegExp[] = [
  /\byou(?:'re|\s+are)\s+(?:so\s+|completely\s+|totally\s+|such\s+a\s+)?(?:useless|stupid|idiot|idiotic|worthless|dumb|pathetic|terrible|trash|garbage|liar|incompetent)\b/i,
  /\byou\s+are\s+a\s+(?:liar|fraud|moron|idiot|joke|failure)\b/i,
  /\bshut\s+(?:the\s+\w+\s+)?up\b/i,
  /\bf+u+c+k+\s+(?:you|off)\b/i,
  /\bscrew\s+you\b/i,
  /\bgo\s+to\s+hell\b/i,
  /\bi\s+hate\s+you\b/i,
];

interface CachedAfinnLexicon {
  readonly words: Map<string, number>;
  readonly phrases: Map<string, number>;
  readonly longestPhrase: number;
}

let cachedLexicon: CachedAfinnLexicon | null = null;

function normalizeWord(word: string): string {
  return word.normalize('NFC').toLowerCase().replace(/\u2019/g, "'").trim();
}

function loadAfinnLexicon(): CachedAfinnLexicon {
  if (cachedLexicon) return cachedLexicon;

  const words = new Map<string, number>();
  const phrases = new Map<string, number>();
  let longestPhrase = 0;

  try {
    const SentimentAnalyzer = natural.SentimentAnalyzer as unknown as new (
      language: string,
      stemmer: undefined,
      type: string,
    ) => { vocabulary: Record<string, unknown> };
    const analyzer = new SentimentAnalyzer('English', undefined, 'afinn');
    for (const [entry, rawVal] of Object.entries(analyzer.vocabulary ?? {})) {
      const num =
        typeof rawVal === 'number'
          ? rawVal
          : typeof rawVal === 'string' && rawVal.trim() !== ''
            ? Number(rawVal)
            : Number.NaN;
      if (!Number.isFinite(num)) continue;
      const parts = normalizeWord(entry).match(SENTIMENT_WORD) ?? [];
      if (parts.length === 1) {
        words.set(parts[0]!, num);
      } else if (parts.length > 1) {
        phrases.set(parts.join(' '), num);
        longestPhrase = Math.max(longestPhrase, parts.length);
      }
    }
  } catch {
    // Fallback to empty map if natural fails to load in an unexpected environment.
  }

  cachedLexicon = { words, phrases, longestPhrase };
  return cachedLexicon;
}

function isNegationToken(token: string): boolean {
  return NEGATION_WORDS.has(token) || (token.length > 3 && token.endsWith("n't"));
}

function zeroNeg(n: number): number {
  return n === 0 ? 0 : n;
}

function zeroResult(reasonCode: string, coverageAlpha = 0): TurnScoreResult {
  return {
    reasonCode,
    deltas: { trust: 0, respect: 0, affection: 0, tension: 0 },
    compound: 0,
    coverageAlpha,
    hostilityFlag: false,
    skipWrite: true,
  };
}

/**
 * Deterministic written-text lexical turn scorer.
 *
 * Pure function over `(userText, config, hexaco)` with zero LLM or network calls.
 */
export function scoreTurn(
  userText: string,
  config: Pick<ResolvedRelationshipConfig, 'lexiconMode' | 'neutralTerms' | 'axes'>,
  hexaco?: HexacoTraitValues | null,
): TurnScoreResult {
  if (config.lexiconMode === 'off') {
    return zeroResult('lexicon.off');
  }
  if (typeof userText !== 'string' || userText.trim().length === 0) {
    return zeroResult('lexicon.empty');
  }

  const normalizedText = userText.normalize('NFC').replace(/\u2019/g, "'");
  const lowerText = normalizedText.toLowerCase();
  const lexicon = loadAfinnLexicon();

  const isNeutralized = (token: string): boolean => {
    if (config.neutralTerms.has(token)) return true;
    if (config.lexiconMode === 'technical' && TECHNICAL_NEUTRAL_TERMS.has(token)) return true;
    return false;
  };

  // Script & lexical-coverage analysis (pure TS, zero extra deps)
  const totalLetters = (normalizedText.match(ALL_LETTERS) ?? []).length;
  const latinLetters = (normalizedText.match(LATIN_LETTERS) ?? []).length;
  const nonLatinRatio = totalLetters > 0 ? (totalLetters - latinLetters) / totalLetters : 0;

  const clauses = lowerText
    .split(CLAUSE_END)
    .map((c) => c.match(SENTIMENT_WORD) ?? [])
    .filter((tokens) => tokens.length > 0);

  let activeAlphaTokens = 0;
  let recognizedTokens = 0;
  let rawSum = 0;
  let gratitudeBonus = false;

  for (const clause of clauses) {
    let negRemaining = 0;
    let i = 0;
    while (i < clause.length) {
      const token = clause[i]!;

      if (isNegationToken(token)) {
        if (HAS_LETTER.test(token) && !isNeutralized(token)) {
          activeAlphaTokens += 1;
          recognizedTokens += 1;
        }
        negRemaining = NEGATION_REACH;
        i += 1;
        continue;
      }

      // Check gratitude cues when not negated
      if (negRemaining === 0 && !isNeutralized(token)) {
        if (token === 'thanks' || token === 'appreciate' || token === 'helpful') {
          gratitudeBonus = true;
        } else if (token === 'thank' && clause[i + 1] === 'you') {
          gratitudeBonus = true;
        } else if (token === 'great' && clause[i + 1] === 'job') {
          gratitudeBonus = true;
        }
      }

      // Try longest matching AFINN phrase when none of its tokens are neutralized
      let matchedPhraseLen = 0;
      let matchedPhraseVal = 0;
      if (lexicon.longestPhrase >= 2) {
        const maxLen = Math.min(lexicon.longestPhrase, clause.length - i);
        for (let len = maxLen; len >= 2; len -= 1) {
          const slice = clause.slice(i, i + len);
          if (slice.some((w) => isNeutralized(w))) continue;
          const phraseVal = lexicon.phrases.get(slice.join(' '));
          if (phraseVal !== undefined) {
            matchedPhraseLen = len;
            matchedPhraseVal = phraseVal;
            break;
          }
        }
      }

      if (matchedPhraseLen > 0) {
        for (let j = 0; j < matchedPhraseLen; j += 1) {
          const w = clause[i + j]!;
          if (HAS_LETTER.test(w)) {
            activeAlphaTokens += 1;
            recognizedTokens += 1;
          }
        }
        rawSum += negRemaining > 0 ? matchedPhraseVal * NEGATION_SCALAR : matchedPhraseVal;
        negRemaining = Math.max(0, negRemaining - matchedPhraseLen);
        i += matchedPhraseLen;
        continue;
      }

      if (isNeutralized(token)) {
        if (negRemaining > 0) negRemaining -= 1;
        i += 1;
        continue;
      }

      const wordVal = lexicon.words.get(token);
      if (HAS_LETTER.test(token)) {
        activeAlphaTokens += 1;
        if (wordVal !== undefined || COMMON_ENGLISH_WORDS.has(token)) {
          recognizedTokens += 1;
        }
      }

      if (wordVal !== undefined) {
        rawSum += negRemaining > 0 ? wordVal * NEGATION_SCALAR : wordVal;
      }

      if (negRemaining > 0) negRemaining -= 1;
      i += 1;
    }
  }

  const englishCoverage = activeAlphaTokens > 0 ? recognizedTokens / activeAlphaTokens : 0;
  let coverageAlpha: number;
  if (activeAlphaTokens === 0) {
    coverageAlpha = 0;
  } else if (nonLatinRatio > 0.30) {
    coverageAlpha = safeClamp(1 - (nonLatinRatio - 0.30) / 0.40, 0, 1, 0);
  } else if (englishCoverage < 0.25) {
    coverageAlpha = safeClamp(englishCoverage / 0.25, 0, 1, 0);
  } else {
    coverageAlpha = 1.0;
  }

  const hostilityFlag = HOSTILITY_PATTERNS.some((pattern) => pattern.test(lowerText));

  let compound = rawSum === 0 ? 0 : rawSum / Math.sqrt(rawSum * rawSum + SENTIMENT_ALPHA);
  if (gratitudeBonus && !hostilityFlag) {
    compound = Math.min(1, compound + 0.15);
  }

  const affectionEnabled = config.axes.affection.enabled;
  let dTrust = 0;
  let dRespect = 0;
  let dAffection = 0;
  let dTension = 0;
  let reasonCode = 'lexicon.neutral';

  if (!hostilityFlag && compound > 0.05) {
    dTrust = compound * 2.5;
    dRespect = compound * 2.0;
    dAffection = affectionEnabled ? compound * 2.5 : 0;
    dTension = -compound * 3.0;
    reasonCode = 'lexicon.positive';
  } else if (compound < -0.05 || hostilityFlag) {
    const mag = Math.max(Math.abs(Math.min(0, compound)), hostilityFlag ? 0.75 : 0);
    dTrust = -(mag * (hostilityFlag ? 7.5 : 4.5));
    dRespect = -(mag * (hostilityFlag ? 5.0 : 3.0));
    dAffection = affectionEnabled ? -(mag * (hostilityFlag ? 5.5 : 3.0)) : 0;
    dTension = mag * (hostilityFlag ? 7.5 : 4.5);
    reasonCode = hostilityFlag ? 'lexicon.hostility' : 'lexicon.negative';
  }

  const sens = computeHexacoSensitivity(hexaco);
  dTrust = (dTrust >= 0 ? dTrust * sens.trustGain : dTrust * sens.trustLoss) * coverageAlpha;
  dRespect = dRespect * sens.respectDelta * coverageAlpha;
  dAffection = affectionEnabled
    ? (dAffection >= 0 ? dAffection * sens.affectionGain : dAffection * sens.affectionLoss) * coverageAlpha
    : 0;
  dTension = (dTension >= 0 ? dTension * sens.tensionGain : dTension * sens.tensionCooling) * coverageAlpha;

  const trust = zeroNeg(safeClamp(dTrust, -8, 4, 0));
  const respect = zeroNeg(safeClamp(dRespect, -8, 4, 0));
  const affection = affectionEnabled ? zeroNeg(safeClamp(dAffection, -8, 4, 0)) : 0;
  const tension = zeroNeg(safeClamp(dTension, -4, 8, 0));

  const maxAbs = Math.max(Math.abs(trust), Math.abs(respect), Math.abs(affection), Math.abs(tension));
  const skipWrite = maxAbs < 0.01;

  return {
    reasonCode: skipWrite && reasonCode !== 'lexicon.neutral' ? 'lexicon.neutral' : reasonCode,
    deltas: { trust, respect, affection, tension },
    compound: zeroNeg(safeClamp(compound, -1, 1, 0)),
    coverageAlpha: zeroNeg(safeClamp(coverageAlpha, 0, 1, 0)),
    hostilityFlag,
    skipWrite,
  };
}
