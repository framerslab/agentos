/**
 * @fileoverview Compact typed-array hybrid BM25 + dense view over Page Atlas sessions.
 *
 * Packs per-session BM25 inverted lists, UTF-8 slice buffers, and dense float32
 * embeddings into contiguous typed arrays so multi-session histories (100k+
 * slices) execute exact `BM25Index`-equivalent lexical search, cosine/dot-product
 * dense search, Reciprocal Rank Fusion, and session-fair round-robin selection
 * with minimal memory footprint.
 *
 * @module agentos/memory/page-atlas/packedSearch
 */

import { BM25Index, type BM25Config } from '../../rag/search/BM25Index.js';
import {
  reciprocalRankFusion,
  type RRFOptions,
  type RRFResult,
} from '../retrieval/hybrid/reciprocalRankFusion.js';
import {
  PageAtlas,
  clipByTokens,
  estimateBpeTokens,
  outlinesOf,
  place,
  titleOf,
} from './atlas.js';
import { identity } from './outline.js';
import { preparePremisePages } from './premise.js';
import type {
  AtlasRecordDocument,
  KeyedRecordedPageLine,
  LoadedQueryState,
  PackedHybridViewOptions,
  PackedSessionArtifact,
  PageKindGroup,
  PageRecordOptions,
  PageSearchHit,
  PreparePackedSessionOptions,
  PreparedPackedSession,
  ScoredSliceHit,
  SettledPage,
  SiteChromeFrame,
  WordNumberTable,
} from './types.js';

class ScorerBM25Index extends BM25Index {
  constructor(config?: BM25Config) {
    super(config);
  }

  getK1(): number {
    return this.k1;
  }

  getB(): number {
    return this.b;
  }

  tokenize(text: string): string[] {
    return this.tokenizeText(text);
  }
}

/**
 * Bidirectional string-to-integer vocabulary table used to pack BM25 term IDs
 * into `Uint32Array` posting lists across sessions.
 */
export class WordTable implements WordNumberTable {
  private readonly numbers = new Map<string, number>();

  /** Assigns or returns the integer ID for `word`. */
  numberOf(word: string): number {
    const existing = this.numbers.get(word);
    if (existing !== undefined) return existing;
    const assigned = this.numbers.size;
    this.numbers.set(word, assigned);
    return assigned;
  }

  /** Looks up the integer ID for `word`, or `undefined` when unseen. */
  get(word: string): number | undefined {
    return this.numbers.get(word);
  }

  /** Total distinct terms registered in this table. */
  get size(): number {
    return this.numbers.size;
  }
}

/** Default process-scoped word numbering table shared when no custom `wordTable` is passed. */
export const DEFAULT_WORD_TABLE = new WordTable();

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

const QUOTED_CONTROL_LABEL_RE =
  /(?:button|link|tab|menuitem|checkbox|radio|switch|combobox|textbox|searchbox|spinbutton|slider|option|columnheader|rowheader|heading|labelled)\s+"([^"]+)"/gi;

function augmentPageNamesFromLines(
  rawNames: Iterable<string>,
  lineTexts: Iterable<string>,
): string[] {
  const combined = new Set<string>(rawNames);
  for (const line of lineTexts) {
    if (!line) continue;
    for (const hit of line.matchAll(QUOTED_CONTROL_LABEL_RE)) {
      const label = hit[1]?.trim();
      if (label) combined.add(label);
    }
    const trimmedLine = line.trim();
    if (trimmedLine.slice(0, 14).toLowerCase() === 'table columns:') {
      const colsBody = trimmedLine.slice(14).trim();
      for (const rawSegment of colsBody.split('|')) {
        let cleaned = rawSegment.trim();
        const sortedIdx = cleaned.toLowerCase().lastIndexOf('(sorted ');
        if (sortedIdx !== -1 && cleaned.endsWith(')')) {
          cleaned = cleaned.slice(0, sortedIdx).trim();
        }
        if (cleaned.startsWith('"')) cleaned = cleaned.slice(1);
        if (cleaned.endsWith('"')) cleaned = cleaned.slice(0, -1);
        cleaned = cleaned.trim();
        if (cleaned && cleaned !== '-') {
          combined.add(cleaned);
        }
      }
    }
  }
  return [...combined];
}

