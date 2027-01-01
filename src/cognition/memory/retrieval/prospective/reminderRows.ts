import type { StorageAdapter } from '@framers/sql-storage-adapter';
import type { CognitiveRetrievalOptions, MemoryScope } from '../../core/types.js';
import type { Brain } from '../store/Brain.js';
import { activeTransactionOf } from '../store/adapterTransactionLock.js';
import { heldBarrier, runBrainTransaction } from '../store/barrierSpan.js';
import { hasColumn } from '../store/migrations/v2-to-v3.js';
import type { SnapshotDb } from '../store/tracePersistence.js';
import type { ProspectiveMemoryItem, ProspectiveTriggerType } from './ProspectiveMemoryManager.js';

/** Maximum number of reminders taken from one owner's conversations. */
export const HEARD_LIMIT = 50;

interface ReminderRow {
  id: string;
  scope: MemoryScope;
  scope_id: string | null;
  heard: number | string;
  content: string;
  trigger_type: ProspectiveTriggerType;
  trigger_at: number | string | null;
  trigger_event: string | null;
  cue_text: string | null;
  cue_embedding: Uint8Array | null;
  similarity_threshold: number | null;
  importance: number;
  triggered: number | string;
  recurring: number | string;
  source_trace_id: string | null;
  tier_rank: number | null;
  created_at: number | string;
}

const ACTIVE = '(triggered = 0 OR recurring = 1)';
const columns = [
  'brain_id', 'agent_id', 'id', 'scope', 'scope_id', 'heard', 'content', 'trigger_type', 'trigger_at',
  'trigger_event', 'cue_text', 'cue_embedding', 'similarity_threshold', 'importance', 'triggered',
  'recurring', 'source_trace_id', 'tier_rank', 'created_at',
];

function dbOf(brain: Brain) {
  return brain.features.dialect.name === 'postgres' ? activeTransactionOf(brain.adapter) ?? brain : brain;
}

/** An erasure view can reach a table that has never held reminders. */
export async function reminderTables(brain: Brain): Promise<string[]> {
  const table = brain.tables.prospective_items;
  return (await hasColumn(activeTransactionOf(brain.adapter) ?? brain.adapter, table, 'agent_id')) ? [table] : [];
}

/** Inserts only while the source is live. A merge never makes a delivered reminder due again. */
export async function writeReminderRow(
  db: Pick<StorageAdapter, 'run'>,
  table: string,
  traces: string | ReadonlyMap<string, string>,
  postgres: boolean,
  row: Record<string, unknown>,
  merge = true,
): Promise<boolean> {
  const linked = row.source_trace_id != null;
  if (linked && typeof traces !== 'string' && traces.get(String(row.source_trace_id)) !== row.brain_id) return false;
  const values = columns.map((name) => row[name] ?? null);
  const heard = Number(row.heard) === 1 && row.scope_id != null;
  const owner = [row.brain_id, row.agent_id, row.scope, row.scope_id];
  if (heard && postgres) {
    // Serialize the count and trim for this owner across writers on different connections.
    await db.run('SELECT pg_advisory_xact_lock(hashtext($1))', [JSON.stringify(owner)]);
  }
  const guard = linked && typeof traces === 'string'
    ? ` WHERE EXISTS (SELECT 1 FROM ${traces} WHERE brain_id = ? AND id = ? AND deleted = 0${postgres ? ' FOR UPDATE' : ''})`
    : '';
  const conflict = merge
    ? ` ON CONFLICT (brain_id, id) DO UPDATE SET triggered = excluded.triggered
        WHERE held.agent_id = excluded.agent_id AND held.triggered = 0 AND excluded.triggered = 1`
    : '';
  const result = await db.run(
    `INSERT INTO ${table} AS held (${columns.join(', ')}) SELECT ${columns.map(() => '?').join(', ')}${guard}${conflict}`,
    guard ? [...values, row.brain_id, row.source_trace_id] : values,
  );
  if (heard && result.changes) {
    await db.run(
      `DELETE FROM ${table} WHERE brain_id = ? AND agent_id = ? AND id IN (
        SELECT id FROM ${table} WHERE brain_id = ? AND agent_id = ? AND scope = ? AND scope_id = ? AND heard = 1
        ORDER BY created_at DESC, id DESC ${postgres ? '' : 'LIMIT -1 '}OFFSET ${HEARD_LIMIT})`,
      [row.brain_id, row.agent_id, ...owner],
    );
  }
  return result.changes === 1;
}

