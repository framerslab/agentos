/**
 * @file usageLedger.ts
 * Optional durable usage ledger for the lightweight AgentOS helper APIs.
 *
 * Library consumers can enable persistence explicitly per call/session or by
 * setting `AGENTOS_USAGE_LEDGER_PATH` / `WUNDERLAND_USAGE_LEDGER_PATH`. When disabled, helper APIs keep their
 * current behavior and do not write to disk.
 */
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { sha256Hex } from '../../core/utils/sha256.js';
import { retryLostCreate } from '../../cognition/memory/retrieval/store/migrations/lost-create.js';
import { UsageLedger } from '../../core/utils/usage/UsageLedger.js';

export interface AgentOSUsageLedgerOptions {
  /** Shared SQL usage ledger. */
  ledger?: SqlUsageLedger;
  /** @deprecated Pass a SQL ledger. Enables the default file ledger when selected. */
  enabled?: boolean;
  /** @deprecated Pass a SQL ledger to keep usage events. */
  path?: string;
  /** Session identifier used to group related helper calls. Defaults to `"global"`. */
  sessionId?: string;
  /** Optional persona identifier for callers layering persona-specific usage views. */
  personaId?: string;
  /** Optional source label such as `"generateText"` or `"agent.session.stream"`. */
  source?: string;
}

export interface AgentOSUsageEvent {
  recordedAt: string;
  sessionId: string;
  personaId?: string;
  providerId?: string;
  modelId?: string;
  userId?: string;
  tenantId?: string;
  source?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUSD?: number;
}

export interface AgentOSUsageAggregate {
  sessionId?: string;
  personaId?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUSD: number;
  calls: number;
}

export interface AgentOSUsageRecordInput {
  providerId?: string;
  modelId?: string;
  userId?: string;
  tenantId?: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    costUSD?: number;
  };
  options?: AgentOSUsageLedgerOptions;
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
interface ReadAgentOSUsageOptions extends Pick<AgentOSUsageLedgerOptions, 'enabled' | 'path' | 'sessionId' | 'personaId' | 'ledger'> {}

/** Append-only usage events on a caller's shared SQLite or Postgres adapter. */
export class SqlUsageLedger {
  private opening?: Promise<void>;

  constructor(private readonly adapter: StorageAdapter) {}

  private async open(): Promise<void> {
    this.opening ??= retryLostCreate(() => this.adapter.exec(`
      CREATE TABLE IF NOT EXISTS agentos_usage_events (
        id TEXT PRIMARY KEY,
        recorded_at TEXT NOT NULL,
        event_json TEXT NOT NULL
      )
    `)).catch((error: unknown) => {
      this.opening = undefined;
      throw error;
    });
    await this.opening;
  }

  /** Stores one event. A caller-supplied id makes retries idempotent. */
  async append(event: AgentOSUsageEvent, id: string = randomUUID()): Promise<boolean> {
    await this.open();
    const result = await this.adapter.run(
      'INSERT INTO agentos_usage_events (id, recorded_at, event_json) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING',
      [id, event.recordedAt, JSON.stringify(event)],
    );
    return result.changes > 0;
  }

  /** Reads the full usage history in timestamp order. */
  async readAll(): Promise<AgentOSUsageEvent[]> {
    await this.open();
    const rows = await this.adapter.all<{ event_json: string }>('SELECT event_json FROM agentos_usage_events ORDER BY recorded_at, id');
    return rows.map((row) => JSON.parse(row.event_json) as AgentOSUsageEvent);
  }

  /** Removes the events in this ledger. */
  async clear(): Promise<void> {
    await this.open();
    await this.adapter.run('DELETE FROM agentos_usage_events');
  }
}

function readUsageEvent(line: string): AgentOSUsageEvent | undefined {
  try {
    const event = JSON.parse(line) as AgentOSUsageEvent | null;
    if (!event || typeof event.sessionId !== 'string' || typeof event.recordedAt !== 'string') return undefined;
    if (![event.promptTokens, event.completionTokens, event.totalTokens].every(Number.isFinite)) return undefined;
    if (event.costUSD !== undefined && !Number.isFinite(event.costUSD)) return undefined;
    return event;
  } catch {
    return undefined;
  }
}

/** Copies a JSONL ledger into SQL. Repeating the import skips rows already copied from the same file. */
export async function importUsageLedgerJsonl(
  file: string,
  ledger: SqlUsageLedger,
): Promise<{ imported: number; skipped: number }> {
  const source = await fs.realpath(file);
  const lines = (await fs.readFile(source, 'utf8')).split('\n');
  const result = { imported: 0, skipped: 0 };
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line) continue;
    const event = readUsageEvent(line);
    if (!event) {
      result.skipped++;
      continue;
    }
    const id = sha256Hex(JSON.stringify([source, index, line]));
    if (await ledger.append(event, id)) result.imported++;
    else result.skipped++;
  }
  return result;
}

const DEFAULT_LEDGER_DIR = '.framers';
const DEFAULT_LEDGER_FILE = 'usage-ledger.jsonl';

