/**
 * @fileoverview Shared helpers for persisting trace metadata in SQLite-first
 * memory paths.
 *
 * The Phase 1 memory facade stores core retrieval counters in dedicated
 * columns, but richer decay state is persisted inside `memory_traces.metadata`
 * to avoid a schema expansion. These helpers keep that JSON contract
 * consistent across the facade, consolidation loop, feedback loop, and
 * agent-facing memory tools.
 *
 * @module memory/store/tracePersistence
 */

import {
  DEFAULT_TRUST_POLICY_BY_SOURCE,
  isQuarantinedFromSemanticPromotion,
  type MemorySourceType,
  type MemoryTrace,
  type MemoryTrustPolicy,
} from '../../core/types.js';
import { brainTableNames, type BrainTableNames } from './brain-tables.js';
import type { Brain } from './Brain.js';
import { runBrainTransaction } from './barrierSpan.js';
import { deleteTraceReminders, linkedReminders, reminderTables } from '../prospective/reminderRows.js';
import { sha256 } from '../../core/util/crossPlatformCrypto.js';

/**
 * Default stability for traces that do not yet have an explicit persisted
 * decay state.
 */
export const DEFAULT_TRACE_STABILITY_MS = 86_400_000;

/**
 * Default reinforcement interval for traces that do not yet have an explicit
 * persisted decay state.
 */
export const DEFAULT_TRACE_REINFORCEMENT_INTERVAL_MS = 86_400_000;

/**
 * Persisted decay state stored under `metadata.decay`.
 */
export interface PersistedDecayState {
  stability: number;
  accessCount: number;
  reinforcementInterval: number;
  nextReinforcementAt?: number;
}

/** The words `buildNaturalLanguageFtsQuery` drops from a query, unless nothing else is left. */
export const FTS_STOP_WORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'how',
  'i',
  'in',
  'is',
  'it',
  'me',
  'my',
  'of',
  'on',
  'or',
  'our',
  'the',
  'to',
  'us',
  'we',
  'what',
  'when',
  'where',
  'who',
  'why',
  'with',
  'you',
  'your',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Parse a raw `metadata` JSON string into a plain object.
 */
