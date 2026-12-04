import { scanTagSource, type TagCandidateInput, type TagCandidateOptions } from './tagCandidates.js';
import { tagKeywordLabel, tagWordSentences } from './tagKeywords.js';
import { tagLanguageOf } from './tagLanguage.js';
import type { TagProposal } from './tagSuggestions.js';
import { compareCodePoints, normalizeTag, tagKey } from './tags.js';
import type { TagSegment } from './tokens.js';

/** Revision of the tag suggestion engine recorded with fixture scores. */
export const TAG_ENGINE_REVISION = 1;

interface PhraseWord extends TagSegment {
  key: string;
}

interface Vertex {
  frequency: number;
  degree: number;
  neighbors: Set<string>;
}

const PHRASE_LIMIT = 40;
const MAX_PHRASE_WORDS = 3;
const JOINABLE_GAP = /^[\t\p{Zs}_\p{Pd}]+$/u;
const DAMPING = 0.85;
const MAX_ITERATIONS = 30;
const CONVERGENCE = 0.0001;

function contentRuns(text: string, segments: readonly TagSegment[]): PhraseWord[][] {
  const runs: PhraseWord[][] = [];
  for (const sentence of tagWordSentences(text, segments)) {
    let run: PhraseWord[] = [];
    for (const word of sentence) {
      const key = tagKeywordLabel(word);
      if (key === null) {
        run = [];
        continue;
      }
      const previous = run.at(-1);
      if (!previous || !JOINABLE_GAP.test(text.slice(previous.end, word.start))) {
        run = [];
        runs.push(run);
      }
      run.push({ ...word, key });
    }
  }
  return runs;
}

function buildGraph(runs: readonly PhraseWord[][]): Map<string, Vertex> {
  const graph = new Map<string, Vertex>();
  for (const run of runs) {
    for (const [index, { key }] of run.entries()) {
      const vertex = graph.get(key) ?? { frequency: 0, degree: 0, neighbors: new Set<string>() };
      vertex.frequency += 1;
      vertex.degree += run.length;
      graph.set(key, vertex);
      const previous = run[index - 1]?.key;
      if (previous !== undefined && previous !== key) {
        vertex.neighbors.add(previous);
        graph.get(previous)?.neighbors.add(key);
      }
    }
  }
  return graph;
}

function rankGraph(graph: ReadonlyMap<string, Vertex>): Map<string, number> {
  let scores = new Map([...graph.keys()].map((key) => [key, 1]));
  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration += 1) {
    const next = new Map<string, number>();
    let change = 0;
    for (const [key, vertex] of graph) {
      let incoming = 0;
      for (const neighbor of vertex.neighbors) {
        const degree = graph.get(neighbor)?.neighbors.size ?? 1;
        incoming += (scores.get(neighbor) ?? 0) / degree;
      }
      const value = 1 - DAMPING + DAMPING * incoming;
      next.set(key, value);
      change = Math.max(change, Math.abs(value - (scores.get(key) ?? 0)));
    }
    scores = next;
    if (change < CONVERGENCE) break;
  }
  return scores;
}

/**
 * Ranks contiguous English body phrases by degree per occurrence and the rank of their words in the
 * co-occurrence graph. A candidate carries a normalized label and its first whole source quote.
 */
export function extractTagPhrases(item: TagCandidateInput, options: TagCandidateOptions = {}): TagProposal[] {
  if (tagLanguageOf(item.text) !== 'en') return [];
  const { text, segments } = scanTagSource(item.text, options.maxChars);
  const runs = contentRuns(text, segments);
  const graph = buildGraph(runs);
  const graphRanks = rankGraph(graph);
  const phrases = new Map<string, { label: string; quote: string; start: number; degree: number; rank: number }>();
  for (const run of runs) {
    for (const [start, first] of run.entries()) {
      const limit = Math.min(start + MAX_PHRASE_WORDS, run.length);
      for (let end = start + 1; end < limit; end += 1) {
        const quote = text.slice(first.start, run[end].end);
        const label = normalizeTag(quote);
        const key = label === null ? null : tagKey(label);
        if (label === null || key === null || phrases.has(key)) continue;
        let degree = 0;
        let rank = 0;
        for (const word of run.slice(start, end + 1)) {
          const vertex = graph.get(word.key);
          if (vertex) degree += vertex.degree / vertex.frequency;
          rank += graphRanks.get(word.key) ?? 0;
        }
        phrases.set(key, { label, quote, start: first.start, degree, rank });
      }
    }
  }
  const ranked = [...phrases.values()];
  const degreePeak = ranked.reduce((max, phrase) => Math.max(max, phrase.degree), 1);
  const rankPeak = ranked.reduce((max, phrase) => Math.max(max, phrase.rank), 1);
  const score = ({ degree, rank }: { degree: number; rank: number }): number => degree / degreePeak + rank / rankPeak;
  ranked.sort((left, right) => score(right) - score(left) || left.start - right.start
    || compareCodePoints(left.label, right.label));
  return ranked.slice(0, PHRASE_LIMIT).map(({ label, quote }) => ({ label, quotes: [quote] }));
}