function decodeBase64Bytes(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function decodeVectorRow(
  raw: string | Float32Array | readonly number[],
  expectedDimensions: number | undefined,
  label: string,
): Float32Array {
  let floats: Float32Array;
  if (typeof raw === 'string') {
    const bytes = decodeBase64Bytes(raw);
    if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) {
      throw new Error(`Invalid embedding byte length for ${label}`);
    }
    const dims = bytes.byteLength / 4;
    if (expectedDimensions !== undefined && dims !== expectedDimensions) {
      throw new Error(
        `Mismatched embedding dimensions for ${label}: expected ${expectedDimensions}, got ${dims}`,
      );
    }
    floats = new Float32Array(dims);
    new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength).set(bytes);
  } else if (raw instanceof Float32Array) {
    if (expectedDimensions !== undefined && raw.length !== expectedDimensions) {
      throw new Error(
        `Mismatched embedding dimensions for ${label}: expected ${expectedDimensions}, got ${raw.length}`,
      );
    }
    floats = raw;
  } else {
    if (expectedDimensions !== undefined && raw.length !== expectedDimensions) {
      throw new Error(
        `Mismatched embedding dimensions for ${label}: expected ${expectedDimensions}, got ${raw.length}`,
      );
    }
    floats = Float32Array.from(raw);
  }

  if (floats.length === 0 || !floats.every(Number.isFinite) || !floats.some(Boolean)) {
    throw new Error(`Invalid embedding values for ${label}`);
  }
  return floats;
}

/**
 * Compiles a raw session artifact into packed UTF-8 slice buffers, `Uint32Array`
 * BM25 posting lists, `Float32Array` embeddings, premise bigrams, and layout outlines.
 */
