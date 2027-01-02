/**
 * @file FactStore.ts
 * @description In-memory `(scope, scopeId, subjectHash, predicateHash) →
 * FactStoreEntry` map. Populated at session-ingest time by
 * `FactExtractor`; queried from `HybridRetriever` at query time.
 *
 * The store is per-case-scoped (no cross-run persistence in MVP); callers
 * that want persistent fact storage wire a SQLite-backed variant on top
 * of the same interface in a follow-up.
 *
 * @module agentos/memory/retrieval/fact-graph/FactStore
 */

import type { Fact, FactStoreEntry } from './types.js';
import {
  canonicalizeSubject,
  hashFactObject,
  hashFactSourceIds,
  hashPredicate,
  hashSubject,
  isValidPredicate,
} from './canonicalization.js';

/**
 * Builds a deterministic synthetic retrieval trace ID for a {@link Fact},
 * incorporating `subject`, `predicate`, `timestamp`, `object`, and `sourceTraceIds`
 * (when present) so simultaneous distinct facts never collapse during deduplication.
 */
export function syntheticFactRetrievalId(fact: Fact): string {
  const canonicalSubject = canonicalizeSubject(fact.subject);
  const objectPart = hashFactObject(fact.object);
  const sourcePart = hashFactSourceIds(fact.sourceTraceIds);
  return (
    `fact-graph:${hashSubject(canonicalSubject)}:${hashPredicate(fact.predicate)}:` +
    `${fact.timestamp}:${objectPart}${sourcePart ? `:${sourcePart}` : ''}`
  );
}

function sameSourceTraceIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  if (a.length === 1) return a[0] === b[0];
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  for (let i = 0; i < sortedA.length; i++) {
    if (sortedA[i] !== sortedB[i]) return false;
  }
  return true;
}

export class FactStore {
  private readonly map = new Map<string, FactStoreEntry>();

  private scopePrefix(scope: string, scopeId: string): string {
    return `${encodeURIComponent(scope)}|${encodeURIComponent(scopeId)}|`;
  }

  private keyOf(
    scope: string,
    scopeId: string,
    subjectHash: string,
    predicateHash: string,
  ): string {
    return `${this.scopePrefix(scope, scopeId)}${subjectHash}|${predicateHash}`;
  }

  /**
   * Insert or synchronize facts idempotently. Facts with predicates outside the
   * closed schema are silently dropped (matches the `FactExtractor` contract).
   * Subjects are canonicalized; the stored form carries the canonical subject.
   *
   * Re-upserting an existing `(sourceTraceIds, subject, predicate, object)` tuple
   * updates it in place rather than appending duplicate entries so repeated
   * consolidation sweeps stay O(1) in memory and keep {@link getAllTimeOrdered}
   * duplicate-free.
   */
  upsert(scope: string, scopeId: string, facts: readonly Fact[]): void {
    for (const raw of facts) {
      if (!isValidPredicate(raw.predicate)) continue;
      const subject = canonicalizeSubject(raw.subject);
      const fact: Fact = {
        ...raw,
        subject,
        sourceTraceIds: [...raw.sourceTraceIds],
      };
      const key = this.keyOf(
        scope,
        scopeId,
        hashSubject(subject),
        hashPredicate(fact.predicate),
      );
      let entry = this.map.get(key);
      if (!entry) {
        entry = { facts: [fact] };
        this.map.set(key, entry);
        continue;
      }

      const normObj = fact.object.trim().toLowerCase();
      const existingIdx = entry.facts.findIndex((existing) => {
        if (existing.object.trim().toLowerCase() !== normObj) return false;
        if (fact.sourceTraceIds.length > 0) {
          return sameSourceTraceIds(existing.sourceTraceIds, fact.sourceTraceIds);
        }
        return (
          existing.sourceTraceIds.length === 0 &&
          existing.timestamp === fact.timestamp
        );
      });

      if (existingIdx !== -1) {
        const prevTs = entry.facts[existingIdx]!.timestamp;
        entry.facts[existingIdx] = fact;
        if (prevTs !== fact.timestamp) {
          entry.facts.sort((a, b) => a.timestamp - b.timestamp);
        }
      } else {
        entry.facts.push(fact);
        entry.facts.sort((a, b) => a.timestamp - b.timestamp);
      }
    }
  }

  /**
   * Synchronize all live facts extracted from a single `traceId` for the supplied
   * `(subject, predicate)` slots, replacing any prior facts from `traceId` in those
   * buckets idempotently without disturbing facts from other traces.
   */
  replaceTraceSlotFacts(
    scope: string,
    scopeId: string,
    traceId: string,
    facts: readonly Fact[],
  ): void {
    if (!traceId || facts.length === 0) return;
    const grouped = new Map<string, Fact[]>();
    for (const raw of facts) {
      if (!isValidPredicate(raw.predicate)) continue;
      const subject = canonicalizeSubject(raw.subject);
      const key = this.keyOf(
        scope,
        scopeId,
        hashSubject(subject),
        hashPredicate(raw.predicate),
      );
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = [];
        grouped.set(key, bucket);
      }
      bucket.push({
        ...raw,
        subject,
        sourceTraceIds: [traceId],
      });
    }

