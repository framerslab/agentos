/**
 * @fileoverview ChunkingEngine — splits raw document text into `DocumentChunk`
 * slices ready for embedding and vector-store ingestion.
 *
 * Five strategies are supported:
 *
 * - **fixed**       — split at a fixed character count with word-boundary
 *                     awareness and configurable overlap.
 * - **semantic**    — embed individual sentences and split where cosine
 *                     similarity drops below a threshold (topic boundaries).
 *                     Falls back to `fixed` when no `embedFn` is supplied.
 * - **hierarchical**— honour Markdown heading structure; each heading creates
 *                     a new chunk boundary with the heading stored in metadata.
 *                     Long sections are sub-split with `fixed`.
 * - **layout**      — preserve fenced code blocks and pipe-delimited tables as
 *                     atomic chunks; surrounding prose is split with `fixed`.
 * - **anchored**    — pack blocks and sentences into passages that end where
 *                     a piece's own words say, so an edit changes only the
 *                     passages around it; no overlap, and each chunk carries
 *                     its offsets and whether its edges are whole.
 *
 * @module memory/ingestion/ChunkingEngine
 */

import { sha256Hex } from '../../../../core/utils/sha256.js';
import type { DocumentChunk } from '../facade/types.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * The five supported chunking strategies.
 *
 * - `'fixed'`       — character-count split with overlap.
 * - `'semantic'`    — embedding-guided topic-boundary split.
 * - `'hierarchical'`— Markdown heading-aware split.
 * - `'layout'`      — code/table-aware split that preserves special blocks.
 * - `'anchored'`    — passages whose boundaries survive an edit elsewhere in
 *                     the text, with offsets; see {@link ChunkOptions.strategy}.
 */
export type ChunkStrategy = 'fixed' | 'semantic' | 'hierarchical' | 'layout' | 'anchored';

/**
 * Options controlling how the `ChunkingEngine` splits a document.
 *
 * All fields except `strategy` are optional and fall back to sensible defaults.
 */
export interface ChunkOptions {
  /**
   * Algorithm used to split the content.
   *
   * `'anchored'` cuts the text into blocks at empty lines, a block longer than `chunkSize` at sentence ends, a
   * sentence longer than `chunkSize` at white space, and a word longer than `chunkSize` at that length (never inside
   * a surrogate pair). It packs these pieces into passages in order: a passage ends after a piece whose SHA-256's
   * first byte is divisible by 4 (an anchor, about one piece in four, decided by the piece's own words), or before a
   * piece that would take it past `chunkSize`. Packing starts again after every anchor, so an edit changes only the
   * passages from the anchor before it to the first anchor after it, and every later passage keeps its text. There
   * is no overlap, and `chunkOverlap` is ignored. Each chunk carries `start` and `end`, its offsets in the text given
   * (`content.slice(start, end)` is the chunk), and `edges`. With `markdown`, a heading line always starts a passage,
   * and each chunk carries `heading` and `metadata.headingLevel` and `metadata.ancestorHeadings` as `'hierarchical'`
   * gives them. With `minChunkSize`, an anchor ends a passage only once the passage holds that many units.
   *
   * @see ChunkStrategy
   */
  strategy: ChunkStrategy;

  /**
   * Target character count for each produced chunk.
   * @default 512
   */
  chunkSize?: number;

  /**
   * Number of characters to overlap between consecutive chunks.
   * Prevents context loss at split boundaries.
   * @default 64
   */
  chunkOverlap?: number;

  /**
   * Async function that embeds a batch of strings into dense vectors.
   * Required for the `'semantic'` strategy; ignored by all others.
   * When omitted and `strategy` is `'semantic'`, the engine falls back to
   * the `'fixed'` strategy.
   *
   * @param texts - Batch of strings to embed.
   * @returns Promise resolving to one vector (number[]) per input string.
   */
  embedFn?: (texts: string[]) => Promise<number[][]>;

  /**
   * For `'anchored'`: treat Markdown heading lines (`#` to `######` at a line's start) as section starts. Ignored by
   * the other strategies.
   * @default false
   */
  markdown?: boolean;