export function preparePackedSession(
  artifact: PackedSessionArtifact,
  options: PreparePackedSessionOptions = {},
): PreparedPackedSession {
  const { key, id, goal = '', docs, pages } = artifact;
  if (!docs?.length || !pages?.length) {
    throw new Error(`Empty session artifact for ${id}`);
  }
  const wordTable = options.wordTable ?? DEFAULT_WORD_TABLE;
  const countTokens = options.countTokens ?? estimateBpeTokens;
  const index = new BM25Index(options.bm25Config);

  const hasAnyVector = docs.some((doc) => doc.vector !== undefined);
  let dimensions = options.dimensions;
  if (!hasAnyVector && dimensions === undefined) {
    dimensions = 0;
  }

  let vectors = new Float32Array(dimensions ? docs.length * dimensions : 0);
  const ends = new Uint32Array(docs.length);
  const encodedChunks: Uint8Array[] = [];
  let totalBytes = 0;

  for (let i = 0; i < docs.length; i += 1) {
    const { text, vector } = docs[i];
    if (!text?.trim()) {
      throw new Error(`Missing slice text for ${id}/${i}`);
    }
    if (hasAnyVector || (dimensions !== undefined && dimensions > 0)) {
      if (vector === undefined) {
        throw new Error(`Missing embedding for ${id}/${i}`);
      }
      const row = decodeVectorRow(vector, dimensions, `${id}/${i}`);
      if (dimensions === undefined) {
        dimensions = row.length;
        vectors = new Float32Array(docs.length * dimensions);
      }
      vectors.set(row, i * dimensions);
    }
    index.addDocument(String(i), text);
    const bytes = utf8Encoder.encode(text);
    encodedChunks.push(bytes);
    totalBytes += bytes.byteLength;
    ends[i] = totalBytes;
  }

  const resolvedDimensions = dimensions ?? 0;
  const packedText = new Uint8Array(totalBytes);
  let writeOffset = 0;
  for (const chunk of encodedChunks) {
    packedText.set(chunk, writeOffset);
    writeOffset += chunk.byteLength;
  }

  const { documents, terms } = index.toJSON();
  const internedTitles = new Map<string, string>();
  const internTitle = (rawTitle: string): string => {
    const copy = `${rawTitle}`;
    const existing = internedTitles.get(copy);
    if (existing !== undefined) return existing;
    internedTitles.set(copy, copy);
    return copy;
  };

  const rows = terms
    .map(([word, pairs]) => [wordTable.numberOf(word), pairs] as const)
    .sort((a, b) => a[0] - b[0]);
  const starts = new Uint32Array(rows.length + 1);
  for (let i = 0; i < rows.length; i += 1) {
    starts[i + 1] = starts[i] + rows[i][1].length;
  }
  const postings = new Uint32Array(starts[rows.length] * 2);
  for (let i = 0; i < rows.length; i += 1) {
    const pairs = rows[i][1];
    for (let j = 0; j < pairs.length; j += 1) {
      const offset = (starts[i] + j) * 2;
      postings[offset] = pairs[j][0];
      postings[offset + 1] = pairs[j][1];
    }
  }

  const nameHelper = new PageAtlas();
  const distinctTitlesByKind = new Map<string, Set<string>>();
  for (const page of pages) {
    const normKind = place(page.kind);
    const normTitle = nameHelper.nameOf(page.title ?? '');
    let titles = distinctTitlesByKind.get(normKind);
    if (!titles) {
      titles = new Set<string>();
      distinctTitlesByKind.set(normKind, titles);
    }
    titles.add(normTitle);
  }

  const layoutLinesByKind = new Map<string, string[]>();
  const layoutLinesByKindAndTitle = new Map<string, string[]>();
  for (const doc of docs) {
    if (doc.kind !== 'layout' || !doc.page) continue;
    const normKind = place(doc.page);
    const normTitle = nameHelper.nameOf(titleOf(doc.text) ?? '');
    const splitLines = doc.text.split('\n');
    let kindBucket = layoutLinesByKind.get(normKind);
    if (!kindBucket) {
      kindBucket = [];
      layoutLinesByKind.set(normKind, kindBucket);
    }
    kindBucket.push(...splitLines);

    const compoundKey = `${normKind}\0${normTitle}`;
    let titledBucket = layoutLinesByKindAndTitle.get(compoundKey);
    if (!titledBucket) {
      titledBucket = [];
      layoutLinesByKindAndTitle.set(compoundKey, titledBucket);
    }
    titledBucket.push(...splitLines);
  }

  const augmentedPages = pages.map((page) => {
    const normKind = place(page.kind);
    const normTitle = nameHelper.nameOf(page.title ?? '');
    const recordedLines = (page.lines ?? []).map((tuple) => tuple[0]);
    const hasDistinctTitledSiblings =
      (distinctTitlesByKind.get(normKind)?.size ?? 0) > 1;
    const layoutLines = hasDistinctTitledSiblings
      ? [
          ...(layoutLinesByKindAndTitle.get(`${normKind}\0${normTitle}`) ?? []),
          ...(normTitle
            ? (layoutLinesByKindAndTitle.get(`${normKind}\0`) ?? [])
            : []),
        ]
      : (layoutLinesByKind.get(normKind) ?? []);
    const mergedNames = augmentPageNamesFromLines(page.names, [
      ...recordedLines,
      ...layoutLines,
    ]);
    return {
      ...page,
      names: mergedNames,
    };
  });

  const premise = preparePremisePages(augmentedPages);
  const recorded = augmentedPages.map((page) => ({
    kind: place(page.kind),
    title: page.title,
    url: page.url,
    names: page.names,
    lines: (page.lines ?? []).map(
      (tuple): KeyedRecordedPageLine =>
        tuple.length === 3 ? tuple : [tuple[0], tuple[1], identity(tuple[0])],
    ),
    ...(page.beyond ? { beyond: page.beyond } : {}),
  }));

  return {
    key,
    id,
    ...(artifact.insertOrdinal !== undefined ? { insertOrdinal: artifact.insertOrdinal } : {}),
    goal,
    count: docs.length,
    dimensions: resolvedDimensions,
    kinds: docs.map((doc) => doc.kind),
    steps: docs.map((doc) => doc.step),
    pageOf: docs.map((doc) =>
      doc.page ? [place(doc.page), internTitle(titleOf(doc.text) ?? '')] : undefined,
    ),
    ...premise,
    outlines: outlinesOf(docs, countTokens),
    recorded,
    vectors,
    text: packedText,
    ends,
    lengths: Uint32Array.from(documents, ([, length]) => length),
    words: Uint32Array.from(rows, ([wordId]) => wordId),
    starts,
    postings,
    read(position: number) {
      if (position < 0 || position >= this.count) {
        throw new RangeError(`Slice position ${position} out of range for session ${id}`);
      }
      const startByte = position > 0 ? this.ends[position - 1] : 0;
      const endByte = this.ends[position];
      return {
        id: `${id}/${position}`,
        kind: this.kinds[position],
        step: this.steps[position],
        text: utf8Decoder.decode(this.text.subarray(startByte, endByte)),
      };
    },
  };
}

