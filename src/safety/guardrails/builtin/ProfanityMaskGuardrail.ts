/**
 * @module guardrails/builtin/ProfanityMaskGuardrail
 *
 * Unicode-safe reversible profanity masking guardrail. Builds a normalized-to-original character
 * offset map (NFKC, combining marks & zero-width stripped, Cyrillic/Greek look-alikes folded,
 * optional leetspeak & repeated-char collapse), enforces exact matched-span allowlists (e.g.
 * tickers like `$ASS` and domains like `essex.io`), merges overlapping hits along complete
 * grapheme boundaries, and emits uniform `****` masking without leaking raw terms in metadata.
 */
import { AgentOSResponseChunkType, type AgentOSFinalResponseChunk } from '../../../api/types/AgentOSResponse';
import {
  GuardrailAction,
  type GuardrailConfig,
  type GuardrailContext,
  type GuardrailEvaluationResult,
  type GuardrailInputPayload,
  type GuardrailOutputPayload,
  type IGuardrailService,
} from '../IGuardrailService';

const LOOKALIKES: Record<string, string> = {
  а: 'a', с: 'c', е: 'e', о: 'o', р: 'p', х: 'x', у: 'y', к: 'k', м: 'm', т: 't', н: 'h', в: 'b',
  і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ɡ: 'g', ո: 'n',
  α: 'a', β: 'b', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x',
};

const LEETSPEAK: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '@': 'a',
  '$': 's',
  '!': 'i',
};

const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/u;
const COMBINING_MARK_RE = /\p{M}/u;

/** Default strong profanity terms masked in clean/default views. */
export const DEFAULT_STRONG_PROFANITY_TERMS: readonly string[] = Object.freeze([
  'fuck',
  'fucker',
  'fucking',
  'motherfucker',
  'shit',
  'shitty',
  'bullshit',
  'bitch',
  'bitches',
  'asshole',
  'bastard',
  'cunt',
  'dickhead',
  'cocksucker',
  'pissed',
  'whore',
  'slut',
]);

/** Optional mild profanity terms masked when strict ad-safe posture is enabled. */
export const DEFAULT_MILD_PROFANITY_TERMS: readonly string[] = Object.freeze([
  'damn',
  'dammit',
  'hell',
  'bs',
  'crap',
]);

/** Configuration options for {@link maskProfanityText}. */
export interface ProfanityMaskOptions {
  /** Word-boundary terms to mask. Defaults to `DEFAULT_STRONG_PROFANITY_TERMS`. */
  terms?: readonly string[];
  /** Include mild profanity (`damn`, `hell`, `bs`, `crap`) when strict ad-safe posture is active. */
  includeMild?: boolean;
  /** Exact matched-span allowlist terms or regexes (e.g. `$ASS`, `essex.io`, `assassin`). */
  allowlist?: readonly (string | RegExp)[];
  /** Fold common leetspeak characters (`0/1/3/4/5/7/@/$/!`) when matching. Default true. */
  leetspeak?: boolean;
  /** Collapse stretched repeats (`fuuuuuck` -> `fuuck`) during matching. Default true. */
  collapseRepeats?: boolean;
  /** Uniform mask string with zero first-letter hints. Default `'****'`. */
  maskToken?: string;
}

/** Result returned by {@link maskProfanityText}. */
export interface ProfanityMaskResult {
  maskedText: string;
  hasProfanity: boolean;
  matchCount: number;
}

interface NormalizedCharMap {
  normalized: string;
  /** For each index in `normalized`, `[start, end)` UTF-16 span in the original string. */
  spans: Array<[number, number]>;
}

function segmentGraphemes(text: string): Array<{ segment: string; start: number; end: number }> {
  const out: Array<{ segment: string; start: number; end: number }> = [];
  const IntlSeg = (Intl as unknown as {
    Segmenter?: new (
      locale?: string,
      opts?: { granularity: 'grapheme' }
    ) => { segment(s: string): Iterable<{ segment: string; index: number }> };
  }).Segmenter;
  if (typeof IntlSeg === 'function') {
    const seg = new IntlSeg('en', { granularity: 'grapheme' });
    for (const part of seg.segment(text)) {
      out.push({ segment: part.segment, start: part.index, end: part.index + part.segment.length });
    }
    return out;
  }
  let idx = 0;
  for (const ch of text) {
    out.push({ segment: ch, start: idx, end: idx + ch.length });
    idx += ch.length;
  }
  return out;
}