  /**
   * For `'anchored'`: the fewest UTF-16 code units a passage holds, from its first piece's start to an anchor's end,
   * before that anchor may end it. A text of many short blocks then makes passages of at least this size rather than
   * one every few blocks. A heading, a piece that would take the passage past `chunkSize`, and the text's end still
   * end a passage sooner. An anchor that a passage too short to end passes over can move the boundaries after an edit
   * until a passage ends at an anchor where one ended before; from there on every passage keeps its text. A whole
   * number from 0 to `chunkSize`; 0 makes every anchor end its passage. Ignored by the other strategies.
   * @default 0
   */
  minChunkSize?: number;
}

// ---------------------------------------------------------------------------
// Internal constants
// ---------------------------------------------------------------------------

/** Default target chunk size in characters. */
const DEFAULT_CHUNK_SIZE = 512;

/** Default overlap between consecutive chunks in characters. */
const DEFAULT_CHUNK_OVERLAP = 64;

/**
 * Cosine similarity threshold below which two consecutive sentence embeddings
 * are considered to belong to different topics.  Split points are inserted
 * wherever similarity falls below this value.
 */
const SEMANTIC_SPLIT_THRESHOLD = 0.3;

/**
 * Maximum allowed chunk character count for a semantic group before it is
 * further sub-split with the fixed strategy.  Expressed as a multiplier of
 * `chunkSize`.
 */
const SEMANTIC_MAX_CHUNK_MULTIPLIER = 2;

// ---------------------------------------------------------------------------
// Helper — cosine similarity
// ---------------------------------------------------------------------------

/**
 * Computes the cosine similarity between two equal-length dense vectors.
 *
 * Returns a value in [-1, 1] where 1 means identical direction and 0 means
 * orthogonal.  Returns 0 safely when either vector is the zero vector.
 *
 * @param a - First vector.
 * @param b - Second vector.
 * @returns Cosine similarity scalar.
 */
function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const mA = Math.sqrt(magA);
  const mB = Math.sqrt(magB);
  if (mA === 0 || mB === 0) return 0;
  return dot / (mA * mB);
}

// ---------------------------------------------------------------------------
// Helper — fixed strategy (used internally by other strategies)
// ---------------------------------------------------------------------------

/**
 * Splits `content` into fixed-size character chunks with optional overlap,
 * breaking at word boundaries so no word is split mid-token.
 *
 * @param content     - Full text to split.
 * @param chunkSize   - Maximum character count per chunk.
 * @param chunkOverlap - Number of trailing characters from the previous chunk
 *                       included inside the next chunk's `chunkSize` limit.
 * @param startIndex  - The `DocumentChunk.index` to assign to the first
 *                      produced chunk.  Useful when merging partial results.
 * @param baseMetadata - Extra metadata fields merged into every produced chunk.
 * @returns Array of `DocumentChunk` objects in order.
 */
function fixedChunks(
  content: string,
  chunkSize: number,
  chunkOverlap: number,
  startIndex: number = 0,
  baseMetadata?: Record<string, unknown>,
): DocumentChunk[] {
  const chunks: DocumentChunk[] = [];
  let pos = 0;
  let lastEnd = 0;
  let chunkIndex = startIndex;

  while (pos < content.length) {
    // Desired end position for this window.
    let end = pos + chunkSize;

    if (end >= content.length) {
      // We've reached (or exceeded) the end — take whatever remains.
      const slice = content.slice(pos).trim();
      if (slice.length > 0) {
        chunks.push({
          content: slice,
          index: chunkIndex++,
          ...(baseMetadata ? { metadata: { ...baseMetadata } } : {}),
        });
      }
      break;
    }

    // Walk backwards from `end` until we land on a whitespace boundary so we
    // never split a word in the middle.
    while (end > pos && !/\s/.test(content[end])) {
      end--;
    }

    // Edge cases: no whitespace in the window, or none past the last cut,
    // where the walk would find that cut's whitespace again: hard-cut, so
    // every turn moves on.
    if (end <= lastEnd) {
      end = pos + chunkSize;
    }

    const slice = content.slice(pos, end).trim();
    if (slice.length > 0) {
      chunks.push({
        content: slice,
        index: chunkIndex++,
        ...(baseMetadata ? { metadata: { ...baseMetadata } } : {}),
      });
    }

    lastEnd = end;
    // Advance, stepping back by `chunkOverlap` characters, and always past
    // this window's start, so the loop ends on every input.
    const next = end - chunkOverlap;
    pos = next > pos ? next : end;
  }

  return chunks;
}