/** Short alias for {@link preparePackedSession}. */
export const prepareSession = preparePackedSession;

function binarySearchUint32(sorted: Uint32Array, value: number): number {
  let low = 0;
  let high = sorted.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const current = sorted[middle];
    if (current === value) return middle;
    if (current < value) low = middle + 1;
    else high = middle - 1;
  }
  return -1;
}

function selectTopScores(
  scores: Float64Array,
  depth: number,
  above: number,
): ScoredSliceHit[] {
  if (depth <= 0) return [];
  const top: Array<{ n: number; score: number }> = [];
  for (let n = 0; n < scores.length; n += 1) {
    const score = scores[n];
    if (score <= above || (top.length === depth && score <= top[depth - 1].score)) continue;
    let at = top.length;
    while (at > 0 && top[at - 1].score < score) at -= 1;
    top.splice(at, 0, { n, score });
    if (top.length > depth) top.pop();
  }
  let rank = 0;
  return top.map(({ n, score }, i) => {
    if (i === 0 || score !== top[i - 1].score) rank = i + 1;
    return { n, score, rank };
  });
}

/**
 * Per-query cache of hydrated records, search hit locations, and query vocabulary.
 */
export class LoadedAtlasQueryState
  extends Map<string, AtlasRecordDocument>
  implements LoadedQueryState
{
  limit = 3400;
  room = 1300;
  said = new Set<string>();
  found = new Map<SettledPage, PageSearchHit[]>();
  words = new Set<string>();

  constructor(options?: PageRecordOptions) {
    super();
    if (options?.limit !== undefined) this.limit = options.limit;
    if (options?.room !== undefined) this.room = options.room;
    if (options?.said) this.said = new Set(options.said);
  }
}

function cacheLoadedDoc(
  doc: AtlasRecordDocument,
  loaded: LoadedQueryState,
): AtlasRecordDocument {
  const existing = loaded.get(doc.id);
  if (existing) return existing;
  loaded.set(doc.id, doc);
  return doc;
}

/**
 * Merges dense and sparse slice rankings via Reciprocal Rank Fusion
 * (`denseWeight = 0.5`, `sparseWeight = 0.5` by default).
 */
export function fuseSliceRankings(
  dense: ReadonlyArray<ScoredSliceHit>,
  sparse: ReadonlyArray<ScoredSliceHit>,
  options?: RRFOptions,
): RRFResult[] {
  const toRanked = (list: ReadonlyArray<ScoredSliceHit>) =>
    list.map(({ n, rank }) => ({ id: String(n), rank }));
  return reciprocalRankFusion(toRanked(dense), toRanked(sparse), {
    denseWeight: 0.5,
    sparseWeight: 0.5,
    ...options,
  });
}

/**
 * Multi-session hybrid retrieval view backed by a {@link PageAtlas}, packed
 * BM25 posting arrays, and dense float32 embeddings.
 */
export class PackedHybridView {
  readonly sessions = new Map<
    string,
    { session: PreparedPackedSession; base: number; insertOrdinal: number }
  >();
  readonly atlas: PageAtlas;
  size = 0;
  tokens = 0;
  dimensions = 0;

