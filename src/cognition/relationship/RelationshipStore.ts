/**
 * @fileoverview SQL (Brain-backed and standalone) and in-memory persistence
 * implementations for RelationshipEngine.
 *
 * Enforces SQLite/PostgreSQL parity:
 * - Multi-tenant composite PK `(brain_id, event_id)` on provenance events
 * - PostgreSQL `INTEGER -> BIGINT` normalization for 64-bit timestamps/versions
 * - `serializeTransactionsOn(adapter)` + `withAdapterTransactionLock` on Postgres
 * - Outer optimistic CAS retry loop (max 3 retries, fresh transaction per attempt)
 * - Partial unique index preventing duplicate supersession without FKs so pruning is safe
 * - Portable ANSI amortized event pruning (every 25 inserts per pair)
 * - Zero raw user text or PII in schema or logs
 *
 * @module agentos/cognition/relationship/RelationshipStore
 */

import { v4 as uuidv4 } from 'uuid';
import {
  createStorageFeatures,
  type StorageAdapter,
  type StorageFeatures,
} from '@framers/sql-storage-adapter';
import { moduleLogger } from '../../core/logging/loggerFactory.js';
import { listedErrorFields } from '../../core/logging/events.js';
import {
  brainIndexName,
  brainTableNames,
  hasBrainMarker,
  type BrainTableNames,
} from '../memory/retrieval/store/brain-tables.js';
import {
  serializeTransactionsOn,
  withAdapterTransactionLock,
} from '../memory/retrieval/store/adapterTransactionLock.js';
import { retryLostCreate } from '../memory/retrieval/store/migrations/lost-create.js';
import { postgresIndexExists } from '../memory/retrieval/store/migrations/v2-to-v3.js';
import { isMissingTableError } from '../memory/retrieval/store/missingTable.js';
import type { Brain } from '../memory/retrieval/store/Brain.js';
import type { RelationshipDriftInput } from '../memory/mechanisms/PersonaDriftMechanism.js';
import { deriveBands, deriveStage, deriveWarmth, safeClamp } from './transitions.js';
import {
  RELATIONSHIP_EVENT_SOURCES,
  RELATIONSHIP_KEY_REGEX,
  RELATIONSHIP_REASON_CODE_REGEX,
  type ExportedRelationshipState,
  type IRelationshipStore,
  type RelationshipAxes,
  type RelationshipBand,
  type RelationshipBands,
  type RelationshipBoundary,
  type RelationshipCounterpartyKind,
  type RelationshipDeltas,
  type RelationshipEventRecord,
  type RelationshipEventSource,
  type RelationshipMilestone,
  type RelationshipProfile,
  type RelationshipSnapshot,
} from './types.js';

/** Content-safe module logger under the built-in `'library'` origin. @internal */
export const relationshipLog = moduleLogger('relationship', 'library');

const MAX_CAS_RETRIES = 3;
const PRUNE_EVERY_N_INSERTS = 25;
const VALID_SOURCES = new Set<string>(RELATIONSHIP_EVENT_SOURCES);
const VALID_DELTA_KEYS = new Set<string>([
  'trust',
  'respect',
  'affection',
  'tension',
  'customAxes',
  'addedMilestones',
  'supersededMilestones',
  'addedBoundaries',
]);

/**
 * Thrown when optimistic version CAS fails after exhausting `MAX_CAS_RETRIES` (3).
 * Registered in `LISTED_ERROR_TYPES` and `LISTED_ERROR_CODES`.
 */
export class RelationshipConcurrencyError extends Error {
  readonly code = 'RELATIONSHIP_CAS_CONFLICT' as const;

  constructor(message = 'Relationship update failed after optimistic concurrency retries.') {
    super(message);
    this.name = 'RelationshipConcurrencyError';
  }
}

export type RelationshipTableNames = Pick<
  BrainTableNames,
  'agentos_relationships' | 'agentos_relationship_events'
>;

/**
 * DDL statements for the two relationship tables and their 4 indexes.
 * Uses SQLite-friendly `INTEGER` which `Brain._normalizeDdlForDialect` and
 * `ensureRelationshipSchema` rewrite to `BIGINT` on PostgreSQL.
 */
export function relationshipSchemaSql(
  tables: RelationshipTableNames,
  prefix = '',
): string[] {
  const idxRelErasure = brainIndexName(prefix, 'agentos_rel_erasure');
  const idxEventsPairTime = brainIndexName(prefix, 'agentos_rel_events_pair_time');
  const idxEventsErasure = brainIndexName(prefix, 'agentos_rel_events_erasure');
  const idxEventsSupersedes = brainIndexName(prefix, 'agentos_rel_events_supersedes');

  return [
    `
CREATE TABLE IF NOT EXISTS ${tables.agentos_relationships} (
  brain_id          TEXT    NOT NULL,
  agent_id          TEXT    NOT NULL,
  counterparty_kind TEXT    NOT NULL CHECK (counterparty_kind IN ('user', 'agent')),
  counterparty_id   TEXT    NOT NULL,
  trust             REAL    NOT NULL DEFAULT 50 CHECK (trust >= 0 AND trust <= 100),
  respect           REAL    NOT NULL DEFAULT 50 CHECK (respect >= 0 AND respect <= 100),
  affection         REAL    NULL     CHECK (affection IS NULL OR (affection >= 0 AND affection <= 100)),
  tension           REAL    NOT NULL DEFAULT 0  CHECK (tension >= 0 AND tension <= 100),
  custom_axes_json  TEXT    NOT NULL DEFAULT '{}',
  bands_json        TEXT    NOT NULL DEFAULT '{}',
  milestones_json   TEXT    NOT NULL DEFAULT '[]',
  boundaries_json   TEXT    NOT NULL DEFAULT '[]',
  version           INTEGER NOT NULL DEFAULT 1,
  last_source       TEXT    NOT NULL DEFAULT 'system' CHECK (last_source IN ('lexicon', 'system', 'user', 'operator', 'evaluator')),
  last_reason_code  TEXT    NOT NULL DEFAULT 'init'   CHECK (length(last_reason_code) >= 1 AND length(last_reason_code) <= 64),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (brain_id, agent_id, counterparty_kind, counterparty_id),
  CHECK (length(trim(brain_id)) > 0 AND length(trim(agent_id)) > 0 AND length(trim(counterparty_id)) > 0)
);

CREATE INDEX IF NOT EXISTS ${idxRelErasure}
  ON ${tables.agentos_relationships} (brain_id, counterparty_kind, counterparty_id);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.agentos_relationship_events} (
  event_id            TEXT    NOT NULL,
  brain_id            TEXT    NOT NULL,
  agent_id            TEXT    NOT NULL,
  counterparty_kind   TEXT    NOT NULL CHECK (counterparty_kind IN ('user', 'agent')),
  counterparty_id     TEXT    NOT NULL,
  source              TEXT    NOT NULL CHECK (source IN ('lexicon', 'system', 'user', 'operator', 'evaluator')),
  reason_code         TEXT    NOT NULL CHECK (length(reason_code) >= 1 AND length(reason_code) <= 64),
  deltas_json         TEXT    NOT NULL,
  supersedes_event_id TEXT    NULL,
  created_at          INTEGER NOT NULL,
  PRIMARY KEY (brain_id, event_id),
  CHECK (length(trim(brain_id)) > 0 AND length(trim(agent_id)) > 0 AND length(trim(counterparty_id)) > 0)
);

CREATE INDEX IF NOT EXISTS ${idxEventsPairTime}
  ON ${tables.agentos_relationship_events} (brain_id, agent_id, counterparty_kind, counterparty_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ${idxEventsErasure}
  ON ${tables.agentos_relationship_events} (brain_id, counterparty_kind, counterparty_id);

CREATE UNIQUE INDEX IF NOT EXISTS ${idxEventsSupersedes}
  ON ${tables.agentos_relationship_events} (brain_id, supersedes_event_id)
  WHERE supersedes_event_id IS NOT NULL;
`,
  ];
}

function normalizeRelationshipDdl(sql: string, isPostgres: boolean): string {
  return isPostgres ? sql.replace(/\bINTEGER\b/g, 'BIGINT') : sql;
}