export function parseTraceMetadata(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Columns the standalone reader and retrieval feedback read from a trace row. */
export interface TraceRow {
  id: string;
  type: string;
  scope: string;
  content: string;
  strength: number;
  created_at: number;
  last_accessed: number | null;
  retrieval_count: number;
  tags: string;
  emotions: string;
  metadata: string;
  deleted: number;
}

/** Whether a row's metadata holds a trust policy ({@link MemoryTrace.policy}) of the shape `store()` writes. */
export function isTrustPolicy(value: unknown): value is NonNullable<MemoryTrace['policy']> {
  if (!isRecord(value)) return false;
  return (
    typeof value.usableForAuthorization === 'boolean' &&
    typeof value.usableForPersonalization === 'boolean' &&
    typeof value.usableForFactClaim === 'boolean'
  );
}

/** Whether a row's metadata holds a provenance ({@link MemoryTrace.provenance}) of the shape `store()` writes. */
export function isStoredProvenance(value: unknown): value is MemoryTrace['provenance'] {
  if (!isRecord(value)) return false;
  return typeof value.sourceType === 'string' && typeof value.sourceTimestamp === 'number' && typeof value.confidence === 'number';
}

/** The trust policy and provenance a Brain row's metadata holds, each where it has the shape `store()` writes. */
export interface RowStatement {
  policy?: NonNullable<MemoryTrace['policy']>;
  provenance?: MemoryTrace['provenance'];
}

/** Reads the policy and provenance independently so a missing field leaves the other intact. */
export function rowStatementOf(
  row: { metadata: string | null },
  metadata = parseTraceMetadata(row.metadata),
): RowStatement {
  const { policy, provenance } = metadata;
  return {
    policy: isTrustPolicy(policy) ? policy : undefined,
    provenance: isStoredProvenance(provenance) ? provenance : undefined,
  };
}

/** Copies the source's policy. An unknown source gets the external policy. */
export function defaultTracePolicy(source: MemorySourceType): MemoryTrustPolicy {
  const policies = DEFAULT_TRUST_POLICY_BY_SOURCE;
  return { ...(Object.prototype.hasOwnProperty.call(policies, source) ? policies[source] : policies.external) };
}

const USES = ['usableForAuthorization', 'usableForPersonalization', 'usableForFactClaim'] as const;

/** Where a row's words came from: the source it names, else the document it was cut from, else a user. */
function sourceOfRow(metadata: Record<string, unknown>): MemorySourceType {
  if (isStoredProvenance(metadata.provenance)) return metadata.provenance.sourceType;
  return typeof metadata.document_id === 'string' ? 'retrieved_document' : 'user_statement';
}

/**
 * What a row's words may be used for: its stored policy, else its source's default. A stored policy with a flag missing
 * or misread only takes away from that default. Words held back from facts and permissions support neither, whatever the
 * row says.
 */
export function tracePolicyOf(metadata: Record<string, unknown>, tags: unknown): MemoryTrustPolicy {
  const { policy: stored, provenance } = metadata;
  const byDefault = defaultTracePolicy(sourceOfRow(metadata));
  // A document the host filed itself does not lapse after a day, as a page fetched for one answer does.
  if (!isStoredProvenance(provenance) && typeof metadata.document_id === 'string') delete byDefault.requiresReverificationAfterMs;
  const left = (flag: (typeof USES)[number]): boolean => byDefault[flag] && !(isRecord(stored) && stored[flag] === false);
  const policy = isTrustPolicy(stored)
    ? stored
    : {
        ...byDefault,
        usableForAuthorization: left('usableForAuthorization'),
        usableForPersonalization: left('usableForPersonalization'),
        usableForFactClaim: left('usableForFactClaim'),
      };
  return isQuarantinedFromSemanticPromotion({ tags, structuredData: metadata.structuredData })
    ? { ...policy, usableForAuthorization: false, usableForFactClaim: false }
    : policy;
}

/** The columns that say where a row's words came from and what they may be used for. */
type SourcedRow = Pick<TraceRow, 'metadata' | 'tags' | 'created_at'>;

/**
 * A row's provenance: the stored one, else what its source is taken to be, dated when the row was filed (PostgreSQL
 * answers that time as text).
 */
function provenanceOfRow(row: SourcedRow, metadata: Record<string, unknown>): MemoryTrace['provenance'] {
  return isStoredProvenance(metadata.provenance)
    ? metadata.provenance
    : { sourceType: sourceOfRow(metadata), sourceTimestamp: Number(row.created_at), confidence: 1, verificationCount: 0 };
}

/**
 * The metadata of a row whose words were rewritten: it keeps only the uses that its own policy and those of `others`,
 * the rows merged into it, all permit, and lapses when the first of them does. With `byAgent` the agent chose the
 * words, which then support no permission and no claim of fact.
 */
export function withSharedUses(
  row: SourcedRow,
  { others = [], byAgent = false }: { others?: readonly SourcedRow[]; byAgent?: boolean },
): Record<string, unknown> {
  const parts = [row, ...others].map((part) => {
    const metadata = parseTraceMetadata(part.metadata);
    const policy = tracePolicyOf(metadata, part.tags);
    const provenance = provenanceOfRow(part, metadata);
    const verifiedAt = provenance.lastVerifiedAt ?? provenance.sourceTimestamp;
    return { metadata, policy, provenance, verifiedAt, lapsesAt: verifiedAt + (policy.requiresReverificationAfterMs ?? Infinity) };
  });
  const own = parts[0];
  const first = parts.reduce((a, b) => (b.lapsesAt < a.lapsesAt ? b : a));
  const policy: MemoryTrustPolicy = {
    ...own.policy,
    usableForAuthorization: !byAgent && parts.every((part) => part.policy.usableForAuthorization),
    usableForPersonalization: parts.every((part) => part.policy.usableForPersonalization),
    usableForFactClaim: !byAgent && parts.every((part) => part.policy.usableForFactClaim),
  };
  if (first !== own) {
    return {
      ...own.metadata,
      policy: { ...policy, requiresReverificationAfterMs: first.policy.requiresReverificationAfterMs },
      provenance: { ...own.provenance, lastVerifiedAt: first.verifiedAt },
    };
  }
  return USES.every((use) => own.policy[use] === policy[use]) ? own.metadata : { ...own.metadata, policy };
}

/**
 * The metadata of a row whose words were filed again from `sourceType`. The same source verifies them now, which one
 * whose word lapses (`requiresReverificationAfterMs`) needs. Another one takes the place of the stored source when it
 * permits all that the row does, and more. Otherwise the first source stays, and the metadata is returned as it is.
 */
export function withSourceAgain(
  metadata: Record<string, unknown>,
  tags: unknown,
  sourceType: MemorySourceType,
  now: number,
): Record<string, unknown> {
  const { provenance: stored } = metadata;
  if (isStoredProvenance(stored) && stored.sourceType === sourceType) {
    return { ...metadata, provenance: { ...stored, lastVerifiedAt: now, verificationCount: (stored.verificationCount ?? 0) + 1 } };
  }
  const own = tracePolicyOf(metadata, tags);
  const policy = defaultTracePolicy(sourceType);
  if (!USES.every((use) => policy[use] || !own[use]) || !USES.some((use) => policy[use] && !own[use])) return metadata;
  return { ...metadata, provenance: { sourceType, sourceTimestamp: now, confidence: 1, verificationCount: 0 }, policy };
}

/**
 * Convert a raw `memory_traces` row into a `MemoryTrace` object.
 */
export function traceOfRow(row: TraceRow, metadata = parseTraceMetadata(row.metadata)): MemoryTrace {
  let tags: string[] = [];
  try { tags = JSON.parse(row.tags); } catch { /* empty */ }

  let emotions = {};
  try { emotions = JSON.parse(row.emotions); } catch { /* empty */ }

  const entities = Array.isArray(metadata.entities) ? metadata.entities as string[] : [];
  const scopeId = typeof metadata.scopeId === 'string' ? metadata.scopeId : '';
  const decayState = readPersistedDecayState(metadata, row.retrieval_count);
  const provenance = provenanceOfRow(row, metadata);

  return {
    id: row.id,
    type: row.type as MemoryTrace['type'],
    scope: row.scope as MemoryTrace['scope'],
    scopeId,
    ...traceUsersOf(metadata),
    content: row.content,
    ...(metadata.structuredData && typeof metadata.structuredData === 'object'
      ? { structuredData: metadata.structuredData as Record<string, unknown> } : {}),
    entities,
    tags,
    provenance,
    policy: tracePolicyOf(metadata, tags),
    emotionalContext: {
      valence: 0,
      arousal: 0,
      dominance: 0,
      intensity: 0,
      gmiMood: 'neutral',
      ...emotions,
    },
    encodingStrength: row.strength,
    stability: decayState.stability,
    retrievalCount: row.retrieval_count,
    lastAccessedAt: row.last_accessed ?? row.created_at,
    accessCount: decayState.accessCount,
    reinforcementInterval: decayState.reinforcementInterval,
    ...(decayState.nextReinforcementAt !== undefined
      ? { nextReinforcementAt: decayState.nextReinforcementAt }
      : {}),
    associatedTraceIds: [],
    createdAt: row.created_at,
    updatedAt: row.created_at,
    isActive: row.deleted === 0,
  };
}

/**
 * The scope id a row's metadata names: its `scopeId` when that is a string, else `''`. Text is parsed first, and text
 * that is not a JSON object reads as naming none; an object (a JSON column a driver hands back parsed) is read as it
 * is. What `memory_traces.scope_id` is filled with where a row holds none.
 */
export function scopeIdOfMetadata(metadata: unknown): string {
  const record = typeof metadata === 'string' ? parseTraceMetadata(metadata) : metadata;
  if (!isRecord(record)) return '';
  return typeof record.scopeId === 'string' ? record.scopeId : '';
}

/** The scope id in the column, falling back to the metadata for older rows. */
export function rowScopeId(row: { scope_id?: string | null; metadata: unknown }): string {
  return row.scope_id || scopeIdOfMetadata(row.metadata);
}

/** The speaker, thread filer and distinct contributors named on a stored or cached trace. */
export function traceUsersOf(metadata: {
  turnUserId?: unknown;
  contributorIds?: unknown;
  threadFiler?: unknown;
}): Pick<MemoryTrace, 'turnUserId' | 'contributorIds' | 'threadFiler'> {
  const { turnUserId, threadFiler } = metadata;
  const contributorIds = Array.isArray(metadata.contributorIds)
    ? [...new Set(metadata.contributorIds.filter((id): id is string => typeof id === 'string'))].sort()
    : [];
  return {
    ...(typeof turnUserId === 'string' && turnUserId ? { turnUserId } : {}),
    ...(typeof threadFiler === 'string' && threadFiler ? { threadFiler } : {}),
    ...(contributorIds.length ? { contributorIds } : {}),
  };
}

/** Whose trace a row or cached trace is, including the users named in its metadata. */
export function traceOwnerOf(
  row: { scope: string; scope_id?: string | null; metadata: string | null } | MemoryTrace,
  defaultScopeId = '',
) {
  const scope = row.scope ?? 'user';
  const metadata = 'metadata' in row ? parseTraceMetadata(row.metadata) : row;
  const scopeId = 'metadata' in row ? rowScopeId({ scope_id: row.scope_id, metadata }) : row.scopeId ?? defaultScopeId;
  const named = traceUsersOf(metadata);
  return {
    key: JSON.stringify([scope, scopeId, named.turnUserId ?? '', named.threadFiler ?? '', named.contributorIds ?? []]),
    scope,
    scopeId,
    named,
  };
}

/**
 * Read the decay fields persisted under `metadata.decay`, each one only where
 * it holds a finite number, so a reader with defaults of its own fills the
 * rest (`MemoryStore` loads an absent access count as 0 and an absent
 * interval as one hour, where {@link readPersistedDecayState} gives the
 * retrieval count and one day).
 */
export function readPersistedDecayFields(
  metadata: Record<string, unknown>,
): Partial<PersistedDecayState> {
  const decay = isRecord(metadata.decay) ? metadata.decay : {};
  const stability = finiteNumber(decay.stability);
  const accessCount = finiteNumber(decay.accessCount);
  const reinforcementInterval = finiteNumber(decay.reinforcementInterval);
  const nextReinforcementAt = finiteNumber(decay.nextReinforcementAt);

  return {
    ...(stability !== undefined ? { stability } : {}),
    ...(accessCount !== undefined ? { accessCount } : {}),
    ...(reinforcementInterval !== undefined ? { reinforcementInterval } : {}),
    ...(nextReinforcementAt !== undefined ? { nextReinforcementAt } : {}),
  };
}

/**
 * Read the persisted decay state from a metadata object, applying defaults
 * when fields are absent.
 */
export function readPersistedDecayState(
  metadata: Record<string, unknown>,
  retrievalCount = 0,
): PersistedDecayState {
  const fields = readPersistedDecayFields(metadata);

  return {
    stability: fields.stability ?? DEFAULT_TRACE_STABILITY_MS,
    accessCount: fields.accessCount ?? retrievalCount,
    reinforcementInterval:
      fields.reinforcementInterval ?? DEFAULT_TRACE_REINFORCEMENT_INTERVAL_MS,
    ...(fields.nextReinforcementAt !== undefined
      ? { nextReinforcementAt: fields.nextReinforcementAt }
      : {}),
  };
}

/**
 * Merge a decay state payload into an existing metadata object.
 */
export function withPersistedDecayState(
  metadata: Record<string, unknown>,
  state: PersistedDecayState,
): Record<string, unknown> {
  const nextDecay: Record<string, unknown> = {
    stability: state.stability,
    accessCount: state.accessCount,
    reinforcementInterval: state.reinforcementInterval,
  };

  if (state.nextReinforcementAt !== undefined) {
    nextDecay.nextReinforcementAt = state.nextReinforcementAt;
  }

  return {
    ...metadata,
    decay: nextDecay,
  };
}

/**
 * Build initial metadata for a newly inserted memory trace.
 */
export function buildInitialTraceMetadata(
  baseMetadata: Record<string, unknown> = {},
  options?: {
    contentHash?: string;
    entities?: string[];
    scopeId?: string;
    stability?: number;
    accessCount?: number;
    reinforcementInterval?: number;
    nextReinforcementAt?: number;
  },
): Record<string, unknown> {
  const metadata: Record<string, unknown> = { ...baseMetadata };

  if (options?.contentHash !== undefined) {
    metadata.content_hash = options.contentHash;
  }
  if (options?.entities !== undefined) {
    metadata.entities = options.entities;
  }
  if (options?.scopeId !== undefined) {
    metadata.scopeId = options.scopeId;
  }

  return withPersistedDecayState(metadata, {
    stability: options?.stability ?? DEFAULT_TRACE_STABILITY_MS,
    accessCount: options?.accessCount ?? 0,
    reinforcementInterval:
      options?.reinforcementInterval ?? DEFAULT_TRACE_REINFORCEMENT_INTERVAL_MS,
    ...(options?.nextReinforcementAt !== undefined
      ? { nextReinforcementAt: options.nextReinforcementAt }
      : {}),
  });
}

/**
 * Compute a SHA-256 hex digest for trace content.
 */
export async function sha256Hex(content: string): Promise<string> {
  return sha256(content);
}

/**
 * Convert free-form natural language into a conservative FTS5 query.
 *
 * This avoids syntax errors when callers pass punctuation-heavy questions such
 * as "What are my workflow preferences?" into a raw `MATCH` clause.
 */
export function buildNaturalLanguageFtsQuery(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) return '';

  const rawTokens = Array.from(
    new Set(
      (trimmed.match(/[\p{L}\p{N}_]+/gu) ?? [])
        .map((token) => token.toLowerCase())
        .filter(Boolean),
    ),
  );

  if (rawTokens.length === 0) {
    return '';
  }

  const filteredTokens = rawTokens.filter(
    (token) => token.length > 1 && !FTS_STOP_WORDS.has(token),
  );
  const tokens = filteredTokens.length > 0 ? filteredTokens : rawTokens;

  return tokens.map((token) => `${token}*`).join(' OR ');
}