  private readonly scorer: ScorerBM25Index;
  private readonly wordTable: WordNumberTable;
  private readonly countTokens: (text: string) => number;
  private maxOrdinal = 0;

  constructor(options: PackedHybridViewOptions = {}) {
    this.scorer = new ScorerBM25Index(options.bm25Config);
    this.wordTable = options.wordTable ?? DEFAULT_WORD_TABLE;
    this.countTokens = options.countTokens ?? estimateBpeTokens;
    this.atlas = new PageAtlas((text) => this.scorer.tokenize(text), this.countTokens);
  }

  /** Inserts a prepared session into the view and merges its pages into the atlas. */
  insert(session: PreparedPackedSession): void {
    if (this.sessions.has(session.key)) return;
    for (const other of this.sessions.values()) {
      if (other.session.id === session.id) {
        throw new Error(`Conflicting session versions for ${session.id}`);
      }
    }
    if (session.dimensions > 0) {
      if (this.dimensions === 0) {
        this.dimensions = session.dimensions;
      } else if (this.dimensions !== session.dimensions) {
        throw new Error(
          `Mismatched session embedding dimensions for ${session.id}: expected ${this.dimensions}, got ${session.dimensions}`,
        );
      }
    }
    const insertOrdinal = session.insertOrdinal ?? ++this.maxOrdinal;
    if (insertOrdinal > this.maxOrdinal) {
      this.maxOrdinal = insertOrdinal;
    }
    this.sessions.set(session.key, { session, base: this.size, insertOrdinal });
    this.size += session.count;
    for (let i = 0; i < session.lengths.length; i += 1) {
      this.tokens += session.lengths[i];
    }
    this.atlas.insert({
      id: session.id,
      insertOrdinal,
      recorded: session.recorded,
      outlines: session.outlines,
    });
  }

  /** Eagerly settles `this.atlas.pages`, `kinds()`, and `typical(page)` before timed queries. */
  finalize(): SettledPage[] {
    return this.atlas.finalize();
  }

  /**
   * Computes exact `BM25Index`-equivalent lexical scores across all inserted
   * slices without allocating intermediate per-term document sets.
   */
  lexical(query: string, depth = 240): ScoredSliceHit[] {
    if (this.size === 0 || depth <= 0) return [];
    const k1 = this.scorer.getK1();
    const b = this.scorer.getB();
    const average = this.tokens / this.size || 1;
    const scores = new Float64Array(this.size);

    for (const word of this.scorer.tokenize(query)) {
      const wordId = this.wordTable.get(word);
      if (wordId === undefined) continue;
      const found: Array<{
        session: PreparedPackedSession;
        base: number;
        from: number;
        to: number;
      }> = [];
      let matches = 0;
      for (const { session, base } of this.sessions.values()) {
        const at = binarySearchUint32(session.words, wordId);
        if (at < 0) continue;
        const from = session.starts[at];
        const to = session.starts[at + 1];
        found.push({ session, base, from, to });
        matches += to - from;
      }
      if (matches === 0) continue;
      const idf = Math.log((this.size - matches + 0.5) / (matches + 0.5) + 1);
      for (const {
        session: { postings, lengths },
        base,
        from,
        to,
      } of found) {
        for (let i = from; i < to; i += 1) {
          const doc = postings[i * 2];
          const count = postings[i * 2 + 1];
          const numerator = count * (k1 + 1);
          const denominator = count + k1 * (1 - b + b * (lengths[doc] / average));
          scores[base + doc] += idf * (numerator / denominator);
        }
      }
    }

    return selectTopScores(scores, depth, 0);
  }

  /** Returns query terms appearing in `<= max(3, 3%)` of all slices in the view. */
  rare(text: string): string[] {
    const most = Math.max(3, 0.03 * this.size);
    return [...new Set(this.scorer.tokenize(text))].filter((word) => {
      const wordId = this.wordTable.get(word);
      if (wordId === undefined) return false;
      let matches = 0;
      for (const { session } of this.sessions.values()) {
        const at = binarySearchUint32(session.words, wordId);
        if (at >= 0) matches += session.starts[at + 1] - session.starts[at];
        if (matches > most) return false;
      }
      return matches > 0;
    });
  }