/**
 * Idempotently create relationship tables and indexes on SQLite or PostgreSQL.
 *
 * When `options.inTransaction === true` (e.g. inside `v3ToV4.up()` under `MigrationRunner`),
 * inner `retryLostCreate` is skipped so lost-create errors abort cleanly and are retried
 * by `MigrationRunner`'s outer transaction wrapper without triggering PostgreSQL `25P02`.
 */
export async function ensureRelationshipSchema(
  adapter: StorageAdapter,
  tables: RelationshipTableNames,
  prefix: string,
  isPostgres: boolean,
  options: { inTransaction: boolean } = { inTransaction: false },
): Promise<void> {
  const execStep = async (sql: string): Promise<void> => {
    const normalized = normalizeRelationshipDdl(sql, isPostgres);
    if (options.inTransaction) {
      await adapter.exec(normalized);
    } else {
      await retryLostCreate(() => adapter.exec(normalized));
    }
  };

  const relTableSql = `
CREATE TABLE IF NOT EXISTS ${tables.agentos_relationships} (
  brain_id          TEXT    NOT NULL,
  agent_id          TEXT    NOT NULL,
  counterparty_kind TEXT    NOT NULL CHECK (counterparty_kind IN ('user', 'agent')),
  counterparty_id   TEXT    NOT NULL,
  trust             REAL    NOT NULL DEFAULT 50 CHECK (trust >= 0 AND trust <= 100),
  respect           REAL    NOT NULL DEFAULT 50 CHECK (respect >= 0 AND respect <= 100),
  affection         REAL    NULL     CHECK (affection IS NULL OR (affection >= 0 AND affection <= 100)),
  tension           REAL    NOT NULL DEFAULT 0  CHECK (tension >= 0 AND tension <= 100),
  custom_axes_json  TEXT    NOT NULL DEFAULT '{}',
  bands_json        TEXT    NOT NULL DEFAULT '{}',
  milestones_json   TEXT    NOT NULL DEFAULT '[]',
  boundaries_json   TEXT    NOT NULL DEFAULT '[]',
  version           INTEGER NOT NULL DEFAULT 1,
  last_source       TEXT    NOT NULL DEFAULT 'system' CHECK (last_source IN ('lexicon', 'system', 'user', 'operator', 'evaluator')),
  last_reason_code  TEXT    NOT NULL DEFAULT 'init'   CHECK (length(last_reason_code) >= 1 AND length(last_reason_code) <= 64),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (brain_id, agent_id, counterparty_kind, counterparty_id),
  CHECK (length(trim(brain_id)) > 0 AND length(trim(agent_id)) > 0 AND length(trim(counterparty_id)) > 0)
);`;

  const eventsTableSql = `
CREATE TABLE IF NOT EXISTS ${tables.agentos_relationship_events} (
  event_id            TEXT    NOT NULL,
  brain_id            TEXT    NOT NULL,
  agent_id            TEXT    NOT NULL,
  counterparty_kind   TEXT    NOT NULL CHECK (counterparty_kind IN ('user', 'agent')),
  counterparty_id     TEXT    NOT NULL,
  source              TEXT    NOT NULL CHECK (source IN ('lexicon', 'system', 'user', 'operator', 'evaluator')),
  reason_code         TEXT    NOT NULL CHECK (length(reason_code) >= 1 AND length(reason_code) <= 64),
  deltas_json         TEXT    NOT NULL,
  supersedes_event_id TEXT    NULL,
  created_at          INTEGER NOT NULL,
  PRIMARY KEY (brain_id, event_id),
  CHECK (length(trim(brain_id)) > 0 AND length(trim(agent_id)) > 0 AND length(trim(counterparty_id)) > 0)
);`;

  await execStep(relTableSql);
  await execStep(eventsTableSql);

  const indexes: Array<{ name: string; table: string; sql: string }> = [
    {
      name: brainIndexName(prefix, 'agentos_rel_erasure'),
      table: tables.agentos_relationships,
      sql: `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'agentos_rel_erasure')}
        ON ${tables.agentos_relationships} (brain_id, counterparty_kind, counterparty_id);`,
    },
    {
      name: brainIndexName(prefix, 'agentos_rel_events_pair_time'),
      table: tables.agentos_relationship_events,
      sql: `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'agentos_rel_events_pair_time')}
        ON ${tables.agentos_relationship_events} (brain_id, agent_id, counterparty_kind, counterparty_id, created_at DESC);`,
    },
    {
      name: brainIndexName(prefix, 'agentos_rel_events_erasure'),
      table: tables.agentos_relationship_events,
      sql: `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'agentos_rel_events_erasure')}
        ON ${tables.agentos_relationship_events} (brain_id, counterparty_kind, counterparty_id);`,
    },
    {
      name: brainIndexName(prefix, 'agentos_rel_events_supersedes'),
      table: tables.agentos_relationship_events,
      sql: `CREATE UNIQUE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'agentos_rel_events_supersedes')}
        ON ${tables.agentos_relationship_events} (brain_id, supersedes_event_id)
        WHERE supersedes_event_id IS NOT NULL;`,
    },
  ];

  for (const idx of indexes) {
    if (isPostgres && (await postgresIndexExists(adapter, idx.name, idx.table))) {
      continue;
    }
    await execStep(idx.sql);
  }
}

function parseCustomAxes(raw: unknown): Record<string, number> {
  if (typeof raw !== 'string' || raw.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function parseMilestones(raw: unknown): RelationshipMilestone[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: RelationshipMilestone[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.id !== 'string' || typeof obj.label !== 'string') continue;
      const setAtMs = safeClamp(Number(obj.setAtMs), 0, Number.MAX_SAFE_INTEGER, 0);
      const source: RelationshipEventSource =
        typeof obj.source === 'string' && VALID_SOURCES.has(obj.source)
          ? (obj.source as RelationshipEventSource)
          : 'system';
      const milestone: RelationshipMilestone =
        typeof obj.supersededBy === 'string' && obj.supersededBy.length > 0
          ? Object.freeze({ id: obj.id, label: obj.label, setAtMs, source, supersededBy: obj.supersededBy })
          : Object.freeze({ id: obj.id, label: obj.label, setAtMs, source });
      out.push(milestone);
    }
    return out;
  } catch {
    return [];
  }
}

function parseBoundaries(raw: unknown): RelationshipBoundary[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: RelationshipBoundary[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.id !== 'string' || typeof obj.rule !== 'string') continue;
      out.push(
        Object.freeze({
          id: obj.id,
          rule: obj.rule,
          locked: Boolean(obj.locked),
          setAtMs: safeClamp(Number(obj.setAtMs), 0, Number.MAX_SAFE_INTEGER, 0),
        }),
      );
    }
    return out;
  } catch {
    return [];
  }
}

function parseDeltas(raw: unknown): RelationshipDeltas {
  if (typeof raw !== 'string' || raw.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const obj = parsed as Record<string, unknown>;
    const out: RelationshipDeltas = {};
    if (typeof obj.trust === 'number' && Number.isFinite(obj.trust)) out.trust = obj.trust;
    if (typeof obj.respect === 'number' && Number.isFinite(obj.respect)) out.respect = obj.respect;
    if (typeof obj.affection === 'number' && Number.isFinite(obj.affection)) out.affection = obj.affection;
    if (typeof obj.tension === 'number' && Number.isFinite(obj.tension)) out.tension = obj.tension;
    if (obj.customAxes && typeof obj.customAxes === 'object' && !Array.isArray(obj.customAxes)) {
      const ca: Record<string, number> = {};
      for (const [k, v] of Object.entries(obj.customAxes as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v)) ca[k] = v;
      }
      if (Object.keys(ca).length > 0) out.customAxes = ca;
    }
    if (Array.isArray(obj.addedMilestones)) {
      const list = obj.addedMilestones.filter((v): v is string => typeof v === 'string');
      if (list.length > 0) out.addedMilestones = list;
    }
    if (Array.isArray(obj.supersededMilestones)) {
      const list = obj.supersededMilestones.filter((v): v is string => typeof v === 'string');
      if (list.length > 0) out.supersededMilestones = list;
    }
    if (Array.isArray(obj.addedBoundaries)) {
      const list = obj.addedBoundaries.filter((v): v is string => typeof v === 'string');
      if (list.length > 0) out.addedBoundaries = list;
    }
    return out;
  } catch {
    return {};
  }
}

const VALID_BANDS = new Set<string>(['low', 'moderate', 'high']);