/**
 * One binding of `value` for each `?` in an SQL fragment the full-text helpers
 * made with `?` as their query placeholder. Postgres's rank and relevance order
 * read the query text through a placeholder of their own; SQLite's read the
 * match and hold none, so a statement binds the query text once per fragment
 * on one engine and not at all on the other.
 */
export function bindingsFor(fragment: string, value: unknown): unknown[] {
  return Array.from({ length: (fragment.match(/\?/g) ?? []).length }, () => value);
}

/**
 * The `brain_meta` key of the record of a brain's scope-id form, which a brain's re-file writes
 * (`scopeIdForm.ts`, `refileBrainScopeIds`).
 */
export const SCOPE_ID_FORM_KEY = 'scope_id_form';

/** The record's value for a brain whose `user` and `persona` scope ids hold the encoded form. */
export const ENCODED_SCOPE_ID_FORM = 'encoded';

/** Whether a brain holds the record of the encoded scope-id form ({@link SCOPE_ID_FORM_KEY} in `brain_meta`). */
export async function holdsEncodedScopeIdForm(
  db: Pick<SnapshotDb, 'get'>,
  brainId: string,
  metaTable = 'brain_meta',
): Promise<boolean> {
  const record = await db.get<{ value: string }>(`SELECT value FROM ${metaTable} WHERE brain_id = ? AND key = ?`, [
    brainId,
    SCOPE_ID_FORM_KEY,
  ]);
  return record?.value === ENCODED_SCOPE_ID_FORM;
}