    for (const [key, nextFacts] of grouped) {
      const entry = this.map.get(key);
      if (!entry) {
        const sorted = [...nextFacts].sort((a, b) => a.timestamp - b.timestamp);
        this.map.set(key, { facts: sorted });
        continue;
      }
      const others = entry.facts.filter(
        (existing) => !(existing.sourceTraceIds.length === 1 && existing.sourceTraceIds[0] === traceId),
      );
      const dedupedNext: Fact[] = [];
      const seenObj = new Set<string>();
      for (const item of nextFacts) {
        const norm = item.object.trim().toLowerCase();
        if (seenObj.has(norm)) continue;
        seenObj.add(norm);
        dedupedNext.push(item);
      }
      entry.facts = [...others, ...dedupedNext].sort((a, b) => a.timestamp - b.timestamp);
    }
  }

  /**
   * Return the latest fact for (subject, predicate) or null. Supports
   * un-canonicalized subject input (canonicalized internally). Returns
   * null for predicates outside the closed schema.
   */
  getLatest(
    scope: string,
    scopeId: string,
    subject: string,
    predicate: string,
  ): Fact | null {
    if (!isValidPredicate(predicate)) return null;
    const canonicalSubject = canonicalizeSubject(subject);
    const key = this.keyOf(
      scope,
      scopeId,
      hashSubject(canonicalSubject),
      hashPredicate(predicate),
    );
    const entry = this.map.get(key);
    if (!entry || entry.facts.length === 0) return null;
    return entry.facts[entry.facts.length - 1]!;
  }

  /**
   * Return all facts sharing the latest timestamp for `(subject, predicate)`.
   * Preserves simultaneous multi-valued facts extracted from the same session
   * (such as two distinct `visited` or `prefers` objects at identical timestamps).
   */
  getLatestAll(
    scope: string,
    scopeId: string,
    subject: string,
    predicate: string,
  ): Fact[] {
    if (!isValidPredicate(predicate)) return [];
    const canonicalSubject = canonicalizeSubject(subject);
    const key = this.keyOf(
      scope,
      scopeId,
      hashSubject(canonicalSubject),
      hashPredicate(predicate),
    );
    const entry = this.map.get(key);
    if (!entry || entry.facts.length === 0) return [];
    const latestTs = entry.facts[entry.facts.length - 1]!.timestamp;
    return entry.facts.filter((fact) => fact.timestamp === latestTs);
  }

  /**
   * Return ALL facts for a subject (across predicates), time-sorted
   * ascending. Used for temporal queries where history matters.
   */
  getAllTimeOrdered(scope: string, scopeId: string, subject: string): Fact[] {
    const canonicalSubject = canonicalizeSubject(subject);
    const subjectHash = hashSubject(canonicalSubject);
    const prefix = `${this.scopePrefix(scope, scopeId)}${subjectHash}|`;
    const out: Fact[] = [];
    for (const [k, entry] of this.map) {
      if (!k.startsWith(prefix)) continue;
      out.push(...entry.facts);
    }
    out.sort((a, b) => a.timestamp - b.timestamp);
    return out;
  }

  /**
   * GDPR hard-delete cleanup: remove every stored `Fact` whose `sourceTraceIds`
   * intersects `traceIds`, pruning empty `(scope, scopeId, subject, predicate)`
   * buckets so zero literal object or sourceSpan tokens survive trace deletion.
   *
   * @returns Number of facts removed.
   */
  deleteByTraceIds(traceIds: readonly string[]): number {
    if (!traceIds || traceIds.length === 0) return 0;
    const targets = new Set(traceIds);
    if (targets.size === 0) return 0;

    let removed = 0;
    for (const [key, entry] of [...this.map.entries()]) {
      const kept: Fact[] = [];
      for (const fact of entry.facts) {
        if (fact.sourceTraceIds.some((id) => targets.has(id))) {
          removed += 1;
        } else {
          kept.push(fact);
        }
      }
      if (kept.length === 0) {
        this.map.delete(key);
      } else if (kept.length !== entry.facts.length) {
        entry.facts = kept;
      }
    }
    return removed;
  }

  /**
   * GDPR scope cleanup: delete all stored facts belonging to exact `(scope, scopeId)`.
   *
   * @returns Number of facts removed.
   */
  deleteScope(scope: string, scopeId: string): number {
    const prefix = this.scopePrefix(scope, scopeId);
    let removed = 0;
    for (const [key, entry] of [...this.map.entries()]) {
      if (!key.startsWith(prefix)) continue;
      removed += entry.facts.length;
      this.map.delete(key);
    }
    return removed;
  }
}