/** Saves a new reminder before the manager makes it visible. */
export async function insertReminder(brain: Brain, agentId: string, item: ProspectiveMemoryItem): Promise<void> {
  const table = brain.tables.prospective_items;
  const postgres = brain.features.dialect.name === 'postgres';
  const insert = async (db: Pick<StorageAdapter, 'run'>) => {
    const saved = await writeReminderRow(db, table, brain.tables.memory_traces, postgres, {
      brain_id: brain.brainId, agent_id: agentId, id: item.id, scope: item.scope ?? 'user', scope_id: item.scopeId,
      heard: item.heard ? 1 : 0, content: item.content, trigger_type: item.triggerType, trigger_at: item.triggerAt,
      trigger_event: item.triggerEvent, cue_text: item.cueText,
      cue_embedding: item.cueEmbedding?.length ? brain.features.blobCodec.encode(item.cueEmbedding) : null,
      similarity_threshold: item.similarityThreshold, importance: item.importance, triggered: item.triggered ? 1 : 0,
      recurring: item.recurring ? 1 : 0, source_trace_id: item.sourceTraceId, tier_rank: item.tierRank, created_at: item.createdAt,
    }, false);
    if (!saved) throw new Error('Cannot register reminder: the source trace is missing or deleted.');
  };
  if (item.heard) await runBrainTransaction(brain, insert);
  else await insert(dbOf(brain));
}

type Scopes = NonNullable<CognitiveRetrievalOptions['scopes']>;

function visibleTo(scopes: Scopes) {
  return {
    sql: `(scope_id IS NULL${scopes.map(() => ' OR (scope = ? AND scope_id = ?)').join('')})`,
    params: scopes.flatMap(({ scope, scopeId }) => [scope, scopeId]),
  };
}

/** Reads all active rows for the host, or just the scopes of a check. */
export async function activeReminders(brain: Brain, agentId: string, scopes?: Scopes): Promise<ProspectiveMemoryItem[]> {
  return readReminders(brain, agentId, scopes, true);
}

/** A personal export also includes delivered rows. It leaves out agent-wide reminders and cue vectors. */
export async function ownedReminders(brain: Brain, agentId: string, scopes: Scopes): Promise<ProspectiveMemoryItem[]> {
  return readReminders(brain, agentId, scopes, false);
}

async function readReminders(brain: Brain, agentId: string, scopes: Scopes | undefined, active: boolean): Promise<ProspectiveMemoryItem[]> {
  const owner = scopes && visibleTo(scopes);
  const rows = await dbOf(brain).all<ReminderRow>(
    `SELECT * FROM ${brain.tables.prospective_items}
      WHERE brain_id = ? AND agent_id = ? AND ${active ? ACTIVE : 'scope_id IS NOT NULL'}${owner ? ' AND ' + owner.sql : ''} ORDER BY created_at, id`,
    [brain.brainId, agentId, ...(owner?.params ?? [])],
  );
  return rows.map((row) => ({
    id: row.id,
    scope: row.scope,
    scopeId: row.scope_id ?? undefined,
    ...(Number(row.heard) ? { heard: true } : {}),
    content: row.content,
    triggerType: row.trigger_type,
    triggerAt: row.trigger_at == null ? undefined : Number(row.trigger_at),
    triggerEvent: row.trigger_event ?? undefined,
    cueText: row.cue_text ?? undefined,
    cueEmbedding: active && row.cue_embedding ? brain.features.blobCodec.decode(row.cue_embedding) : undefined,
    similarityThreshold: row.similarity_threshold ?? undefined,
    importance: Number(row.importance),
    triggered: Number(row.triggered) === 1,
    recurring: Number(row.recurring) === 1,
    sourceTraceId: row.source_trace_id ?? undefined,
    tierRank: row.tier_rank ?? undefined,
    createdAt: Number(row.created_at),
  }));
}

function sameReminder(brain: Brain, agentId: string, item: ProspectiveMemoryItem) {
  const owned = item.scopeId !== undefined;
  return {
    sql: `brain_id = ? AND agent_id = ? AND id = ? AND ${owned ? 'scope = ? AND scope_id = ?' : 'scope_id IS NULL'}`,
    params: [brain.brainId, agentId, item.id, ...(owned ? [item.scope ?? 'user', item.scopeId!] : [])],
  };
}

/** Claims a delivery only while the row still belongs to the scope that was checked. */
export async function claimReminder(brain: Brain, agentId: string, item: ProspectiveMemoryItem): Promise<boolean> {
  const where = sameReminder(brain, agentId, item);
  const write = (db: Pick<StorageAdapter, 'run'>) => db.run(
    `UPDATE ${brain.tables.prospective_items} SET triggered = 1
      WHERE ${where.sql} AND ${item.recurring ? 'recurring = 1' : 'triggered = 0'}`,
    where.params,
  );
  // Keep a refused claim from aborting earlier deliveries in the caller's transaction.
  const nested = heldBarrier(brain.adapter) || activeTransactionOf(brain.adapter);
  const result = nested ? await runBrainTransaction(brain, write) : await write(brain);
  return result.changes === 1;
}

/** Keeps an already claimed line only while its row still has the same owner. */
export async function stillHeld(brain: Brain, agentId: string, item: ProspectiveMemoryItem): Promise<boolean> {
  const where = sameReminder(brain, agentId, item);
  return Boolean(await dbOf(brain).get(`SELECT 1 FROM ${brain.tables.prospective_items} WHERE ${where.sql}`, where.params));
}