/**
 * A `memory_traces` row as a ledger row's before-state holds it: every column but the embedding. A restore keeps the
 * row's embedding where the row holds the snapshot's content ({@link writeTraceSnapshot}); a trace restored to other
 * content regains a vector when it is next written (as `memory_update` clears it when the content changes).
 */
export interface TraceSnapshot {
  id: string;
  type: string;
  scope: string;
  scopeId: string;
  content: string;
  strength: number;
  createdAt: number;
  lastAccessed: number | null;
  retrievalCount: number;
  tags: string;
  emotions: string;
  metadata: string;
  deleted: 0 | 1;
  /**
   * The form of the brain's `user` and `persona` scope ids when the snapshot was read: `'encoded'` once a learning
   * layer re-filed the brain ({@link SCOPE_ID_FORM_KEY}), else `'plain'`. `Memory.restoreTrace` writes a plain
   * snapshot into a brain re-filed since under the encoded id, as the re-file wrote the row: there a plain id that
   * holds a `/` reads as a namespaced user's (`team/ana` names user `ana` of namespace `team`). Unset, a restore writes
   * the scope id as the snapshot holds it.
   */
  scopeIdForm?: 'plain' | 'encoded';
  /** The rows of the reminders that came from the trace, without their cue vectors; unset when it has none. */
  reminders?: Array<Record<string, unknown>>;
}