function parseBands(raw: unknown): RelationshipBands | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.warmth === 'string' &&
      VALID_BANDS.has(obj.warmth) &&
      typeof obj.trust === 'string' &&
      VALID_BANDS.has(obj.trust) &&
      typeof obj.respect === 'string' &&
      VALID_BANDS.has(obj.respect) &&
      typeof obj.tension === 'string' &&
      VALID_BANDS.has(obj.tension)
    ) {
      return {
        warmth: obj.warmth as RelationshipBand,
        trust: obj.trust as RelationshipBand,
        respect: obj.respect as RelationshipBand,
        tension: obj.tension as RelationshipBand,
      };
    }
    return null;
  } catch {
    return null;
  }
}

const snapshotHistoryTokens = new WeakMap<RelationshipSnapshot, string>();

function tagSnapshotHistory(snapshot: RelationshipSnapshot, token: string): RelationshipSnapshot {
  snapshotHistoryTokens.set(snapshot, token);
  return snapshot;
}

/**
 * @internal Returns the lineage history token captured when a store produced `snapshot`,
 * allowing caches to order writes by commit version within the same history while still
 * exposing legitimate lower versions after a reset or import.
 */
export function historyTokenOfSnapshot(snapshot: RelationshipSnapshot | null | undefined): string | undefined {
  return snapshot ? snapshotHistoryTokens.get(snapshot) : undefined;
}

function parseLineage(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const val = (parsed as Record<string, unknown>)._lineage;
    return typeof val === 'string' && val.length > 0 ? val : undefined;
  } catch {
    return undefined;
  }
}

function serializeBands(bands: Readonly<RelationshipBands>, lineage: string): string {
  return JSON.stringify({
    warmth: bands.warmth,
    trust: bands.trust,
    respect: bands.respect,
    tension: bands.tension,
    _lineage: lineage,
  });
}

function rowToSnapshot(row: Record<string, unknown>): RelationshipSnapshot {
  const affectionRaw = row.affection;
  const affection =
    affectionRaw === null || affectionRaw === undefined
      ? null
      : safeClamp(Number(affectionRaw), 0, 100, 50);
  const axes: RelationshipAxes = {
    trust: safeClamp(Number(row.trust), 0, 100, 50),
    respect: safeClamp(Number(row.respect), 0, 100, 50),
    affection,
    tension: safeClamp(Number(row.tension), 0, 100, 0),
  };
  const warmth = deriveWarmth(axes);
  const storedBands = parseBands(row.bands_json);
  const bands = storedBands ? deriveBands(axes, warmth, storedBands) : deriveBands(axes, warmth);
  const stage = deriveStage(axes, bands);
  const lastSource: RelationshipEventSource =
    typeof row.last_source === 'string' && VALID_SOURCES.has(row.last_source)
      ? (row.last_source as RelationshipEventSource)
      : 'system';
  const lastReasonCode =
    typeof row.last_reason_code === 'string' && RELATIONSHIP_REASON_CODE_REGEX.test(row.last_reason_code)
      ? row.last_reason_code
      : 'init';
  const createdAtMs = safeClamp(Number(row.created_at), 0, Number.MAX_SAFE_INTEGER, 0);
  const updatedAtMs = safeClamp(Number(row.updated_at), 0, Number.MAX_SAFE_INTEGER, createdAtMs);
  const version = Math.max(1, Math.floor(safeClamp(Number(row.version), 1, Number.MAX_SAFE_INTEGER, 1)));

  return Object.freeze({
    brainId: String(row.brain_id),
    agentId: String(row.agent_id),
    counterpartyKind: String(row.counterparty_kind) === 'agent' ? 'agent' : 'user',
    counterpartyId: String(row.counterparty_id),
    axes: Object.freeze(axes),
    warmth,
    stage,
    bands: Object.freeze(bands),
    disabledAxes: affection === null ? Object.freeze(['affection'] as const) : Object.freeze([]),
    customAxes: Object.freeze(parseCustomAxes(row.custom_axes_json)),
    milestones: Object.freeze(parseMilestones(row.milestones_json)),
    boundaries: Object.freeze(parseBoundaries(row.boundaries_json)),
    version,
    lastSource,
    lastReasonCode,
    createdAtMs,
    updatedAtMs,
  });
}

function rowToEvent(row: Record<string, unknown>): RelationshipEventRecord {
  const source: RelationshipEventSource =
    typeof row.source === 'string' && VALID_SOURCES.has(row.source)
      ? (row.source as RelationshipEventSource)
      : 'system';
  return Object.freeze({
    eventId: String(row.event_id),
    brainId: String(row.brain_id),
    agentId: String(row.agent_id),
    counterpartyKind: String(row.counterparty_kind) === 'agent' ? 'agent' : 'user',
    counterpartyId: String(row.counterparty_id),
    source,
    reasonCode: String(row.reason_code),
    deltas: Object.freeze(parseDeltas(row.deltas_json)),
    supersedesEventId:
      row.supersedes_event_id === null || row.supersedes_event_id === undefined
        ? null
        : String(row.supersedes_event_id),
    createdAtMs: safeClamp(Number(row.created_at), 0, Number.MAX_SAFE_INTEGER, 0),
  });
}

function validateEventForInsert(event: Omit<RelationshipEventRecord, 'eventId'>): RelationshipDeltas {
  if (!VALID_SOURCES.has(event.source)) {
    throw new TypeError(`relationship: invalid event source '${String(event.source)}'`);
  }
  if (typeof event.reasonCode !== 'string' || !RELATIONSHIP_REASON_CODE_REGEX.test(event.reasonCode)) {
    throw new TypeError(
      `relationship: reasonCode must match ${RELATIONSHIP_REASON_CODE_REGEX} (zero free text or PII)`,
    );
  }
  const rawDeltas = event.deltas as Record<string, unknown>;
  if (!rawDeltas || typeof rawDeltas !== 'object' || Array.isArray(rawDeltas)) {
    throw new TypeError('relationship: event deltas must be an object');
  }
  for (const key of Object.keys(rawDeltas)) {
    if (!VALID_DELTA_KEYS.has(key)) {
      throw new TypeError(`relationship: disallowed deltas_json key '${key}'`);
    }
  }
  const sanitized: RelationshipDeltas = {};
  for (const axis of ['trust', 'respect', 'affection', 'tension'] as const) {
    const val = rawDeltas[axis];
    if (val !== undefined) {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new TypeError(`relationship: delta '${axis}' must be a finite number`);
      }
      sanitized[axis] = val === 0 ? 0 : val;
    }
  }
  if (rawDeltas.customAxes !== undefined) {
    if (!rawDeltas.customAxes || typeof rawDeltas.customAxes !== 'object' || Array.isArray(rawDeltas.customAxes)) {
      throw new TypeError('relationship: deltas.customAxes must be a plain object');
    }
    const ca: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawDeltas.customAxes as Record<string, unknown>)) {
      if (!RELATIONSHIP_KEY_REGEX.test(k)) {
        throw new TypeError(`relationship: invalid customAxes key '${k}'`);
      }
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new TypeError(`relationship: customAxes['${k}'] delta must be a finite number`);
      }
      ca[k] = v === 0 ? 0 : v;
    }
    if (Object.keys(ca).length > 0) sanitized.customAxes = ca;
  }
  for (const listKey of ['addedMilestones', 'supersededMilestones', 'addedBoundaries'] as const) {
    const arr = rawDeltas[listKey];
    if (arr !== undefined) {
      if (!Array.isArray(arr)) {
        throw new TypeError(`relationship: deltas.${listKey} must be an array of valid IDs`);
      }
      const clean: string[] = [];
      for (const id of arr) {
        if (typeof id !== 'string' || !RELATIONSHIP_KEY_REGEX.test(id)) {
          throw new TypeError(`relationship: invalid ID in deltas.${listKey}`);
        }
        clean.push(id);
      }
      if (clean.length > 0) sanitized[listKey] = clean;
    }
  }
  return sanitized;
}

function pairCounterKey(
  brainId: string,
  agentId: string,
  counterpartyKind: RelationshipCounterpartyKind,
  counterpartyId: string,
): string {
  return JSON.stringify([brainId, agentId, counterpartyKind, counterpartyId]);
}