/** Saves the replacement vector on the row that supplied the cue. */
export async function saveCue(brain: Brain, agentId: string, item: ProspectiveMemoryItem, vector: number[]): Promise<void> {
  const where = sameReminder(brain, agentId, item);
  await dbOf(brain).run(
    `UPDATE ${brain.tables.prospective_items} SET cue_embedding = ? WHERE ${where.sql} AND ${ACTIVE}`,
    [brain.features.blobCodec.encode(vector), ...where.params],
  );
}

/** Removes one reminder or all of this agent's rows, including rows this handle has never read. */
export async function deleteReminder(brain: Brain, agentId: string, id?: string): Promise<void> {
  await dbOf(brain).run(
    `DELETE FROM ${brain.tables.prospective_items} WHERE brain_id = ? AND agent_id = ?${id === undefined ? '' : ' AND id = ?'}`,
    [brain.brainId, agentId, ...(id === undefined ? [] : [id])],
  );
}

/** Whether a scope has any reminder still to be shown. */
export async function hasActiveReminder(brain: Brain, scope: string, scopeId: string): Promise<boolean> {
  return Boolean(await dbOf(brain).get(
    `SELECT 1 FROM ${brain.tables.prospective_items} WHERE brain_id = ? AND scope = ? AND scope_id = ? AND ${ACTIVE} LIMIT 1`,
    [brain.brainId, scope, scopeId],
  ));
}

/**
 * Removes all reminders of a scope, including those already delivered, whichever agent registered them.
 *
 * @returns How many rows went.
 */
export async function deleteScopeReminders(brain: Brain, scope: string, scopeId: string): Promise<number> {
  if (!(await reminderTables(brain)).length) return 0;
  const { changes } = await dbOf(brain).run(
    `DELETE FROM ${brain.tables.prospective_items} WHERE brain_id = ? AND scope = ? AND scope_id = ?`,
    [brain.brainId, scope, scopeId],
  );
  return changes;
}

/** The rows of the reminders that came from a trace, for its snapshot. A check makes their cue vectors again. */
export async function linkedReminders(
  db: Pick<SnapshotDb, 'all'>,
  table: string,
  brainId: string,
  traceId: string,
): Promise<Array<Record<string, unknown>> | undefined> {
  const kept = columns.filter((name) => name !== 'brain_id' && name !== 'cue_embedding');
  const rows = await db.all?.<Record<string, unknown>>(
    `SELECT ${kept.join(', ')} FROM ${table} WHERE brain_id = ? AND source_trace_id = ?`,
    [brainId, traceId],
  );
  return rows?.length ? rows : undefined;
}

/** Puts back the reminders of a restored trace, on the connection that restores it. */
export async function restoreReminders(
  db: Pick<StorageAdapter, 'run'>,
  brain: Brain,
  rows: ReadonlyArray<Record<string, unknown>> = [],
): Promise<void> {
  const { prospective_items: table, memory_traces: traces } = brain.tables;
  for (const row of rows) {
    await writeReminderRow(db, table, traces, brain.features.dialect.name === 'postgres', { ...row, brain_id: brain.brainId });
  }
}

/** Links the reminders of a trace to the one that stands for it from now on. */
export async function relinkReminders(brain: Brain, from: string, to: string): Promise<void> {
  await dbOf(brain).run(
    `UPDATE ${brain.tables.prospective_items} SET source_trace_id = ? WHERE brain_id = ? AND source_trace_id = ?`,
    [to, brain.brainId, from],
  );
}

/** Removes reminders linked to one batch of traces on the same connection as their deletion. */
export async function deleteTraceReminders(
  db: Pick<SnapshotDb, 'run'>,
  table: string,
  brainId: string,
  ids: readonly string[],
): Promise<void> {
  await db.run(
    `DELETE FROM ${table} WHERE brain_id = ? AND source_trace_id IN (${ids.map(() => '?').join(', ')})`,
    [brainId, ...ids],
  );
}

/** Reads owners before a scope id conversion, including scopes that have no traces. */
export async function reminderOwners(db: Required<Pick<SnapshotDb, 'all'>>, brainId: string, table: string) {
  return db.all<{ id: string; scope: MemoryScope; scope_id: string }>(
    `SELECT id, scope, scope_id FROM ${table} WHERE brain_id = ? AND scope IN ('user', 'persona') AND scope_id <> ''`,
    [brainId],
  );
}

/** Moves a whole scope, or one row when the new id can also be another row's old id. */
export async function moveReminders(
  db: Pick<SnapshotDb, 'run'>,
  table: string,
  brainId: string,
  scope: MemoryScope,
  from: string,
  to: string,
  id?: string,
): Promise<void> {
  await db.run(
    `UPDATE ${table} SET scope_id = ? WHERE brain_id = ? AND scope = ? AND scope_id = ?${id === undefined ? '' : ' AND id = ?'}`,
    [to, brainId, scope, from, ...(id === undefined ? [] : [id])],
  );
}