/** The calls of a storage adapter, a Brain or a transaction the snapshot helpers use. */
export interface SnapshotDb {
  tables?: BrainTableNames;
  get<T>(sql: string, params?: unknown[]): Promise<T | null | undefined>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  all?<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

/**
 * Collects `(loserTraceId -> Set<factKey>)` ownership links from both `meta.supersedes`
 * and `meta.supersededSlotLinks`, ignoring losers in `deletedSet`.
 */
export function collectSlotOwnershipFromMetadata(
  meta: Record<string, unknown>,
  deletedSet: ReadonlySet<string>,
  targetMap: Map<string, Set<string>>,
): void {
  const addLink = (loserId: unknown, factKey: unknown): void => {
    if (
      typeof loserId === 'string' &&
      loserId.length > 0 &&
      !deletedSet.has(loserId) &&
      typeof factKey === 'string' &&
      factKey.length > 0
    ) {
      let bucket = targetMap.get(loserId);
      if (!bucket) {
        bucket = new Set();
        targetMap.set(loserId, bucket);
      }
      bucket.add(factKey);
    }
  };

  if (Array.isArray(meta.supersedes)) {
    for (const entry of meta.supersedes) {
      if (isRecord(entry)) {
        addLink(entry.traceId, entry.factKey);
      }
    }
  }
  if (Array.isArray(meta.supersededSlotLinks)) {
    for (const link of meta.supersededSlotLinks) {
      if (isRecord(link)) {
        addLink(link.traceId, link.factKey);
      }
    }
  }
}

/**
 * Scrubs references to `deletedSet` from a parsed trace `metadata` object in place:
 * - Removes `supersedes[]` entries naming any deleted `traceId` OR `currentTraceId`
 *   (erasing literal `previousValue` and carried `currentValue` across multi-hop chains).
 * - Removes `supersededSlotLinks[]` entries naming any deleted `traceId`.
 * - Clears `supersededBy` and `supersededAt` when `supersededBy` names a deleted winner.
 * - Releases `supersededSlots` keys released by deleted winners unless another surviving winner still holds that slot.
 * - Removes deleted IDs from `provenance.contradictedBy`.
 *
 * @returns `true` if `meta` was mutated and needs to be persisted.
 */
export function scrubSupersessionFromMetadataObject(
  rowId: string,
  meta: Record<string, unknown>,
  deletedSet: ReadonlySet<string>,
  releasedSlotsByLoser?: ReadonlyMap<string, ReadonlySet<string>>,
  stillHeldSlotsByLoser?: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  let changed = false;

  if (Array.isArray(meta.supersedes)) {
    const filtered = meta.supersedes.filter((entry) => {
      if (!isRecord(entry) || typeof entry.traceId !== 'string') return false;
      if (deletedSet.has(entry.traceId)) return false;
      if (typeof entry.currentTraceId === 'string' && deletedSet.has(entry.currentTraceId)) {
        return false;
      }
      return true;
    });
    if (filtered.length !== meta.supersedes.length) {
      changed = true;
      if (filtered.length === 0) {
        delete meta.supersedes;
      } else {
        meta.supersedes = filtered;
      }
    }
  }

  if (Array.isArray(meta.supersededSlotLinks)) {
    const filteredLinks = meta.supersededSlotLinks.filter((link) => {
      if (!isRecord(link) || typeof link.traceId !== 'string' || typeof link.factKey !== 'string') {
        return false;
      }
      return !deletedSet.has(link.traceId);
    });
    if (filteredLinks.length !== meta.supersededSlotLinks.length) {
      changed = true;
      if (filteredLinks.length === 0) {
        delete meta.supersededSlotLinks;
      } else {
        meta.supersededSlotLinks = filteredLinks;
      }
    }
  }

  if (typeof meta.supersededBy === 'string' && deletedSet.has(meta.supersededBy)) {
    delete meta.supersededBy;
    delete meta.supersededAt;
    changed = true;
  }

  const releasedSlots = releasedSlotsByLoser?.get(rowId);
  if (releasedSlots && releasedSlots.size > 0 && Array.isArray(meta.supersededSlots)) {
    const stillHeld = stillHeldSlotsByLoser?.get(rowId);
    const filteredSlots = meta.supersededSlots.filter(
      (slot): slot is string =>
        typeof slot === 'string' && !(releasedSlots.has(slot) && !stillHeld?.has(slot)),
    );
    if (filteredSlots.length !== meta.supersededSlots.length) {
      changed = true;
      if (filteredSlots.length === 0) {
        delete meta.supersededSlots;
      } else {
        meta.supersededSlots = filteredSlots;
      }
    }
  }

  if (isRecord(meta.provenance) && Array.isArray(meta.provenance.contradictedBy)) {
    const prev = meta.provenance.contradictedBy;
    const filtered = prev.filter(
      (id): id is string => typeof id === 'string' && !deletedSet.has(id),
    );
    if (filtered.length !== prev.length) {
      changed = true;
      const nextProv: Record<string, unknown> = { ...meta.provenance };
      if (filtered.length === 0) {
        delete nextProv.contradictedBy;
      } else {
        nextProv.contradictedBy = filtered;
      }
      meta.provenance = nextProv;
    }
  }

  return changed;
}

/** Optional output collector populated by {@link deleteTraceRows} during durable GDPR scrubbing. */
export interface DeleteTraceRowsScrubReport {
  scrubbedSurvivorIds: Set<string>;
  releasedSlotsByLoser: Map<string, Set<string>>;
  stillHeldSlotsByLoser: Map<string, Set<string>>;
}

const SURVIVOR_SCAN_PAGE_SIZE = 400;

/** Tombstones a trace and removes its reminders in the same transaction. */
export async function softDeleteTraceRow(
  brain: Brain,
  id: string,
  guard: { sql: string; params: unknown[] } = { sql: '', params: [] },
  transaction?: Pick<SnapshotDb, 'run'>,
): Promise<{ changes: number }> {
  const write = async (db: Pick<SnapshotDb, 'run'>) => {
    const result = await db.run(
      `UPDATE ${brain.tables.memory_traces} SET deleted = 1 WHERE brain_id = ? AND id = ?${guard.sql}`,
      [brain.brainId, id, ...guard.params],
    );
    if (result.changes) await deleteTraceReminders(db, brain.tables.prospective_items, brain.brainId, [id]);
    return result;
  };
  if (transaction) return write(transaction);
  return runBrainTransaction(brain, (trx) => write(handleIn(brain, trx)));
}

/** What writes inside a Brain's transaction: SQLite routes the Brain's own statements through it, Postgres needs its handle. */
function handleIn(brain: Brain, trx: Pick<SnapshotDb, 'run' | 'get' | 'all'>): SnapshotDb {
  return brain.features?.dialect.name === 'postgres' ? trx : brain;
}

async function deleteTraceRowsInTx(
  db: Pick<SnapshotDb, 'run' | 'tables'> & Partial<Pick<SnapshotDb, 'all'>>,
  brainId: string,
  ids: readonly string[],
  tables: BrainTableNames,
  scrubReport?: DeleteTraceRowsScrubReport,
  withReminders = true,
): Promise<number> {
  const deleteBatches = async (runner: Pick<SnapshotDb, 'run'>): Promise<number> => {
    let deleted = 0;
    for (let offset = 0; offset < ids.length; offset += SURVIVOR_SCAN_PAGE_SIZE) {
      const chunk = ids.slice(offset, offset + SURVIVOR_SCAN_PAGE_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const params = [brainId, ...chunk];
      await runner.run(`DELETE FROM ${tables.retrieval_feedback} WHERE brain_id = ? AND trace_id IN (${placeholders})`, params);
      await runner.run(`UPDATE ${tables.document_chunks} SET trace_id = NULL WHERE brain_id = ? AND trace_id IN (${placeholders})`, params);
      await runner.run(
        `DELETE FROM ${tables.knowledge_edges} WHERE brain_id = ? AND (source_id IN (${placeholders}) OR target_id IN (${placeholders}))`,
        [brainId, ...chunk, ...chunk],
      );
      await runner.run(
        `DELETE FROM ${tables.knowledge_nodes} WHERE brain_id = ? AND id IN (${placeholders})`,
        params,
      );
      deleted += (await runner.run(`DELETE FROM ${tables.memory_traces} WHERE brain_id = ? AND id IN (${placeholders})`, params)).changes;
      if (withReminders) await deleteTraceReminders(runner, tables.prospective_items, brainId, chunk);
    }
    return deleted;
  };
  if (typeof db.all === 'function') {
    const deletedSet = new Set(ids);
    const releasedSlotsByLoser = scrubReport?.releasedSlotsByLoser ?? new Map<string, Set<string>>();
    const stillHeldSlotsByLoser = scrubReport?.stillHeldSlotsByLoser ?? new Map<string, Set<string>>();

    for (let offset = 0; offset < ids.length; offset += SURVIVOR_SCAN_PAGE_SIZE) {
      const chunk = ids.slice(offset, offset + SURVIVOR_SCAN_PAGE_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const targetRows = await db.all<{ id: string; metadata: string | null }>(
        `SELECT id, metadata FROM ${tables.memory_traces} WHERE brain_id = ? AND id IN (${placeholders})`,
        [brainId, ...chunk],
      );
      for (const targetRow of targetRows) {
        const targetMeta = parseTraceMetadata(targetRow.metadata);
        collectSlotOwnershipFromMetadata(targetMeta, deletedSet, releasedSlotsByLoser);
      }
    }

    const survivorWhere = `WHERE brain_id = ?
          AND id > ?
          AND (metadata LIKE ? OR metadata LIKE ? OR metadata LIKE ? OR metadata LIKE ? OR metadata LIKE ?)
        ORDER BY id ASC
        LIMIT ${SURVIVOR_SCAN_PAGE_SIZE}`;
    const likeParams = [
      '%"supersedes"%',
      '%"supersededSlotLinks"%',
      '%"supersededBy"%',
      '%"supersededSlots"%',
      '%"contradictedBy"%',
    ];

    // Pass 1 (paged): compute authoritative surviving slot ownership only when deleted traces released slots.
    if (releasedSlotsByLoser.size > 0) {
      let cursor = '';
      for (;;) {
        const page = await db.all<{ id: string; metadata: string | null }>(
          `SELECT id, metadata FROM ${tables.memory_traces} ${survivorWhere}`,
          [brainId, cursor, ...likeParams],
        );
        if (page.length === 0) break;
        for (const row of page) {
          if (deletedSet.has(row.id)) continue;
          const meta = parseTraceMetadata(row.metadata);
          collectSlotOwnershipFromMetadata(meta, deletedSet, stillHeldSlotsByLoser);
        }
        cursor = page[page.length - 1]!.id;
        if (page.length < SURVIVOR_SCAN_PAGE_SIZE) break;
      }
    }

    // Pass 2 (paged): collect surviving rows that require supersession scrubbing.
    const survivorUpdates: Array<[string, string]> = [];
    let cursor = '';
    for (;;) {
      const page = await db.all<{ id: string; metadata: string | null }>(
        `SELECT id, metadata FROM ${tables.memory_traces} ${survivorWhere}`,
        [brainId, cursor, ...likeParams],
      );
      if (page.length === 0) break;
      for (const row of page) {
        if (deletedSet.has(row.id)) continue;
        const meta = parseTraceMetadata(row.metadata);
        if (
          scrubSupersessionFromMetadataObject(
            row.id,
            meta,
            deletedSet,
            releasedSlotsByLoser,
            stillHeldSlotsByLoser,
          )
        ) {
          survivorUpdates.push([JSON.stringify(meta), row.id]);
        }
      }
      cursor = page[page.length - 1]!.id;
      if (page.length < SURVIVOR_SCAN_PAGE_SIZE) break;
    }

    for (const [nextMetaJson, survivorId] of survivorUpdates) {
      await db.run(
        `UPDATE ${tables.memory_traces} SET metadata = ? WHERE brain_id = ? AND id = ?`,
        [nextMetaJson, brainId, survivorId],
      );
      scrubReport?.scrubbedSurvivorIds.add(survivorId);
    }
  }

  return deleteBatches(db);
}

/**
 * Deletes trace rows of one brain for good, 400 ids a statement, scrubbing any
 * supersession provenance (`supersedes[]`, `supersededSlotLinks[]`, `supersededBy`,
 * `supersededSlots`, `provenance.contradictedBy`) on surviving rows first inside an
 * atomic transaction. It removes linked reminders and feedback and unlinks document chunks.
 *
 * @returns How many trace rows it deleted.
 */
export async function deleteTraceRows(
  db: Pick<SnapshotDb, 'run' | 'tables'> & Partial<Pick<SnapshotDb, 'all'>>,
  brainId: string,
  traceIds: readonly string[],
  tables: BrainTableNames = db.tables ?? brainTableNames(),
  scrubReport?: DeleteTraceRowsScrubReport,
): Promise<number> {
  const ids = [...new Set(traceIds)];
  if (ids.length === 0) return 0;
  if ('brainId' in db && 'transaction' in db) {
    const brain = db as Brain;
    const withReminders = !brain.adapter || (await reminderTables(brain)).length > 0;
    return runBrainTransaction(brain, (trx) => deleteTraceRowsInTx(handleIn(brain, trx), brainId, ids, tables, scrubReport, withReminders));
  }
  return deleteTraceRowsInTx(db, brainId, ids, tables, scrubReport);
}

/** How many times {@link readTraceSnapshot} reads a row while a re-file changes the brain's form under it. */
const SNAPSHOT_FORM_READS = 3;

/**
 * Reads one row of a brain as a snapshot, with the form its scope id was read in ({@link TraceSnapshot.scopeIdForm});
 * `undefined` when there is no such row. The record is read before the row and, while it names the plain form, after
 * it: a re-file writes the record in the transaction that moves the rows, once, so when both reads find the plain form
 * the row was read in it. A re-file that commits between them leaves the row read in either form, and the row is read
 * again.
 *
 * @throws When the brain's form changed under each of three reads of the row.
 */
export async function readTraceSnapshot(
  db: SnapshotDb,
  brainId: string,
  traceId: string,
  tables: BrainTableNames = db.tables ?? brainTableNames(),
): Promise<TraceSnapshot | undefined> {
  for (let read = 0; read < SNAPSHOT_FORM_READS; read += 1) {
    const encoded = await holdsEncodedScopeIdForm(db, brainId, tables.brain_meta);
    const row = await db.get<{
      id: string; type: string; scope: string; scope_id: string | null; content: string; strength: number;
      created_at: number; last_accessed: number | null; retrieval_count: number; tags: string; emotions: string;
      metadata: string; deleted: number;
    }>(
      `SELECT id, type, scope, scope_id, content, strength, created_at, last_accessed, retrieval_count, tags, emotions, metadata, deleted
         FROM ${tables.memory_traces} WHERE brain_id = ? AND id = ?`,
      [brainId, traceId],
    );
    if (!row) return undefined;
    const reminders = await linkedReminders(db, tables.prospective_items, brainId, traceId);
    if (!encoded && (await holdsEncodedScopeIdForm(db, brainId, tables.brain_meta))) continue;
    return {
      id: row.id,
      type: row.type,
      scope: row.scope,
      scopeId: row.scope_id ?? '',
      content: row.content,
      strength: row.strength,
      createdAt: row.created_at,
      lastAccessed: row.last_accessed ?? null,
      retrievalCount: row.retrieval_count ?? 0,
      tags: row.tags,
      emotions: row.emotions,
      metadata: row.metadata,
      deleted: row.deleted === 1 ? 1 : 0,
      scopeIdForm: encoded ? 'encoded' : 'plain',
      ...(reminders ? { reminders } : {}),
    };
  }
  throw new Error(
    `readTraceSnapshot: the scope-id form of brain ${brainId} changed under each of ${SNAPSHOT_FORM_READS} reads of trace ${traceId}`,
  );
}

/**
 * Writes a snapshot back as the row's whole state, live (`deleted = 0`). The row keeps its embedding when it holds
 * the snapshot's content (a delete taken back), so a store over the Brain loads and recalls the trace again; any other
 * row is written with no embedding, since its vector is of other text. The scope id is written as the snapshot holds
 * it; `Memory.restoreTrace` first puts a snapshot read before the brain's re-file in the encoded form
 * (`snapshotInEncodedForm` in `scopeIdForm.ts`).
 *
 * @param insertOrReplace - The dialect's `insertOrReplace` (`brain.features.dialect.insertOrReplace`).
 */
export async function writeTraceSnapshot(
  db: SnapshotDb,
  insertOrReplace: (table: string, columns: string[], values: string[], conflict: string) => string,
  brainId: string,
  snapshot: TraceSnapshot,
  tables: BrainTableNames = db.tables ?? brainTableNames(),
): Promise<void> {
  const current = await db.get<{ content: string; embedding: unknown }>(
    `SELECT content, embedding FROM ${tables.memory_traces} WHERE brain_id = ? AND id = ?`,
    [brainId, snapshot.id],
  );
  const embedding = current && current.content === snapshot.content ? current.embedding ?? null : null;
  const columns = ['brain_id', 'id', 'type', 'scope', 'content', 'embedding', 'strength', 'created_at', 'last_accessed', 'retrieval_count', 'tags', 'emotions', 'metadata', 'deleted', 'scope_id'];
  const sql = insertOrReplace(tables.memory_traces, columns, columns.map((column) => (column === 'deleted' ? '0' : '?')), 'brain_id, id');
  await db.run(sql, [
    brainId, snapshot.id, snapshot.type, snapshot.scope, snapshot.content, embedding, snapshot.strength,
    snapshot.createdAt, snapshot.lastAccessed, snapshot.retrievalCount, snapshot.tags, snapshot.emotions,
    snapshot.metadata, snapshot.scopeId,
  ]);
}

/**
 * Whether a trace's stored metadata names a user: as the second user a turn with no learner filed it for
 * (`turnUserId`), or among the users whose words a derivation summarizes (`contributorIds`). A scope delete for one
 * user takes the traces that name that user.
 */
export function traceNamesUser(raw: string | MemoryTrace | null | undefined, userId: string): boolean {
  const metadata = typeof raw === 'object' && raw ? raw : parseTraceMetadata(raw);
  if (metadata.turnUserId === userId) return true;
  const contributors = metadata.contributorIds;
  return Array.isArray(contributors) && contributors.includes(userId);
}