function parseEventVersion(eventId: string): number | null {
  const match = /^(\d{12})-/.exec(eventId);
  if (!match) return null;
  const v = Number(match[1]);
  return Number.isSafeInteger(v) && v >= 1 ? v : null;
}

interface SqlTarget {
  readonly adapter: StorageAdapter;
  readonly features: StorageFeatures;
  readonly tables: RelationshipTableNames;
  runTransaction<T>(fn: (trx: StorageAdapter) => Promise<T>): Promise<T>;
  getHistoryToken?(
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
  ): string;
}

/** Shared SQL implementation used by both BrainRelationshipStore and SqlRelationshipStore. */
abstract class BaseSqlRelationshipStore implements IRelationshipStore {
  readonly persistence = 'sql' as const;
  private readonly insertCounts = new Map<string, number>();

  abstract get dialect(): 'sqlite' | 'postgres';
  protected abstract resolveTarget(): Promise<SqlTarget>;

  async getSnapshot(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
  ): Promise<RelationshipSnapshot | null> {
    const target = await this.resolveTarget();
    const row = await target.adapter.get<Record<string, unknown>>(
      `SELECT * FROM ${target.tables.agentos_relationships}
        WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?`,
      [brainId, agentId, counterpartyKind, counterpartyId],
    );
    if (!row) return null;
    const snap = rowToSnapshot(row);
    const brainToken = target.getHistoryToken?.(agentId, counterpartyKind, counterpartyId) ?? '';
    const rowLineage = parseLineage(row.bands_json) ?? '';
    return tagSnapshotHistory(snap, `${brainToken}|${rowLineage}`);
  }