export function getDefaultAgentOSUsageLedgerPath(): string {
  return path.join(os.homedir(), DEFAULT_LEDGER_DIR, DEFAULT_LEDGER_FILE);
}

function hasMeaningfulUsage(usage?: AgentOSUsageRecordInput['usage']): boolean {
  if (!usage) return false;
  return [
    usage.promptTokens,
    usage.completionTokens,
    usage.totalTokens,
    usage.costUSD,
  ].some((value) => typeof value === 'number' && Number.isFinite(value) && value > 0);
}

function toAggregate(events: AgentOSUsageEvent[], requestedSessionId?: string, requestedPersonaId?: string): AgentOSUsageAggregate {
  const ledger = new UsageLedger();
  for (const event of events) {
    ledger.ingestUsage(
      {
        sessionId: event.sessionId,
        personaId: event.personaId,
        providerId: event.providerId,
        modelId: event.modelId,
      },
      {
        promptTokens: event.promptTokens,
        completionTokens: event.completionTokens,
        totalTokens: event.totalTokens,
        costUSD: event.costUSD,
        modelId: event.modelId,
        isFinal: true,
      },
    );
  }

  const summaries = requestedSessionId
    ? ledger.getSummariesBySession(requestedSessionId)
    : ledger.listAllSummaries();

  return summaries.reduce<AgentOSUsageAggregate>(
    (aggregate, summary) => ({
      sessionId: requestedSessionId,
      personaId: requestedPersonaId,
      promptTokens: aggregate.promptTokens + summary.promptTokens,
      completionTokens: aggregate.completionTokens + summary.completionTokens,
      totalTokens: aggregate.totalTokens + summary.totalTokens,
      costUSD: aggregate.costUSD + summary.costUSD,
      calls: aggregate.calls + summary.calls,
    }),
    {
      sessionId: requestedSessionId,
      personaId: requestedPersonaId,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costUSD: 0,
      calls: 0,
    },
  );
}

export function resolveAgentOSUsageLedgerPath(options?: Pick<AgentOSUsageLedgerOptions, 'enabled' | 'path'>): string | undefined {
  if (options?.path?.trim()) {
    return path.resolve(options.path);
  }

  const envPath = process.env.AGENTOS_USAGE_LEDGER_PATH?.trim()
    || process.env.WUNDERLAND_USAGE_LEDGER_PATH?.trim();
  if (envPath) {
    return path.resolve(envPath);
  }

  if (options?.enabled) {
    return getDefaultAgentOSUsageLedgerPath();
  }

  return undefined;
}

export async function readRecordedAgentOSUsageEvents(options?: ReadAgentOSUsageOptions): Promise<AgentOSUsageEvent[]> {
  if (options?.ledger) return options.ledger.readAll();
  const ledgerPath = resolveAgentOSUsageLedgerPath(options);
  if (!ledgerPath) return [];

  let raw = '';
  try {
    raw = await fs.readFile(ledgerPath, 'utf8');
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as AgentOSUsageEvent;
      } catch {
        return undefined;
      }
    })
    .filter((event): event is AgentOSUsageEvent => Boolean(event));
}

export async function recordAgentOSUsage(input: AgentOSUsageRecordInput): Promise<boolean> {
  const ledger = input.options?.ledger;
  const ledgerPath = ledger ? undefined : resolveAgentOSUsageLedgerPath(input.options);
  if (!ledger && !ledgerPath) return false;
  if (!input.providerId && !input.modelId) return false;
  if (!hasMeaningfulUsage(input.usage)) return false;

  const event: AgentOSUsageEvent = {
    recordedAt: new Date().toISOString(),
    sessionId: input.options?.sessionId ?? 'global',
    personaId: input.options?.personaId,
    providerId: input.providerId,
    modelId: input.modelId,
    userId: input.userId,
    tenantId: input.tenantId,
    source: input.options?.source,
    promptTokens: input.usage?.promptTokens ?? 0,
    completionTokens: input.usage?.completionTokens ?? 0,
    totalTokens: input.usage?.totalTokens ?? 0,
    costUSD: input.usage?.costUSD,
  };

  if (ledger) return ledger.append(event);
  if (!ledgerPath) return false;

  await fs.mkdir(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
  await fs.appendFile(ledgerPath, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
  return true;
}

export async function getRecordedAgentOSUsage(options?: ReadAgentOSUsageOptions): Promise<AgentOSUsageAggregate> {
  const events = await readRecordedAgentOSUsageEvents(options);
  const filtered = events.filter((event) => {
    if (options?.sessionId && event.sessionId !== options.sessionId) return false;
    if (options?.personaId && event.personaId !== options.personaId) return false;
    return true;
  });

  return toAggregate(filtered, options?.sessionId, options?.personaId);
}

export async function clearRecordedAgentOSUsage(options?: Pick<AgentOSUsageLedgerOptions, 'enabled' | 'path' | 'ledger'>): Promise<void> {
  if (options?.ledger) return options.ledger.clear();
  const ledgerPath = resolveAgentOSUsageLedgerPath(options);
  if (!ledgerPath) return;
  await fs.rm(ledgerPath, { force: true });
}