// ---------------------------------------------------------------------------
// Helper — anchored strategy
// ---------------------------------------------------------------------------

/** A Markdown heading and the headings above it, as the hierarchical strategy reads them. */
interface AnchoredSection {
  text: string;
  level: number;
  ancestors: string[];
}

/**
 * A stretch of text the anchored strategy packs into passages: a block, a sentence, or part of a sentence or of a
 * word. Offsets are UTF-16 code units into the text given, with no white space at either end.
 */
interface AnchoredPiece {
  start: number;
  end: number;
  /** Whether the piece begins where a sentence or a block begins. */
  startWhole: boolean;
  /** Whether the piece ends where a sentence or a block ends. */
  endWhole: boolean;
  /** True for a Markdown heading line, or the first piece of one cut for length: it always starts a passage and never ends one. */
  isHeading: boolean;
  /** The heading section the piece is in, when Markdown headings are read. */
  section: AnchoredSection | undefined;
}

/**
 * A sentence ends after one or more of `.`, `!`, `?`, `…`, `。`, `！` or `？`, with any closing quotes or brackets after
 * them, where white space follows. A match starts only at the first mark of a run, so a run with no white space after
 * it is scanned once rather than once from each of its marks.
 */
const SENTENCE_END = /(?<![.!?…。！？])[.!?…。！？]+["'”’)\]]*(?=\s)/g;

/**
 * A Markdown heading line. The title starts with a non-space, or one last
 * character if the line holds only spaces after the marker.
 */
const MARKDOWN_HEADING = /^(#{1,6})\s+(\S.*|.)$/;

/** Whether a UTF-16 code unit is white space. */
function isSpaceAt(text: string, at: number): boolean {
  return /\s/.test(text[at] ?? '');
}

/** Whether the code units at `at - 1` and `at` are one surrogate pair, which a cut at `at` would split. */
function splitsPair(text: string, at: number): boolean {
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/**
 * Whether a passage ends after this piece: the first byte of the SHA-256 of its text (as UTF-8) is divisible by 4.
 * The piece's own words decide, so the same piece is an anchor wherever it sits in the text.
 */
function isAnchor(piece: string): boolean {
  return Number.parseInt(sha256Hex(piece).slice(0, 2), 16) % 4 === 0;
}

/**
 * Cuts a sentence longer than `chunkSize` at white space, and a word longer than `chunkSize` at that length, never
 * inside a surrogate pair. Only the cut sides are marked as not whole.
 */
function cutSentence(
  text: string,
  start: number,
  end: number,
  chunkSize: number,
  section: AnchoredSection | undefined,
  pieces: AnchoredPiece[],
): void {
  let at = start;
  while (at < end) {
    if (end - at <= chunkSize) {
      pieces.push({ start: at, end, startWhole: at === start, endWhole: true, isHeading: false, section });
      return;
    }
    const limit = at + chunkSize;
    let space = limit;
    while (space > at && !isSpaceAt(text, space)) space -= 1;
    if (space > at) {
      let pieceEnd = space;
      while (pieceEnd > at && isSpaceAt(text, pieceEnd - 1)) pieceEnd -= 1;
      pieces.push({ start: at, end: pieceEnd, startWhole: at === start, endWhole: false, isHeading: false, section });
      at = space;
      while (at < end && isSpaceAt(text, at)) at += 1;
      continue;
    }
    // A word longer than chunkSize: cut it at that length, one unit sooner where that would split a surrogate pair.
    // chunkSize is at least 2, so the cut always moves forward.
    const cut = splitsPair(text, limit) ? limit - 1 : limit;
    pieces.push({ start: at, end: cut, startWhole: at === start, endWhole: false, isHeading: false, section });
    at = cut;
  }
}

/** Cuts a block into pieces: whole when it fits, else at sentence ends, and a sentence that does not fit with `cutSentence`. */
function blockPieces(
  text: string,
  start: number,
  end: number,
  chunkSize: number,
  section: AnchoredSection | undefined,
  pieces: AnchoredPiece[],
): void {
  if (end - start <= chunkSize) {
    pieces.push({ start, end, startWhole: true, endWhole: true, isHeading: false, section });
    return;
  }
  const sentence = (from: number, to: number) => {
    if (to - from <= chunkSize) pieces.push({ start: from, end: to, startWhole: true, endWhole: true, isHeading: false, section });
    else cutSentence(text, from, to, chunkSize, section, pieces);
  };
  const block = text.slice(start, end);
  let from = start;
  SENTENCE_END.lastIndex = 0;
  for (let match = SENTENCE_END.exec(block); match !== null; match = SENTENCE_END.exec(block)) {
    const to = start + match.index + match[0].length;
    if (to > from) sentence(from, to);
    from = to;
    while (from < end && isSpaceAt(text, from)) from += 1;
  }
  if (from < end) sentence(from, end);
}

/**
 * The pieces of a text in order: blocks between empty lines, cut further where a block is longer than `chunkSize`.
 * With `markdown`, a heading line is a piece of its own that starts a section.
 */
function anchoredPieces(text: string, chunkSize: number, markdown: boolean): AnchoredPiece[] {
  const pieces: AnchoredPiece[] = [];
  const headings: AnchoredSection[] = [];
  let section: AnchoredSection | undefined;
  let blockStart = -1;
  let blockEnd = -1;
  const endBlock = () => {
    if (blockStart >= 0) blockPieces(text, blockStart, blockEnd, chunkSize, section, pieces);
    blockStart = -1;
  };
  let lineStart = 0;
  for (;;) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    // The line's own characters, without its line break (\n or \r\n).
    const line = text.slice(lineStart, lineEnd).replace(/\r$/, '');
    const first = line.search(/\S/);
    if (first === -1) {
      endBlock();
    } else {
      const lastEnd = lineStart + line.trimEnd().length;
      const heading = markdown ? MARKDOWN_HEADING.exec(line) : null;
      if (heading) {
        endBlock();
        const level = heading[1].length;
        while (headings.length > 0 && headings[headings.length - 1].level >= level) headings.pop();
        section = { text: heading[2].trim(), level, ancestors: headings.map((h) => h.text) };
        headings.push(section);
        if (lastEnd - (lineStart + first) <= chunkSize) {
          pieces.push({ start: lineStart + first, end: lastEnd, startWhole: true, endWhole: true, isHeading: true, section });
        } else {
          // A heading longer than chunkSize is cut as a long sentence is; its first piece starts the passage.
          const at = pieces.length;
          cutSentence(text, lineStart + first, lastEnd, chunkSize, section, pieces);
          pieces[at].isHeading = true;
        }
      } else {
        if (blockStart < 0) blockStart = lineStart + first;
        blockEnd = lastEnd;
      }
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  endBlock();
  return pieces;
}

/**
 * The anchored strategy: pieces packed into passages that end after an anchor once they hold `minChunkSize` units,
 * before a piece that would take them past `chunkSize`, and before a Markdown heading.
 *
 * @param content - Text to split.
 * @param chunkSize - Largest passage, in UTF-16 code units: a whole number of at least 2.
 * @param markdown - Whether heading lines start sections.
 * @param minChunkSize - Fewest units a passage holds before an anchor ends it: a whole number from 0 to `chunkSize`.
 * @returns Ordered `DocumentChunk[]`, each with `start`, `end` and `edges`.
 */
function anchoredChunks(content: string, chunkSize: number, markdown: boolean, minChunkSize: number): DocumentChunk[] {
  const chunks: DocumentChunk[] = [];
  let open: AnchoredPiece[] = [];
  const close = () => {
    if (open.length === 0) return;
    const first = open[0];
    const last = open[open.length - 1];
    const chunk: DocumentChunk = {
      content: content.slice(first.start, last.end),
      index: chunks.length,
      start: first.start,
      end: last.end,
      edges: { first: first.startWhole, last: last.endWhole },
    };
    if (first.section) {
      chunk.heading = first.section.text;
      chunk.metadata = {
        headingLevel: first.section.level,
        ...(first.section.ancestors.length > 0 ? { ancestorHeadings: first.section.ancestors } : {}),
      };
    }
    chunks.push(chunk);
    open = [];
  };
  for (const piece of anchoredPieces(content, chunkSize, markdown)) {
    if (piece.isHeading || (open.length > 0 && piece.end - open[0].start > chunkSize)) close();
    open.push(piece);
    if (!piece.isHeading && piece.end - open[0].start >= minChunkSize && isAnchor(content.slice(piece.start, piece.end))) close();
  }
  close();
  return chunks;
}

// ---------------------------------------------------------------------------
// ChunkingEngine
// ---------------------------------------------------------------------------

/**
 * Splits raw document text into an ordered array of `DocumentChunk` objects
 * suitable for embedding and storage in a vector index.
 *
 * @example
 * ```typescript
 * const engine = new ChunkingEngine();
 * const chunks = await engine.chunk(content, { strategy: 'fixed', chunkSize: 512 });
 * ```
 */
export class ChunkingEngine {
  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Chunks the provided `content` string according to the given `options`.
   *
   * All strategy implementations are async to accommodate the optional
   * `embedFn` used by the semantic strategy.
   *
   * @param content - Full document text to split.
   * @param options - Chunking strategy and tuning parameters.
   * @returns Ordered array of `DocumentChunk` objects with sequential indices.
   */
  async chunk(content: string, options: ChunkOptions): Promise<DocumentChunk[]> {
    const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    const chunkOverlap = options.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP;

    if (!(chunkSize >= 1)) {
      throw new RangeError(`chunkSize must be at least 1, got ${chunkSize}`);
    }

    switch (options.strategy) {
      case 'fixed':
        return this._chunkFixed(content, chunkSize, chunkOverlap);

      case 'semantic':
        return this._chunkSemantic(content, chunkSize, chunkOverlap, options.embedFn);

      case 'hierarchical':
        return this._chunkHierarchical(content, chunkSize, chunkOverlap);

      case 'layout':
        return this._chunkLayout(content, chunkSize, chunkOverlap);

      case 'anchored': {
        // Whole code units, and room for a surrogate pair, which a passage never splits.
        const size = Math.floor(chunkSize);
        if (size < 2) throw new RangeError(`chunkSize must be at least 2 for the anchored strategy, got ${chunkSize}`);
        const minChunkSize = options.minChunkSize ?? 0;
        if (!Number.isInteger(minChunkSize) || minChunkSize < 0 || minChunkSize > size) {
          throw new RangeError(`minChunkSize must be a whole number from 0 to ${size} for the anchored strategy, got ${minChunkSize}`);
        }
        return anchoredChunks(content, size, options.markdown === true, minChunkSize);
      }

      default: {
        // TypeScript exhaustiveness guard.
        const never: never = options.strategy;
        throw new Error(`ChunkingEngine: unknown strategy "${String(never)}"`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Strategy: fixed
  // -------------------------------------------------------------------------

  /**
   * Splits content at a fixed character count with word-boundary awareness
   * and configurable overlap between consecutive chunks.
   *
   * @param content      - Text to split.
   * @param chunkSize    - Target character count per chunk.
   * @param chunkOverlap - Overlap in characters between consecutive chunks.
   * @returns Ordered `DocumentChunk[]`.
   */
  private _chunkFixed(
    content: string,
    chunkSize: number,
    chunkOverlap: number,
  ): DocumentChunk[] {
    return fixedChunks(content, chunkSize, chunkOverlap, 0);
  }

  // -------------------------------------------------------------------------
  // Strategy: semantic
  // -------------------------------------------------------------------------

  /**
   * Embeds individual sentences and inserts split points wherever the cosine
   * similarity between consecutive sentence embeddings drops below
   * {@link SEMANTIC_SPLIT_THRESHOLD} (topic boundary heuristic).
   *
   * When `embedFn` is not supplied the method falls back to `_chunkFixed`.
   *
   * Any resulting group that exceeds `2 × chunkSize` characters is further
   * sub-split with the fixed strategy.
   *
   * @param content      - Text to split.
   * @param chunkSize    - Target character count per chunk.
   * @param chunkOverlap - Overlap used when sub-splitting oversized groups.
   * @param embedFn      - Optional batch embedding function.
   * @returns Ordered `DocumentChunk[]`.
   */
  private async _chunkSemantic(
    content: string,
    chunkSize: number,
    chunkOverlap: number,
    embedFn?: (texts: string[]) => Promise<number[][]>,
  ): Promise<DocumentChunk[]> {
    // No embedding function → fall back to fixed.
    if (!embedFn) {
      return this._chunkFixed(content, chunkSize, chunkOverlap);
    }

    // Split into sentences.  We use two approaches to cover common patterns:
    //   1. Lookbehind / lookahead regex (modern engines support this).
    //   2. Simple split on terminal punctuation + whitespace as fallback.
    let sentences: string[];
    try {
      sentences = content.split(/(?<=[.!?])\s+(?=[A-Z])/).filter((s) => s.trim().length > 0);
    } catch {
      // Safari / older engines may not support lookbehind — use simpler split.
      sentences = content.split(/[.!?]\s+/).filter((s) => s.trim().length > 0);
    }

    // Degenerate case: no meaningful sentences.
    if (sentences.length === 0) {
      return this._chunkFixed(content, chunkSize, chunkOverlap);
    }

    // Single sentence: emit as one chunk.
    if (sentences.length === 1) {
      return [{ content: sentences[0].trim(), index: 0 }];
    }

    // Batch-embed all sentences.
    const embeddings = await embedFn(sentences);

    // Identify split points: positions BETWEEN sentence[i] and sentence[i+1]
    // where similarity falls below the threshold.
    const splitAfter = new Set<number>();
    for (let i = 0; i < sentences.length - 1; i++) {
      const sim = cosineSimilarity(embeddings[i], embeddings[i + 1]);
      if (sim < SEMANTIC_SPLIT_THRESHOLD) {
        splitAfter.add(i);
      }
    }

    // Group sentences into chunks.
    const groups: string[][] = [];
    let currentGroup: string[] = [];
    for (let i = 0; i < sentences.length; i++) {
      currentGroup.push(sentences[i]);
      if (splitAfter.has(i) || i === sentences.length - 1) {
        groups.push(currentGroup);
        currentGroup = [];
      }
    }

    // Convert groups to DocumentChunks, sub-splitting oversized ones.
    const maxGroupSize = chunkSize * SEMANTIC_MAX_CHUNK_MULTIPLIER;
    const result: DocumentChunk[] = [];
    let chunkIndex = 0;

    for (const group of groups) {
      const groupText = group.join(' ').trim();
      if (groupText.length === 0) continue;

      if (groupText.length > maxGroupSize) {
        // Sub-split the oversized group with fixed strategy.
        const subChunks = fixedChunks(groupText, chunkSize, chunkOverlap, chunkIndex);
        result.push(...subChunks);
        chunkIndex += subChunks.length;
      } else {
        result.push({ content: groupText, index: chunkIndex++ });
      }
    }

    return result;
  }

  // -------------------------------------------------------------------------
  // Strategy: hierarchical
  // -------------------------------------------------------------------------

  /**
   * Recognises Markdown heading lines (`# H1`, `## H2`, …, `###### H6`) and
   * creates a new chunk boundary at each heading.  The heading text is stored
   * in `DocumentChunk.heading` and its level in `metadata.headingLevel`.
   *
   * Sections whose text exceeds `chunkSize` are sub-split with the fixed
   * strategy while preserving the heading metadata.
   *
   * @param content      - Markdown-formatted text.
   * @param chunkSize    - Maximum characters per output chunk.
   * @param chunkOverlap - Overlap used when sub-splitting oversized sections.
   * @returns Ordered `DocumentChunk[]`.
   */
  private _chunkHierarchical(
    content: string,
    chunkSize: number,
    chunkOverlap: number,
  ): DocumentChunk[] {
    // The title already runs to the end of the line.
    const headingRegex = /^(#{1,6})\s+(.+)/gm;

    /** A raw section extracted from the document. */
    interface Section {
      heading: string | undefined;
      headingLevel: number | undefined;
      /** Parent heading stack for hierarchy tracking. */
      ancestorHeadings: string[];
      text: string;
    }

    const sections: Section[] = [];

    // Track a heading stack to capture hierarchy context.
    const headingStack: Array<{ level: number; text: string }> = [];

    // Find all heading match positions and slice between them.
    let lastMatchEnd = 0;
    let currentHeading: string | undefined;
    let currentHeadingLevel: number | undefined;
    let currentAncestors: string[] = [];

    // Collect all matches first so we can slice between them.
    const matches: Array<{ index: number; end: number; level: number; text: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = headingRegex.exec(content)) !== null) {
      matches.push({
        index: m.index,
        end: m.index + m[0].length,
        level: m[1].length,
        text: m[2].trim(),
      });
    }

    if (matches.length === 0) {
      // No headings — treat entire content as a single section.
      sections.push({
        heading: undefined,
        headingLevel: undefined,
        ancestorHeadings: [],
        text: content,
      });
    } else {
      // Text before the first heading (preamble).
      const preamble = content.slice(0, matches[0].index).trim();
      if (preamble.length > 0) {
        sections.push({
          heading: undefined,
          headingLevel: undefined,
          ancestorHeadings: [],
          text: preamble,
        });
      }

      for (let i = 0; i < matches.length; i++) {
        const match = matches[i];
        const nextIndex = i + 1 < matches.length ? matches[i + 1].index : content.length;
        // The body of this section is the text after the heading line.
        const body = content.slice(match.end, nextIndex).trim();

        // Update heading stack: pop entries at the same level or deeper.
        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= match.level) {
          headingStack.pop();
        }
        const ancestors = headingStack.map((h) => h.text);
        headingStack.push({ level: match.level, text: match.text });

        sections.push({
          heading: match.text,
          headingLevel: match.level,
          ancestorHeadings: ancestors,
          text: body,
        });

        void lastMatchEnd; // suppress unused-variable lint
        void currentHeading;
        void currentHeadingLevel;
        void currentAncestors;
        lastMatchEnd = nextIndex;
        currentHeading = match.text;
        currentHeadingLevel = match.level;
        currentAncestors = [...ancestors];
      }
    }

    // Materialise sections into DocumentChunks.
    const result: DocumentChunk[] = [];
    let chunkIndex = 0;

    for (const section of sections) {
      const text = section.text;
      if (text.length === 0 && section.heading === undefined) continue;

      // Build metadata common to all chunks from this section.
      const sectionMeta: Record<string, unknown> = {};
      if (section.headingLevel !== undefined) {
        sectionMeta.headingLevel = section.headingLevel;
      }
      if (section.ancestorHeadings.length > 0) {
        sectionMeta.ancestorHeadings = section.ancestorHeadings;
      }

      if (text.length === 0) {
        // Heading with no body — emit an empty-content chunk.
        result.push({
          content: section.heading ?? '',
          index: chunkIndex++,
          heading: section.heading,
          metadata: Object.keys(sectionMeta).length > 0 ? sectionMeta : undefined,
        });
        continue;
      }

      if (text.length <= chunkSize) {
        // Fits in a single chunk.
        result.push({
          content: text,
          index: chunkIndex++,
          heading: section.heading,
          metadata: Object.keys(sectionMeta).length > 0 ? sectionMeta : undefined,
        });
      } else {
        // Sub-split the section body with the fixed strategy, preserving heading
        // metadata on every produced sub-chunk.
        const subChunks = fixedChunks(text, chunkSize, chunkOverlap, chunkIndex, sectionMeta);
        for (const sc of subChunks) {
          result.push({
            ...sc,
            heading: section.heading,
          });
          chunkIndex++;
        }
      }
    }

    return result;
  }

  // -------------------------------------------------------------------------
  // Strategy: layout
  // -------------------------------------------------------------------------

  /**
   * Detects fenced code blocks (``` … ```) and pipe-delimited tables and
   * emits each as an atomic chunk (never split mid-block).  Surrounding prose
   * is split with the fixed strategy.
   *
   * Chunk metadata:
   * - Code blocks:  `{ type: 'code' }`
   * - Tables:       `{ type: 'table' }`
   * - Prose:        no special metadata.
   *
   * @param content      - Text potentially containing code blocks and tables.
   * @param chunkSize    - Target character count for prose chunks.
   * @param chunkOverlap - Overlap for prose fixed-splits.
   * @returns Ordered `DocumentChunk[]`.
   */
  private _chunkLayout(
    content: string,
    chunkSize: number,
    chunkOverlap: number,
  ): DocumentChunk[] {
    /**
     * A segment extracted from the raw content, typed as prose, code, or
     * table.
     */
    interface Segment {
      kind: 'prose' | 'code' | 'table';
      text: string;
    }

    const segments: Segment[] = [];
    const lines = content.split('\n');
    let i = 0;

    while (i < lines.length) {
      // ── Fenced code block ────────────────────────────────────────────────
      if (/^```/.test(lines[i])) {
        // Flush any preceding prose first (handled after the block ends).
        const fence = lines[i].match(/^(`{3,})/)?.[1] ?? '```';
        const blockLines: string[] = [lines[i]];
        i++;
        while (i < lines.length && !lines[i].startsWith(fence)) {
          blockLines.push(lines[i]);
          i++;
        }
        // Include the closing fence if present.
        if (i < lines.length) {
          blockLines.push(lines[i]);
          i++;
        }
        segments.push({ kind: 'code', text: blockLines.join('\n') });
        continue;
      }

      // ── Table block ───────────────────────────────────────────────────────
      // A table is a contiguous run of lines where every non-blank line
      // contains at least one `|` pipe character.
      if (/\|/.test(lines[i])) {
        const tableLines: string[] = [];
        while (i < lines.length && (lines[i].trim() === '' || /\|/.test(lines[i]))) {
          // Stop accumulating if we hit a blank line after table content.
          if (lines[i].trim() === '' && tableLines.length > 0) {
            break;
          }
          tableLines.push(lines[i]);
          i++;
        }
        if (tableLines.some((l) => /\|/.test(l))) {
          segments.push({ kind: 'table', text: tableLines.join('\n') });
        } else {
          // No actual pipe content — treat as prose.
          segments.push({ kind: 'prose', text: tableLines.join('\n') });
        }
        continue;
      }

      // ── Prose line ───────────────────────────────────────────────────────
      // Accumulate lines until we hit a code fence or table.
      const proseLines: string[] = [];
      while (i < lines.length && !/^```/.test(lines[i]) && !/\|/.test(lines[i])) {
        proseLines.push(lines[i]);
        i++;
      }
      const proseText = proseLines.join('\n').trim();
      if (proseText.length > 0) {
        segments.push({ kind: 'prose', text: proseText });
      }
    }

    // Convert segments to DocumentChunks.
    const result: DocumentChunk[] = [];
    let chunkIndex = 0;

    for (const seg of segments) {
      if (seg.text.trim().length === 0) continue;

      switch (seg.kind) {
        case 'code':
          result.push({
            content: seg.text,
            index: chunkIndex++,
            metadata: { type: 'code' },
          });
          break;

        case 'table':
          result.push({
            content: seg.text,
            index: chunkIndex++,
            metadata: { type: 'table' },
          });
          break;

        case 'prose': {
          // Split prose with the fixed strategy.
          const proseChunks = fixedChunks(seg.text, chunkSize, chunkOverlap, chunkIndex);
          result.push(...proseChunks);
          chunkIndex += proseChunks.length;
          break;
        }
      }
    }

    return result;
  }
}