  async applyTransition(params: {
    brainId: string;
    agentId: string;
    counterpartyKind: RelationshipCounterpartyKind;
    counterpartyId: string;
    createDefault: (nowMs: number) => RelationshipSnapshot;
    supersedeEventId?: string;
    compute: (
      current: RelationshipSnapshot,
      supersededEvent?: RelationshipEventRecord,
    ) => {
      next: RelationshipSnapshot;
      event: Omit<RelationshipEventRecord, 'eventId'> | null;
      skipWrite: boolean;
    };
    maxEventsPerPair: number;
    retentionDays?: number;
    nowMs: number;
  }): Promise<{ snapshot: RelationshipSnapshot; event: RelationshipEventRecord | null; casRetries: number }> {
    const target = await this.resolveTarget();
    const { brainId, agentId, counterpartyKind, counterpartyId } = params;

    for (let attempt = 0; attempt <= MAX_CAS_RETRIES; attempt += 1) {
      const outcome = await target.runTransaction(async (trx) => {
        const lockSuffix = target.features.dialect.name === 'postgres' ? ' FOR UPDATE' : '';
        const existingRow = await trx.get<Record<string, unknown>>(
          `SELECT * FROM ${target.tables.agentos_relationships}
            WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?${lockSuffix}`,
          [brainId, agentId, counterpartyKind, counterpartyId],
        );

        let supersededEvent: RelationshipEventRecord | undefined;
        if (params.supersedeEventId !== undefined) {
          const targetRow = await trx.get<Record<string, unknown>>(
            `SELECT * FROM ${target.tables.agentos_relationship_events}
              WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ? AND event_id = ?`,
            [brainId, agentId, counterpartyKind, counterpartyId, params.supersedeEventId],
          );
          if (!targetRow) {
            throw new Error(
              `Relationship event '${params.supersedeEventId}' was not found or has been pruned.`,
            );
          }
          const alreadySuperseded = await trx.get<Record<string, unknown>>(
            `SELECT 1 AS found FROM ${target.tables.agentos_relationship_events}
              WHERE brain_id = ? AND supersedes_event_id = ? LIMIT 1`,
            [brainId, params.supersedeEventId],
          );
          if (alreadySuperseded) {
            throw new Error(
              `Relationship event '${params.supersedeEventId}' has already been superseded.`,
            );
          }
          supersededEvent = rowToEvent(targetRow);
        }

        const current = existingRow ? rowToSnapshot(existingRow) : params.createDefault(params.nowMs);
        const computed = params.compute(current, supersededEvent);

        if (computed.skipWrite || !computed.event) {
          return { conflict: false as const, snapshot: computed.next, event: null, lineage: null };
        }

        const sanitizedDeltas = validateEventForInsert(computed.event);
        const nextVersion = existingRow ? current.version + 1 : 1;
        const eventId = `${String(nextVersion).padStart(12, '0')}-${uuidv4()}`;
        const lineage = existingRow ? (parseLineage(existingRow.bands_json) ?? uuidv4()) : uuidv4();
        const serializedBands = serializeBands(computed.next.bands, lineage);

        if (!existingRow) {
          const cols = [
            'brain_id',
            'agent_id',
            'counterparty_kind',
            'counterparty_id',
            'trust',
            'respect',
            'affection',
            'tension',
            'custom_axes_json',
            'bands_json',
            'milestones_json',
            'boundaries_json',
            'version',
            'last_source',
            'last_reason_code',
            'created_at',
            'updated_at',
          ];
          const insertSql = target.features.dialect.insertOrIgnore(
            target.tables.agentos_relationships,
            cols,
            cols.map(() => '?'),
          );
          const insertRes = await trx.run(insertSql, [
            brainId,
            agentId,
            counterpartyKind,
            counterpartyId,
            computed.next.axes.trust,
            computed.next.axes.respect,
            computed.next.axes.affection,
            computed.next.axes.tension,
            JSON.stringify(computed.next.customAxes),
            serializedBands,
            JSON.stringify(computed.next.milestones),
            JSON.stringify(computed.next.boundaries),
            1,
            computed.next.lastSource,
            computed.next.lastReasonCode,
            computed.next.createdAtMs,
            computed.next.updatedAtMs,
          ]);
          if (insertRes.changes === 0) {
            return { conflict: true as const };
          }
        } else {
          // Match both version and raw bands_json (which carries _lineage) so a concurrent import
          // or external rewrite at the same version triggers CAS retry rather than being overwritten.
          const existingBandsRaw =
            typeof existingRow.bands_json === 'string' ? existingRow.bands_json : null;
          const updateRes = await trx.run(
            `UPDATE ${target.tables.agentos_relationships}
                SET trust = ?, respect = ?, affection = ?, tension = ?,
                    custom_axes_json = ?, bands_json = ?, milestones_json = ?, boundaries_json = ?,
                    version = version + 1, last_source = ?, last_reason_code = ?, updated_at = ?
              WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?
                AND version = ? AND ${existingBandsRaw !== null ? 'bands_json = ?' : 'bands_json IS NULL'}`,
            [
              computed.next.axes.trust,
              computed.next.axes.respect,
              computed.next.axes.affection,
              computed.next.axes.tension,
              JSON.stringify(computed.next.customAxes),
              serializedBands,
              JSON.stringify(computed.next.milestones),
              JSON.stringify(computed.next.boundaries),
              computed.next.lastSource,
              computed.next.lastReasonCode,
              computed.next.updatedAtMs,
              brainId,
              agentId,
              counterpartyKind,
              counterpartyId,
              current.version,
              ...(existingBandsRaw !== null ? [existingBandsRaw] : []),
            ],
          );
          if (updateRes.changes === 0) {
            return { conflict: true as const };
          }
        }

        await trx.run(
          `INSERT INTO ${target.tables.agentos_relationship_events} (
             event_id, brain_id, agent_id, counterparty_kind, counterparty_id,
             source, reason_code, deltas_json, supersedes_event_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            eventId,
            brainId,
            agentId,
            counterpartyKind,
            counterpartyId,
            computed.event.source,
            computed.event.reasonCode,
            JSON.stringify(sanitizedDeltas),
            computed.event.supersedesEventId ?? null,
            computed.event.createdAtMs,
          ],
        );

        const brainToken = target.getHistoryToken?.(agentId, counterpartyKind, counterpartyId) ?? '';
        const persistedSnapshot: RelationshipSnapshot = tagSnapshotHistory(
          Object.freeze({
            ...computed.next,
            version: nextVersion,
          }),
          `${brainToken}|${lineage}`,
        );
        const persistedEvent: RelationshipEventRecord = Object.freeze({
          ...computed.event,
          eventId,
          deltas: Object.freeze(sanitizedDeltas),
        });
        return {
          conflict: false as const,
          snapshot: persistedSnapshot,
          event: persistedEvent,
          lineage,
        };
      });

      if (outcome.conflict) {
        if (attempt === MAX_CAS_RETRIES) {
          throw new RelationshipConcurrencyError(
            `Relationship optimistic concurrency conflict after ${MAX_CAS_RETRIES} retries.`,
          );
        }
        continue;
      }

      if (outcome.event !== null && outcome.lineage !== null) {
        const committedLineage = outcome.lineage;
        const key = pairCounterKey(brainId, agentId, counterpartyKind, counterpartyId);
        const count = (this.insertCounts.get(key) ?? 0) + 1;
        this.insertCounts.set(key, count);
        if (count % PRUNE_EVERY_N_INSERTS === 0) {
          try {
            // Run pruning in its own post-commit transaction so a prune failure never rolls back
            // the committed transition, while locking the snapshot row first (matching merge/reset
            // lock order) and verifying lineage so imported/reset histories are never pruned.
            await target.runTransaction(async (pruneTrx) => {
              const lockSuffix = target.features.dialect.name === 'postgres' ? ' FOR UPDATE' : '';
              const snapRow = await pruneTrx.get<{ bands_json: unknown }>(
                `SELECT bands_json FROM ${target.tables.agentos_relationships}
                  WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?${lockSuffix}`,
                [brainId, agentId, counterpartyKind, counterpartyId],
              );
              if (!snapRow || parseLineage(snapRow.bands_json) !== committedLineage) {
                return;
              }
              if (params.retentionDays !== undefined && Number.isFinite(params.retentionDays)) {
                const cutoffMs = params.nowMs - params.retentionDays * 86_400_000;
                await pruneTrx.run(
                  `DELETE FROM ${target.tables.agentos_relationship_events}
                    WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ? AND created_at < ?`,
                  [brainId, agentId, counterpartyKind, counterpartyId, cutoffMs],
                );
              }
              await pruneTrx.run(
                `DELETE FROM ${target.tables.agentos_relationship_events}
                  WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?
                    AND event_id NOT IN (
                      SELECT event_id FROM ${target.tables.agentos_relationship_events}
                       WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?
                       ORDER BY created_at DESC, event_id DESC
                       LIMIT ?
                    )`,
                [
                  brainId,
                  agentId,
                  counterpartyKind,
                  counterpartyId,
                  brainId,
                  agentId,
                  counterpartyKind,
                  counterpartyId,
                  params.maxEventsPerPair,
                ],
              );
            });
          } catch (error) {
            relationshipLog.warn('relationship.storage_failed', {
              operation: 'prune',
              ...listedErrorFields(error),
            });
          }
        }
      }

      return { snapshot: outcome.snapshot, event: outcome.event, casRetries: attempt };
    }

    throw new RelationshipConcurrencyError();
  }

  async listEvents(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    opts?: { limit?: number; sinceMs?: number },
  ): Promise<RelationshipEventRecord[]> {
    const target = await this.resolveTarget();
    const limit =
      opts?.limit !== undefined && Number.isInteger(opts.limit) && opts.limit > 0
        ? opts.limit
        : 200;
    const params: unknown[] = [brainId, agentId, counterpartyKind, counterpartyId];
    let sql = `SELECT * FROM ${target.tables.agentos_relationship_events}
                WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?`;
    if (opts?.sinceMs !== undefined && Number.isFinite(opts.sinceMs)) {
      sql += ` AND created_at > ?`;
      params.push(opts.sinceMs);
    }
    sql += ` ORDER BY created_at DESC, event_id DESC LIMIT ?`;
    params.push(limit);
    const rows = await target.adapter.all<Record<string, unknown>>(sql, params);
    return rows.map(rowToEvent);
  }

  async getEvent(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    eventId: string,
  ): Promise<RelationshipEventRecord | null> {
    const target = await this.resolveTarget();
    const row = await target.adapter.get<Record<string, unknown>>(
      `SELECT * FROM ${target.tables.agentos_relationship_events}
        WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ? AND event_id = ?`,
      [brainId, agentId, counterpartyKind, counterpartyId, eventId],
    );
    return row ? rowToEvent(row) : null;
  }

  async getHistoryToken(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
  ): Promise<string> {
    const target = await this.resolveTarget();
    const row = await target.adapter.get<{ bands_json: unknown }>(
      `SELECT bands_json FROM ${target.tables.agentos_relationships}
        WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?`,
      [brainId, agentId, counterpartyKind, counterpartyId],
    );
    const brainToken = target.getHistoryToken?.(agentId, counterpartyKind, counterpartyId) ?? '';
    const rowLineage = row ? (parseLineage(row.bands_json) ?? '') : '';
    return `${brainToken}|${rowLineage}`;
  }

  async sumDeltasAfterCursor(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    sinceEventId: string,
  ): Promise<
    RelationshipDriftInput & {
      readonly lastEventId: string | null;
      readonly historyToken?: string;
    }
  > {
    const res = await this.sumDeltasSince(
      brainId,
      agentId,
      counterpartyKind,
      counterpartyId,
      0,
      sinceEventId,
    );
    return {
      trustDelta: res.trustDelta,
      affectionDelta: res.affectionDelta,
      tensionDelta: res.tensionDelta,
      respectDelta: res.respectDelta,
      lastEventId: res.lastEventId,
      ...(res.historyToken !== undefined ? { historyToken: res.historyToken } : {}),
    };
  }

  async sumDeltasSince(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    sinceMs: number,
    sinceEventId?: string,
  ): Promise<
    RelationshipDriftInput & {
      readonly lastCreatedAtMs: number;
      readonly lastEventId: string | null;
      readonly historyToken?: string;
    }
  > {
    const target = await this.resolveTarget();
    return target.runTransaction(async (trx) => {
      const snapRow = await trx.get<{ version: number | string; bands_json: unknown }>(
        `SELECT version, bands_json FROM ${target.tables.agentos_relationships}
          WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?`,
        [brainId, agentId, counterpartyKind, counterpartyId],
      );
      let effectiveSinceEventId = sinceEventId;
      if (effectiveSinceEventId !== undefined && effectiveSinceEventId.length > 0) {
        const cursorVersion = parseEventVersion(effectiveSinceEventId);
        if (cursorVersion !== null && (!snapRow || Number(snapRow.version) < cursorVersion)) {
          effectiveSinceEventId = '';
        }
      }
      const rows =
        effectiveSinceEventId !== undefined
          ? await trx.all<{ event_id: string; created_at: number | string; deltas_json: string }>(
              `SELECT event_id, created_at, deltas_json FROM ${target.tables.agentos_relationship_events}
                WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?
                  AND event_id > ?
                ORDER BY event_id ASC`,
              [brainId, agentId, counterpartyKind, counterpartyId, effectiveSinceEventId],
            )
          : await trx.all<{ event_id: string; created_at: number | string; deltas_json: string }>(
              `SELECT event_id, created_at, deltas_json FROM ${target.tables.agentos_relationship_events}
                WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?
                  AND created_at > ?
                ORDER BY created_at ASC, event_id ASC`,
              [brainId, agentId, counterpartyKind, counterpartyId, sinceMs],
            );
      let trustDelta = 0;
      let affectionDelta = 0;
      let tensionDelta = 0;
      let respectDelta = 0;
      let lastCreatedAtMs = effectiveSinceEventId === '' ? 0 : sinceMs;
      let lastEventId: string | null =
        effectiveSinceEventId !== undefined && effectiveSinceEventId.length > 0
          ? effectiveSinceEventId
          : null;
      for (const row of rows) {
        const d = parseDeltas(row.deltas_json);
        trustDelta += d.trust ?? 0;
        affectionDelta += d.affection ?? 0;
        tensionDelta += d.tension ?? 0;
        respectDelta += d.respect ?? 0;
        const createdAt = Number(row.created_at);
        const evId = String(row.event_id);
        if (createdAt > lastCreatedAtMs) lastCreatedAtMs = createdAt;
        if (lastEventId === null || evId > lastEventId) lastEventId = evId;
      }
      const brainToken = target.getHistoryToken?.(agentId, counterpartyKind, counterpartyId) ?? '';
      const rowLineage = snapRow ? (parseLineage(snapRow.bands_json) ?? '') : '';
      const historyToken = `${brainToken}|${rowLineage}`;
      return {
        trustDelta,
        affectionDelta,
        tensionDelta,
        respectDelta,
        lastCreatedAtMs,
        lastEventId,
        historyToken,
      };
    });
  }

  async resetPair(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
  ): Promise<number> {
    const target = await this.resolveTarget();
    const deleted = await target.runTransaction(async (trx) => {
      if (target.features.dialect.name === 'postgres') {
        // Lock snapshot row first to match Brain merge and prune lock order and prevent deadlocks.
        await trx.get(
          `SELECT 1 FROM ${target.tables.agentos_relationships}
            WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ? FOR UPDATE`,
          [brainId, agentId, counterpartyKind, counterpartyId],
        );
      }
      const ev = await trx.run(
        `DELETE FROM ${target.tables.agentos_relationship_events}
          WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?`,
        [brainId, agentId, counterpartyKind, counterpartyId],
      );
      const snap = await trx.run(
        `DELETE FROM ${target.tables.agentos_relationships}
          WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?`,
        [brainId, agentId, counterpartyKind, counterpartyId],
      );
      return ev.changes + snap.changes;
    });
    this.insertCounts.delete(pairCounterKey(brainId, agentId, counterpartyKind, counterpartyId));
    return deleted;
  }

  async eraseUser(
    brainId: string,
    userId: string,
  ): Promise<{ snapshotsDeleted: number; eventsDeleted: number }> {
    const target = await this.resolveTarget();
    return target.runTransaction(async (trx) => {
      if (target.features.dialect.name === 'postgres') {
        await trx.all(
          `SELECT 1 FROM ${target.tables.agentos_relationships}
            WHERE brain_id = ? AND counterparty_kind = 'user' AND counterparty_id = ?
            ORDER BY agent_id, counterparty_kind, counterparty_id FOR UPDATE`,
          [brainId, userId],
        );
      }
      const ev = await trx.run(
        `DELETE FROM ${target.tables.agentos_relationship_events}
          WHERE brain_id = ? AND counterparty_kind = 'user' AND counterparty_id = ?`,
        [brainId, userId],
      );
      const snap = await trx.run(
        `DELETE FROM ${target.tables.agentos_relationships}
          WHERE brain_id = ? AND counterparty_kind = 'user' AND counterparty_id = ?`,
        [brainId, userId],
      );
      return { snapshotsDeleted: snap.changes, eventsDeleted: ev.changes };
    });
  }

  async exportUser(
    brainId: string,
    agentId: string,
    userId: string,
  ): Promise<{ snapshot: RelationshipSnapshot | null; events: RelationshipEventRecord[] }> {
    const target = await this.resolveTarget();
    const snapRow = await target.adapter.get<Record<string, unknown>>(
      `SELECT * FROM ${target.tables.agentos_relationships}
        WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = 'user' AND counterparty_id = ?`,
      [brainId, agentId, userId],
    );
    const eventRows = await target.adapter.all<Record<string, unknown>>(
      `SELECT * FROM ${target.tables.agentos_relationship_events}
        WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = 'user' AND counterparty_id = ?
        ORDER BY created_at DESC, event_id DESC`,
      [brainId, agentId, userId],
    );
    return {
      snapshot: snapRow ? rowToSnapshot(snapRow) : null,
      events: eventRows.map(rowToEvent),
    };
  }

  async pruneExpiredEvents(
    brainId: string,
    agentId: string,
    cutoffMs: number,
    userId?: string,
  ): Promise<number> {
    const target = await this.resolveTarget();
    if (userId !== undefined) {
      const res = await target.adapter.run(
        `DELETE FROM ${target.tables.agentos_relationship_events}
          WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = 'user' AND counterparty_id = ? AND created_at < ?`,
        [brainId, agentId, userId, cutoffMs],
      );
      return res.changes;
    }
    const res = await target.adapter.run(
      `DELETE FROM ${target.tables.agentos_relationship_events}
        WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = 'user' AND created_at < ?`,
      [brainId, agentId, cutoffMs],
    );
    return res.changes;
  }

  async listHeldUserIds(brainId: string): Promise<string[]> {
    const target = await this.resolveTarget();
    const ids = new Set<string>();
    const snapRows = await target.adapter.all<{ counterparty_id: string }>(
      `SELECT DISTINCT counterparty_id FROM ${target.tables.agentos_relationships}
        WHERE brain_id = ? AND counterparty_kind = 'user'`,
      [brainId],
    );
    for (const r of snapRows) ids.add(String(r.counterparty_id));
    const eventRows = await target.adapter.all<{ counterparty_id: string }>(
      `SELECT DISTINCT counterparty_id FROM ${target.tables.agentos_relationship_events}
        WHERE brain_id = ? AND counterparty_kind = 'user'`,
      [brainId],
    );
    for (const r of eventRows) ids.add(String(r.counterparty_id));
    return [...ids];
  }
}

/**
 * Brain-backed `IRelationshipStore`.
 *
 * Accepts either a concrete `Brain` or a dynamic `() => Promise<Brain>` resolver
 * (allowing `gmi()` post-`close()` sessions to resolve a fresh Brain generation).
 * Automatically calls `serializeTransactionsOn(brain.adapter)` on PostgreSQL.
 */
export class BrainRelationshipStore extends BaseSqlRelationshipStore {
  private readonly brainOrResolver: Brain | (() => Promise<Brain>);
  private detectedDialect: 'sqlite' | 'postgres';
  private readonly serializedAdapters = new WeakSet<StorageAdapter>();

  constructor(
    brainOrResolver: Brain | (() => Promise<Brain>),
    options?: { dialectHint?: 'sqlite' | 'postgres' },
  ) {
    super();
    this.brainOrResolver = brainOrResolver;
    if (typeof brainOrResolver === 'function') {
      this.detectedDialect = options?.dialectHint ?? 'sqlite';
    } else {
      this.detectedDialect =
        brainOrResolver.features.dialect.name === 'postgres' ? 'postgres' : 'sqlite';
      this.ensureSerialized(brainOrResolver.adapter);
    }
  }

  get dialect(): 'sqlite' | 'postgres' {
    return this.detectedDialect;
  }

  private ensureSerialized(adapter: StorageAdapter): void {
    if (!this.serializedAdapters.has(adapter)) {
      serializeTransactionsOn(adapter);
      this.serializedAdapters.add(adapter);
    }
  }

  protected async resolveTarget(): Promise<SqlTarget> {
    const brain =
      typeof this.brainOrResolver === 'function'
        ? await this.brainOrResolver()
        : this.brainOrResolver;
    this.detectedDialect = brain.features.dialect.name === 'postgres' ? 'postgres' : 'sqlite';
    this.ensureSerialized(brain.adapter);
    return {
      adapter: brain.adapter,
      features: brain.features,
      tables: brain.tables,
      runTransaction: <T>(fn: (trx: StorageAdapter) => Promise<T>) => brain.transaction(fn),
      getHistoryToken: (agentId, counterpartyKind, counterpartyId) =>
        brain.getRelationshipHistoryToken(agentId, counterpartyKind, counterpartyId),
    };
  }
}

export interface SqlRelationshipStoreOptions {
  /** Optional Brain ID scope (default `'default'`). */
  brainId?: string;
  /** Optional physical table prefix (default `''`). */
  tablePrefix?: string;
  /** Lazily run `ensureRelationshipSchema(..., { inTransaction: false })` before first query (default `true`). */
  ensureSchema?: boolean;
}

/**
 * Standalone SQL `IRelationshipStore` over any `@framers/sql-storage-adapter` `StorageAdapter`
 * without requiring a `Brain`. Calls `serializeTransactionsOn(adapter)` on PostgreSQL.
 */
export class SqlRelationshipStore extends BaseSqlRelationshipStore {
  readonly dialect: 'sqlite' | 'postgres';
  readonly brainId: string;
  private readonly adapter: StorageAdapter;
  private readonly features: StorageFeatures;
  private readonly tables: RelationshipTableNames;
  private readonly prefix: string;
  private readonly shouldEnsureSchema: boolean;
  private schemaPromise: Promise<void> | null = null;

  constructor(adapter: StorageAdapter, options: SqlRelationshipStoreOptions = {}) {
    super();
    this.adapter = adapter;
    this.features = createStorageFeatures(adapter);
    this.dialect = this.features.dialect.name === 'postgres' ? 'postgres' : 'sqlite';
    this.brainId = options.brainId ?? 'default';
    this.prefix = (options.tablePrefix ?? '').toLowerCase();
    const allTables = brainTableNames(this.prefix);
    this.tables = {
      agentos_relationships: allTables.agentos_relationships,
      agentos_relationship_events: allTables.agentos_relationship_events,
    };
    this.shouldEnsureSchema = options.ensureSchema ?? true;
    serializeTransactionsOn(adapter);
  }

  /** Explicitly ensure tables and indexes exist outside a transaction. */
  async ensureSchema(): Promise<void> {
    if (!this.schemaPromise) {
      this.schemaPromise = ensureRelationshipSchema(
        this.adapter,
        this.tables,
        this.prefix,
        this.dialect === 'postgres',
        { inTransaction: false },
      ).catch((err) => {
        this.schemaPromise = null;
        throw err;
      });
    }
    await this.schemaPromise;
  }

  protected async resolveTarget(): Promise<SqlTarget> {
    if (this.shouldEnsureSchema) {
      await this.ensureSchema();
    }
    return {
      adapter: this.adapter,
      features: this.features,
      tables: this.tables,
      runTransaction: <T>(fn: (trx: StorageAdapter) => Promise<T>) =>
        withAdapterTransactionLock(this.adapter, () => this.adapter.transaction(fn)),
    };
  }
}

/**
 * Explicit non-durable in-memory `IRelationshipStore` (`persistence: 'memory'`).
 * Used for unit tests or stateless `agent()` instances without SQL storage.
 */
export class InMemoryRelationshipStore implements IRelationshipStore {
  readonly persistence = 'memory' as const;
  readonly dialect = 'memory' as const;

  private readonly snapshots = new Map<string, RelationshipSnapshot>();
  private readonly events = new Map<string, RelationshipEventRecord[]>();
  private readonly insertCounts = new Map<string, number>();
  private readonly pairLineages = new Map<string, string>();

  async getSnapshot(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
  ): Promise<RelationshipSnapshot | null> {
    return this.snapshots.get(pairCounterKey(brainId, agentId, counterpartyKind, counterpartyId)) ?? null;
  }

  async applyTransition(params: {
    brainId: string;
    agentId: string;
    counterpartyKind: RelationshipCounterpartyKind;
    counterpartyId: string;
    createDefault: (nowMs: number) => RelationshipSnapshot;
    supersedeEventId?: string;
    compute: (
      current: RelationshipSnapshot,
      supersededEvent?: RelationshipEventRecord,
    ) => {
      next: RelationshipSnapshot;
      event: Omit<RelationshipEventRecord, 'eventId'> | null;
      skipWrite: boolean;
    };
    maxEventsPerPair: number;
    retentionDays?: number;
    nowMs: number;
  }): Promise<{ snapshot: RelationshipSnapshot; event: RelationshipEventRecord | null; casRetries: number }> {
    const key = pairCounterKey(
      params.brainId,
      params.agentId,
      params.counterpartyKind,
      params.counterpartyId,
    );
    const existing = this.snapshots.get(key);
    const pairEvents = this.events.get(key) ?? [];

    let supersededEvent: RelationshipEventRecord | undefined;
    if (params.supersedeEventId !== undefined) {
      supersededEvent = pairEvents.find((e) => e.eventId === params.supersedeEventId);
      if (!supersededEvent) {
        throw new Error(
          `Relationship event '${params.supersedeEventId}' was not found or has been pruned.`,
        );
      }
      const already = pairEvents.some((e) => e.supersedesEventId === params.supersedeEventId);
      if (already) {
        throw new Error(
          `Relationship event '${params.supersedeEventId}' has already been superseded.`,
        );
      }
    }

    const current = existing ?? params.createDefault(params.nowMs);
    const computed = params.compute(current, supersededEvent);
    if (computed.skipWrite || !computed.event) {
      return { snapshot: computed.next, event: null, casRetries: 0 };
    }

    const sanitizedDeltas = validateEventForInsert(computed.event);
    const nextVersion = existing ? existing.version + 1 : 1;
    const persistedSnapshot: RelationshipSnapshot = Object.freeze({
      ...computed.next,
      version: nextVersion,
    });
    const persistedEvent: RelationshipEventRecord = Object.freeze({
      ...computed.event,
      eventId: `${String(nextVersion).padStart(12, '0')}-${uuidv4()}`,
      deltas: Object.freeze(sanitizedDeltas),
    });

    const lineage = existing ? (this.pairLineages.get(key) ?? uuidv4()) : uuidv4();
    if (!existing || !this.pairLineages.has(key)) {
      this.pairLineages.set(key, lineage);
    }
    tagSnapshotHistory(persistedSnapshot, lineage);
    this.snapshots.set(key, persistedSnapshot);
    const updatedEvents = [...pairEvents, persistedEvent];
    this.events.set(key, updatedEvents);

    const count = (this.insertCounts.get(key) ?? 0) + 1;
    this.insertCounts.set(key, count);
    if (count % PRUNE_EVERY_N_INSERTS === 0) {
      let remaining = updatedEvents;
      if (params.retentionDays !== undefined && Number.isFinite(params.retentionDays)) {
        const cutoffMs = params.nowMs - params.retentionDays * 86_400_000;
        remaining = remaining.filter((e) => e.createdAtMs >= cutoffMs);
      }
      if (remaining.length > params.maxEventsPerPair) {
        remaining = remaining
          .slice()
          .sort((a, b) => b.createdAtMs - a.createdAtMs || b.eventId.localeCompare(a.eventId))
          .slice(0, params.maxEventsPerPair);
      }
      this.events.set(key, remaining);
    }

    return { snapshot: persistedSnapshot, event: persistedEvent, casRetries: 0 };
  }

  async listEvents(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    opts?: { limit?: number; sinceMs?: number },
  ): Promise<RelationshipEventRecord[]> {
    const key = pairCounterKey(brainId, agentId, counterpartyKind, counterpartyId);
    let list = this.events.get(key) ?? [];
    if (opts?.sinceMs !== undefined && Number.isFinite(opts.sinceMs)) {
      list = list.filter((e) => e.createdAtMs > opts.sinceMs!);
    }
    const sorted = list
      .slice()
      .sort((a, b) => b.createdAtMs - a.createdAtMs || b.eventId.localeCompare(a.eventId));
    const limit =
      opts?.limit !== undefined && Number.isInteger(opts.limit) && opts.limit > 0
        ? opts.limit
        : 200;
    return sorted.slice(0, limit);
  }

  async getEvent(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    eventId: string,
  ): Promise<RelationshipEventRecord | null> {
    const key = pairCounterKey(brainId, agentId, counterpartyKind, counterpartyId);
    return (this.events.get(key) ?? []).find((e) => e.eventId === eventId) ?? null;
  }

  getHistoryToken(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
  ): string {
    return this.pairLineages.get(pairCounterKey(brainId, agentId, counterpartyKind, counterpartyId)) ?? '';
  }

  async sumDeltasAfterCursor(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    sinceEventId: string,
  ): Promise<
    RelationshipDriftInput & {
      readonly lastEventId: string | null;
      readonly historyToken?: string;
    }
  > {
    const res = await this.sumDeltasSince(
      brainId,
      agentId,
      counterpartyKind,
      counterpartyId,
      0,
      sinceEventId,
    );
    return {
      trustDelta: res.trustDelta,
      affectionDelta: res.affectionDelta,
      tensionDelta: res.tensionDelta,
      respectDelta: res.respectDelta,
      lastEventId: res.lastEventId,
      historyToken: res.historyToken,
    };
  }

  async sumDeltasSince(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    sinceMs: number,
    sinceEventId?: string,
  ): Promise<
    RelationshipDriftInput & {
      readonly lastCreatedAtMs: number;
      readonly lastEventId: string | null;
      readonly historyToken?: string;
    }
  > {
    const key = pairCounterKey(brainId, agentId, counterpartyKind, counterpartyId);
    let effectiveSinceEventId = sinceEventId;
    if (effectiveSinceEventId !== undefined && effectiveSinceEventId.length > 0) {
      const cursorVersion = parseEventVersion(effectiveSinceEventId);
      if (cursorVersion !== null) {
        const snap = this.snapshots.get(key);
        if (!snap || snap.version < cursorVersion) {
          effectiveSinceEventId = '';
        }
      }
    }
    const list = (this.events.get(key) ?? [])
      .filter((ev) =>
        effectiveSinceEventId !== undefined
          ? ev.eventId > effectiveSinceEventId
          : ev.createdAtMs > sinceMs,
      )
      .slice()
      .sort((a, b) =>
        effectiveSinceEventId !== undefined
          ? a.eventId < b.eventId
            ? -1
            : a.eventId > b.eventId
              ? 1
              : 0
          : a.createdAtMs - b.createdAtMs ||
            (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0),
      );
    let trustDelta = 0;
    let affectionDelta = 0;
    let tensionDelta = 0;
    let respectDelta = 0;
    let lastCreatedAtMs = effectiveSinceEventId === '' ? 0 : sinceMs;
    let lastEventId: string | null =
      effectiveSinceEventId !== undefined && effectiveSinceEventId.length > 0
        ? effectiveSinceEventId
        : null;
    for (const ev of list) {
      trustDelta += ev.deltas.trust ?? 0;
      affectionDelta += ev.deltas.affection ?? 0;
      tensionDelta += ev.deltas.tension ?? 0;
      respectDelta += ev.deltas.respect ?? 0;
      if (ev.createdAtMs > lastCreatedAtMs) lastCreatedAtMs = ev.createdAtMs;
      if (lastEventId === null || ev.eventId > lastEventId) lastEventId = ev.eventId;
    }
    const historyToken = this.pairLineages.get(key) ?? '';
    return {
      trustDelta,
      affectionDelta,
      tensionDelta,
      respectDelta,
      lastCreatedAtMs,
      lastEventId,
      historyToken,
    };
  }

  async resetPair(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
  ): Promise<number> {
    const key = pairCounterKey(brainId, agentId, counterpartyKind, counterpartyId);
    const evCount = this.events.get(key)?.length ?? 0;
    const snapCount = this.snapshots.has(key) ? 1 : 0;
    this.snapshots.delete(key);
    this.events.delete(key);
    this.insertCounts.delete(key);
    this.pairLineages.delete(key);
    return evCount + snapCount;
  }

  async eraseUser(
    brainId: string,
    userId: string,
  ): Promise<{ snapshotsDeleted: number; eventsDeleted: number }> {
    let snapshotsDeleted = 0;
    let eventsDeleted = 0;
    for (const [key, snap] of [...this.snapshots.entries()]) {
      if (snap.brainId === brainId && snap.counterpartyKind === 'user' && snap.counterpartyId === userId) {
        this.snapshots.delete(key);
        this.insertCounts.delete(key);
        this.pairLineages.delete(key);
        snapshotsDeleted += 1;
      }
    }
    for (const [key, list] of [...this.events.entries()]) {
      if (list.length === 0) continue;
      const sample = list[0]!;
      if (sample.brainId === brainId && sample.counterpartyKind === 'user' && sample.counterpartyId === userId) {
        eventsDeleted += list.length;
        this.events.delete(key);
      }
    }
    return { snapshotsDeleted, eventsDeleted };
  }

  async exportUser(
    brainId: string,
    agentId: string,
    userId: string,
  ): Promise<{ snapshot: RelationshipSnapshot | null; events: RelationshipEventRecord[] }> {
    const snapshot = await this.getSnapshot(brainId, agentId, 'user', userId);
    const events = await this.listEvents(brainId, agentId, 'user', userId, {
      limit: Number.MAX_SAFE_INTEGER,
    });
    return { snapshot, events };
  }

  async pruneExpiredEvents(
    brainId: string,
    agentId: string,
    cutoffMs: number,
    userId?: string,
  ): Promise<number> {
    let pruned = 0;
    for (const [key, list] of this.events.entries()) {
      const kept: RelationshipEventRecord[] = [];
      for (const ev of list) {
        const matchesScope =
          ev.brainId === brainId &&
          ev.agentId === agentId &&
          ev.counterpartyKind === 'user' &&
          (userId === undefined || ev.counterpartyId === userId);
        if (matchesScope && ev.createdAtMs < cutoffMs) {
          pruned += 1;
        } else {
          kept.push(ev);
        }
      }
      this.events.set(key, kept);
    }
    return pruned;
  }

  async listHeldUserIds(brainId: string): Promise<string[]> {
    const ids = new Set<string>();
    for (const snap of this.snapshots.values()) {
      if (snap.brainId === brainId && snap.counterpartyKind === 'user') {
        ids.add(snap.counterpartyId);
      }
    }
    for (const list of this.events.values()) {
      for (const ev of list) {
        if (ev.brainId === brainId && ev.counterpartyKind === 'user') {
          ids.add(ev.counterpartyId);
        }
      }
    }
    return [...ids];
  }
}

/** Format a snapshot + provenance events into an ID-free GDPR Art. 15/20 export payload. */
export function formatRelationshipExport(
  snapshot: RelationshipSnapshot | null,
  events: readonly RelationshipEventRecord[],
  profile?: RelationshipProfile,
): ExportedRelationshipState | null {
  if (!snapshot && events.length === 0) return null;

  const axes: RelationshipAxes = snapshot
    ? { ...snapshot.axes }
    : { trust: 50, respect: 50, affection: null, tension: 0 };
  const warmth = snapshot ? snapshot.warmth : deriveWarmth(axes);
  const stage = snapshot ? snapshot.stage : deriveStage(axes, deriveBands(axes, warmth));
  const disabledAxes: readonly ('affection')[] =
    axes.affection === null ? Object.freeze(['affection'] as const) : Object.freeze([]);
  const updatedAtMs = snapshot
    ? snapshot.updatedAtMs
    : events.reduce((max, ev) => Math.max(max, ev.createdAtMs), 0);

  const exported: ExportedRelationshipState = {
    origin: 'inferred',
    ...(profile !== undefined ? { profile } : {}),
    axes: Object.freeze(axes),
    warmth,
    stage,
    disabledAxes,
    customAxes: Object.freeze(snapshot ? { ...snapshot.customAxes } : {}),
    milestones: Object.freeze(snapshot ? snapshot.milestones.map((m) => ({ ...m })) : []),
    boundaries: Object.freeze(snapshot ? snapshot.boundaries.map((b) => ({ ...b })) : []),
    updatedAt: new Date(updatedAtMs).toISOString(),
    events: events.map((ev) => ({
      eventId: ev.eventId,
      source: ev.source,
      reasonCode: ev.reasonCode,
      deltas: Object.freeze({ ...ev.deltas }),
      supersedesEventId: ev.supersedesEventId,
      createdAt: new Date(ev.createdAtMs).toISOString(),
    })),
  };
  return exported;
}

/**
 * Cold DSAR read directly from a `Brain`'s relationship tables (works even when
 * `RelationshipEngine` is currently disabled). Gracefully returns `null` when
 * the relationship tables do not exist on a pre-v4 erasure view; rethrows genuine DB errors.
 */
export async function readBrainRelationshipExport(
  brain: Brain,
  agentId: string,
  userId: string,
  profile?: RelationshipProfile,
): Promise<ExportedRelationshipState | null> {
  try {
    const hasRel = await hasBrainMarker(brain.adapter, brain.tables.agentos_relationships);
    const hasEvents = await hasBrainMarker(brain.adapter, brain.tables.agentos_relationship_events);
    if (!hasRel && !hasEvents) return null;

    const snapRow = hasRel
      ? await brain.adapter.get<Record<string, unknown>>(
          `SELECT * FROM ${brain.tables.agentos_relationships}
            WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = 'user' AND counterparty_id = ?`,
          [brain.brainId, agentId, userId],
        )
      : null;
    const eventRows = hasEvents
      ? await brain.adapter.all<Record<string, unknown>>(
          `SELECT * FROM ${brain.tables.agentos_relationship_events}
            WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = 'user' AND counterparty_id = ?
            ORDER BY created_at DESC, event_id DESC`,
          [brain.brainId, agentId, userId],
        )
      : [];
    const snapshot = snapRow ? rowToSnapshot(snapRow) : null;
    const events = eventRows.map(rowToEvent);
    return formatRelationshipExport(snapshot, events, profile);
  } catch (error) {
    if (isMissingTableError(error)) {
      return null;
    }
    throw error;
  }
}