  /** Scores all slices by dot product against `vector` (cosine similarity for normalized vectors). */
  dense(vector: ArrayLike<number>, depth = 240): ScoredSliceHit[] {
    if (this.size === 0 || this.dimensions === 0 || depth <= 0) return [];
    if (vector.length !== this.dimensions) {
      throw new Error(
        `Query vector length ${vector.length} does not match view dimensions ${this.dimensions}`,
      );
    }
    const dims = this.dimensions;
    const scores = new Float64Array(this.size).fill(-Infinity);
    for (const {
      session: { vectors, count },
      base,
    } of this.sessions.values()) {
      if (vectors.length === 0) continue;
      for (let doc = 0, at = 0; doc < count; doc += 1, at += dims) {
        let score = 0;
        for (let i = 0; i < dims; i += 1) {
          score += vectors[at + i] * vector[i];
        }
        scores[base + doc] = score;
      }
    }
    return selectTopScores(scores, depth, -Infinity);
  }

  /** Merges dense and lexical rankings via Reciprocal Rank Fusion. */
  fuse(
    dense: ReadonlyArray<ScoredSliceHit>,
    sparse: ReadonlyArray<ScoredSliceHit>,
    options?: RRFOptions,
  ): RRFResult[] {
    return fuseSliceRankings(dense, sparse, options);
  }

  /** Maps global slice index `n` to its owning `{ session, position }`. */
  locate(n: number): { session: PreparedPackedSession; position: number } {
    if (!Number.isInteger(n) || n < 0 || n >= this.size) {
      throw new RangeError(`Global slice index ${n} out of range (size=${this.size})`);
    }
    let holder: { session: PreparedPackedSession; base: number } | undefined;
    for (const entry of this.sessions.values()) {
      if (entry.base > n) break;
      holder = entry;
    }
    if (!holder) {
      throw new RangeError(`Unable to locate slice index ${n}`);
    }
    return { session: holder.session, position: n - holder.base };
  }

  /**
   * Hydrates global slice `n`: `layout` slices collapse into their settled
   * `page record`, while event/step slices return their session `moment`.
   */
  slice(
    n: number,
    loaded: LoadedQueryState = new LoadedAtlasQueryState(),
  ): AtlasRecordDocument {
    const { session, position } = this.locate(n);
    const pageRef = session.pageOf[position];
    const page =
      session.kinds[position] === 'layout' && pageRef
        ? this.atlas.at(pageRef[0], pageRef[1])
        : undefined;
    return page ? this.page(page, loaded) : this.moment(session, position, loaded);
  }

  /**
   * Hydrates the merged `page record` for `page`, attaching factual
   * `complete: boolean` metadata from `atlas.recordWithMeta()`.
   */
  page(
    page: SettledPage,
    loaded: LoadedQueryState = new LoadedAtlasQueryState(),
  ): AtlasRecordDocument {
    const existing = loaded.get(page.id);
    if (existing) return existing;
    const { text, complete, controlsComplete } = this.atlas.recordWithMeta(page, loaded);
    return cacheLoadedDoc(
      {
        id: page.id,
        kind: 'page record',
        page,
        complete,
        ...(controlsComplete !== undefined ? { controlsComplete } : {}),
        text: text + this.beside(page, loaded),
      },
      loaded,
    );
  }