/**
 * Normalizes text while tracking exact `[start, end)` grapheme offsets back to the original input.
 */
export function buildNormalizedOffsetMap(
  text: string,
  opts: { leetspeak?: boolean; collapseRepeats?: boolean } = {}
): NormalizedCharMap {
  const useLeet = opts.leetspeak !== false;
  const useCollapse = opts.collapseRepeats !== false;
  const graphemes = segmentGraphemes(text);
  const chars: string[] = [];
  const spans: Array<[number, number]> = [];

  for (const g of graphemes) {
    if (ZERO_WIDTH_RE.test(g.segment)) continue;
    const base = g.segment
      .normalize('NFKD')
      .replace(/\p{M}+/gu, '')
      .normalize('NFC')
      .toLowerCase();
    for (const rawCh of base) {
      if (ZERO_WIDTH_RE.test(rawCh) || COMBINING_MARK_RE.test(rawCh)) continue;
      let mapped = LOOKALIKES[rawCh] ?? rawCh;
      if (useLeet && LEETSPEAK[mapped]) {
        mapped = LEETSPEAK[mapped];
      }
      if (useCollapse && chars.length >= 2 && chars[chars.length - 1] === mapped && chars[chars.length - 2] === mapped) {
        // Extend previous normalized char's original span so stretched letters mask cleanly as one unit
        const prevSpan = spans[spans.length - 1];
        if (prevSpan) {
          const prevStart = prevSpan[0];
          for (let k = spans.length - 1; k >= 0 && spans[k][0] === prevStart; k--) {
            spans[k][1] = g.end;
          }
        }
        continue;
      }
      chars.push(mapped);
      // Populate one offset-map entry per UTF-16 code unit so regex match indices align after supplementary chars/emojis
      for (let u = 0; u < mapped.length; u++) {
        spans.push([g.start, g.end]);
      }
    }
  }
  return { normalized: chars.join(''), spans };
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function isSpanAllowlisted(
  rawText: string,
  start: number,
  end: number,
  allowlist: readonly (string | RegExp)[]
): boolean {
  // Expand to surrounding token boundaries (handles `$ASS`, `essex.io`, `assassin.gg`)
  let tokStart = start;
  while (tokStart > 0 && /[A-Za-z0-9_$.-]/.test(rawText[tokStart - 1])) tokStart--;
  let tokEnd = end;
  while (tokEnd < rawText.length && /[A-Za-z0-9_$.-]/.test(rawText[tokEnd])) tokEnd++;

  const matchedRaw = rawText.slice(start, end);
  const fullToken = rawText.slice(tokStart, tokEnd);
  const matchedLower = matchedRaw.toLowerCase();
  const tokenLower = fullToken.toLowerCase();

  // Never mask valid financial tickers ($ASS) or domain names (essex.io, assassin.gg)
  if (/^\$[A-Za-z]{1,6}$/.test(fullToken)) return true;
  if (/^[a-z0-9-]+(?:\.[a-z]{2,12})+$/i.test(fullToken)) return true;

  for (const rule of allowlist) {
    if (typeof rule === 'string') {
      const rLower = rule.toLowerCase();
      if (matchedLower === rLower || tokenLower === rLower) return true;
    } else {
      rule.lastIndex = 0;
      if (rule.test(matchedRaw) || rule.test(fullToken)) return true;
    }
  }
  return false;
}

/**
 * Masks matched profanity spans into a uniform token (`****`) while keeping allowlisted
 * tickers, domains, and non-profane words intact. Never leaks matched terms.
 */
export function maskProfanityText(text: string, options: ProfanityMaskOptions = {}): ProfanityMaskResult {
  if (!text) return { maskedText: text, hasProfanity: false, matchCount: 0 };
  const baseTerms = options.terms ?? DEFAULT_STRONG_PROFANITY_TERMS;
  const terms = options.includeMild
    ? [...baseTerms, ...DEFAULT_MILD_PROFANITY_TERMS]
    : [...baseTerms];
  const maskToken = options.maskToken ?? '****';
  const allowlist = options.allowlist ?? [];

  const { normalized, spans } = buildNormalizedOffsetMap(text, {
    leetspeak: options.leetspeak,
    collapseRepeats: options.collapseRepeats,
  });
  if (!normalized) return { maskedText: text, hasProfanity: false, matchCount: 0 };

  const rawRanges: Array<[number, number]> = [];

  for (const rawTerm of terms) {
    const cleanTerm = rawTerm.trim().toLowerCase();
    if (!cleanTerm) continue;
    // Allow optional intra-word single separators (e.g. `f.u.c.k`, `s-h-i-t`) for terms >= 4 chars
    const patternBody =
      cleanTerm.length >= 4
        ? cleanTerm
            .split('')
            .map((ch) => `${escapeRegExp(ch)}+`)
            .join('[.\\-_\\s*]?')
        : escapeRegExp(cleanTerm);
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${patternBody}(?![\\p{L}\\p{N}])`, 'gu');
    let m: RegExpExecArray | null;
    while ((m = re.exec(normalized)) !== null) {
      const normStart = m.index;
      const normEnd = m.index + m[0].length - 1;
      if (normStart < 0 || normEnd >= spans.length) continue;
      const origStart = spans[normStart][0];
      const origEnd = spans[normEnd][1];
      if (!isSpanAllowlisted(text, origStart, origEnd, allowlist)) {
        rawRanges.push([origStart, origEnd]);
      }
    }
  }

  if (rawRanges.length === 0) {
    return { maskedText: text, hasProfanity: false, matchCount: 0 };
  }

  // Merge overlapping or adjacent spans before splicing
  rawRanges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const r of rawRanges) {
    const prev = merged[merged.length - 1];
    if (prev && r[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], r[1]);
    } else {
      merged.push([r[0], r[1]]);
    }
  }

  let out = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    out += text.slice(cursor, start) + maskToken;
    cursor = end;
  }
  out += text.slice(cursor);

  return {
    maskedText: out,
    hasProfanity: true,
    matchCount: merged.length,
  };
}

/** Configuration options for {@link ProfanityMaskGuardrail}. */
export interface ProfanityMaskGuardrailOptions extends ProfanityMaskOptions {
  id?: string;
  stages?: Array<'input' | 'output'>;
  timeoutMs?: number;
}

/**
 * Sanitizing guardrail (`canSanitize: true`) that emits uniform `****` masked text for
 * clean/default views while recording only a zero-PII boolean & match count in metadata.
 */
export class ProfanityMaskGuardrail implements IGuardrailService {
  readonly id: string;
  readonly config: GuardrailConfig;
  readonly stages: ReadonlyArray<'input' | 'output'>;
  private readonly stageSet: ReadonlySet<'input' | 'output'>;

  constructor(private readonly opts: ProfanityMaskGuardrailOptions = {}) {
    this.id = opts.id ?? 'profanity-mask';
    this.stages = [...(opts.stages ?? ['input', 'output'])];
    this.stageSet = new Set(this.stages);
    this.config = {
      failClosed: true,
      timeoutMs: opts.timeoutMs ?? 2_000,
      canSanitize: true,
      evaluateStreamingChunks: false,
      reasonCodes: Object.freeze(['PROFANITY_MASKED']),
    };
  }

  async evaluateInput({ input }: GuardrailInputPayload): Promise<GuardrailEvaluationResult | null> {
    if (!this.stageSet.has('input') || typeof input.textInput !== 'string' || !input.textInput) {
      return null;
    }
    return this.evaluate(input.textInput);
  }

  async evaluateOutput({ chunk }: GuardrailOutputPayload): Promise<GuardrailEvaluationResult | null> {
    if (!this.stageSet.has('output') || chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE) {
      return null;
    }
    const text = (chunk as AgentOSFinalResponseChunk).finalResponseText;
    if (typeof text !== 'string' || !text) return null;
    return this.evaluate(text);
  }

  private evaluate(text: string): GuardrailEvaluationResult | null {
    const res = maskProfanityText(text, this.opts);
    if (!res.hasProfanity) return null;
    return {
      action: GuardrailAction.SANITIZE,
      reason: 'Profanity masked for clean display.',
      reasonCode: 'PROFANITY_MASKED',
      modifiedText: res.maskedText,
      metadata: {
        guardrailId: this.id,
        matchCount: res.matchCount,
      },
    };
  }
}