  /**
   * Appends values or matching lines from non-typical recordings of `page`
   * surfaced by search hits in `loaded.found`.
   */
  beside(page: SettledPage, loaded: LoadedQueryState = new LoadedAtlasQueryState()): string {
    const typical = this.atlas.typical(page);
    const known = new Set(typical?.lines.map((entry) => entry.line) ?? []);
    const rareWords = loaded.words ?? new Set<string>();
    const fitting: string[] = [];
    const hits = (loaded.found?.get(page) ?? []).slice(0, 3);

    for (let i = 0; i < hits.length; i += 1) {
      const { session, position, rank } = hits[i];
      if (typical?.session.id === session.id && typical.positions.includes(position)) {
        continue;
      }
      const own = session
        .read(position)
        .text.split('\n')
        .slice(2)
        .filter((line) => !known.has(line));

      if (i === 0 && rank < 10) {
        const values = own.filter((line) =>
          /\(= |^row: |^(?!## |table columns: |[a-z]+ (?:"|\(no name\)))/.test(line),
        );
        if (values.length) {
          fitting.push(
            `Session ${session.id}, step ${session.steps[position]} showed: ` +
              clipByTokens(values.join(' ; '), 350, this.countTokens),
          );
        }
        continue;
      }

      const matchingLines = own
        .map((line) => ({
          line,
          fit: new Set(
            this.scorer
              .tokenize(line.replace(/^[a-z]+ (?=")/, ''))
              .filter((word) => rareWords.has(word)),
          ).size,
        }))
        .filter(({ fit }) => fit > 0)
        .sort((a, b) => b.fit - a.fit)
        .slice(0, 5);

      if (matchingLines.length) {
        fitting.push(
          `Session ${session.id}, step ${session.steps[position]}: ` +
            matchingLines
              .map(({ line }) => clipByTokens(line, 60, this.countTokens))
              .join(' ; '),
        );
      }
    }

    const label = this.atlas.title(page) || page.url;
    return fitting.length
      ? `\nFrom other matched recordings of ${label} (${page.id})\n${fitting.join('\n')}`
      : '';
  }

  /** Hydrates a sibling kind comparison record (`K1`, ...). */
  kind(
    kindGroup: PageKindGroup,
    loaded: LoadedQueryState = new LoadedAtlasQueryState(),
  ): AtlasRecordDocument {
    return (
      loaded.get(kindGroup.id) ??
      cacheLoadedDoc(
        {
          id: kindGroup.id,
          kind: 'kind of page',
          text: this.atlas.kindRecord(kindGroup),
        },
        loaded,
      )
    );
  }

  /** Hydrates a shared site chrome record (`S1`, ...). */
  site(
    siteFrame: SiteChromeFrame,
    loaded: LoadedQueryState = new LoadedAtlasQueryState(),
  ): AtlasRecordDocument {
    const id = siteFrame.id ?? `site:${siteFrame.name}`;
    return (
      loaded.get(id) ??
      cacheLoadedDoc(
        {
          id,
          kind: 'site record',
          text: this.atlas.siteRecord(siteFrame),
        },
        loaded,
      )
    );
  }

  /** Hydrates a single slice moment from `session` at `position`. */
  moment(
    session: PreparedPackedSession,
    position: number,
    loaded: LoadedQueryState = new LoadedAtlasQueryState(),
  ): AtlasRecordDocument {
    const pageRef = session.pageOf[position];
    const page = pageRef ? this.atlas.at(pageRef[0], pageRef[1]) : undefined;
    const insertOrdinal =
      this.atlas.ordinalOf(session.id) ?? session.insertOrdinal;
    const totalSessions = this.sessions.size;
    return cacheLoadedDoc(
      {
        ...session.read(position),
        session: session.id,
        ...(insertOrdinal !== undefined ? { insertOrdinal } : {}),
        ...(totalSessions > 0 ? { totalSessions } : {}),
        ...(page?.id ? { of: page.id } : {}),
        ...(session.goal ? { goal: session.goal } : {}),
      },
      loaded,
    );
  }

  /** Hydrates all `'steps'` summary slices recorded for session `id`. */
  steps(
    id: string,
    loaded: LoadedQueryState = new LoadedAtlasQueryState(),
  ): AtlasRecordDocument[] {
    for (const { session } of this.sessions.values()) {
      if (session.id === id) {
        return session.kinds.flatMap((kind, position) =>
          kind === 'steps' ? [this.moment(session, position, loaded)] : [],
        );
      }
    }
    return [];
  }

  /** Looks up any page (`P1`), kind (`K1`), site (`S1`), or session slice (`session/pos`) by ID. */
  record(
    id: string,
    loaded: LoadedQueryState = new LoadedAtlasQueryState(),
  ): AtlasRecordDocument | undefined {
    const sliceMatch = id.match(/^(.+)\/(\d+)$/);
    if (!sliceMatch) {
      const page = this.atlas.find(id);
      if (page) return this.page(page, loaded);
      const kindGroup = this.atlas.findKind(id);
      if (kindGroup) return this.kind(kindGroup, loaded);
      const siteFrame = this.atlas.findSite(id);
      if (siteFrame) return this.site(siteFrame, loaded);
      return undefined;
    }
    const [, sessionName, rawPos] = sliceMatch;
    const position = Number(rawPos);
    for (const { session } of this.sessions.values()) {
      if (session.id === sessionName && position >= 0 && position < session.count) {
        return this.moment(session, position, loaded);
      }
    }
    return undefined;
  }

  /** Hydrates all slices recorded by session `id` across step range `[from, to]`. */
  span(
    id: string,
    from: number,
    to: number,
    loaded: LoadedQueryState = new LoadedAtlasQueryState(),
  ): AtlasRecordDocument[] {
    const sliceMatch = id.match(/^(.+)\/(\d+)$/);
    const targetName = sliceMatch?.[1] ?? id;
    const slicePos = sliceMatch ? Number(sliceMatch[2]) : undefined;

    for (const { session } of this.sessions.values()) {
      if (session.id !== targetName) continue;
      let startStep = from;
      let endStep = to;
      if (slicePos !== undefined && !session.steps.includes(startStep)) {
        const fallbackStep = session.steps[slicePos] ?? startStep;
        startStep = fallbackStep;
        endStep = fallbackStep;
      }
      const upperStep = Math.max(startStep, endStep);
      const begins: Record<string, number> = {};
      for (let pos = 0; pos < session.steps.length; pos += 1) {
        const step = session.steps[pos];
        const kind = session.kinds[pos];
        if (step <= startStep && (kind === 'page' || kind === 'change')) {
          begins[kind] = Math.max(begins[kind] ?? 0, step);
        }
      }
      return session.steps.flatMap((step, pos) =>
        (step >= startStep && step <= upperStep) || step === begins[session.kinds[pos]]
          ? [this.moment(session, pos, loaded)]
          : [],
      );
    }
    return [];
  }
}

/** Short alias for {@link PackedHybridView}. */
export const View = PackedHybridView;

/**
 * Selects up to `count` distinct records by taking round-robin turns across
 * ranked candidate lists while enforcing per-session share fairness
 * (`max(3, ceil(count / 8))`) before filling remaining slots from waiting session hits.
 */
export function takeTurns<T extends { id: string; session?: string }>(
  lists: ReadonlyArray<ReadonlyArray<() => T>>,
  count: number,
  companions: (doc: T) => Iterable<T> = () => [],
): T[] {
  if (count <= 0) return [];
  const pool = new Map<string, T>();
  const waiting = new Map<string, T>();
  const perSession = new Map<string, number>();
  const share = Math.max(3, Math.ceil(count / 8));
  const cursors = lists.map(() => 0);

  for (let progressed = true; progressed && pool.size < count; ) {
    progressed = false;
    for (let i = 0; i < lists.length; i += 1) {
      const list = lists[i];
      while (cursors[i] < list.length && pool.size < count) {
        const doc = list[cursors[i]]();
        cursors[i] += 1;
        if (pool.has(doc.id)) continue;
        const taken = doc.session ? (perSession.get(doc.session) ?? 0) : 0;
        if (taken >= share) {
          if (!waiting.has(doc.id)) waiting.set(doc.id, doc);
          continue;
        }
        if (doc.session) perSession.set(doc.session, taken + 1);
        pool.set(doc.id, doc);
        for (const companion of companions(doc)) {
          if (!pool.has(companion.id)) {
            pool.set(companion.id, companion);
          }
        }
        progressed = true;
        break;
      }
    }
  }

  const combined: T[] = [...pool.values()];
  for (const [id, doc] of waiting) {
    if (combined.length >= count) break;
    if (!pool.has(id)) combined.push(doc);
  }
  return combined.slice(0, count);
}
