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
import type { ImageProviderUsage } from '../../io/media/images/IImageProvider.js';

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

/** How many images, videos and audio clips a call returned: whole numbers, zero or more. */
export type AgentOSUsageMediaCounts = { images?: number; videos?: number; audioClips?: number };
type MediaCounts = AgentOSUsageMediaCounts;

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
  /** Media returned by this call. */
  media?: MediaCounts;
}

export interface AgentOSUsageAggregate {
  sessionId?: string;
  personaId?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUSD: number;
  calls: number;
  /** Media totals for the calls that recorded counts. */
  media?: MediaCounts;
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
    /** Media returned by this call. */
    media?: MediaCounts;
  };
  options?: AgentOSUsageLedgerOptions;
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
interface ReadAgentOSUsageOptions extends Pick<AgentOSUsageLedgerOptions, 'enabled' | 'path' | 'sessionId' | 'personaId' | 'ledger'> {}

type UsageScope = Pick<AgentOSUsageLedgerOptions, 'sessionId' | 'personaId'>;

/** Append-only usage events on a caller's shared SQLite or Postgres adapter. */
export class SqlUsageLedger {
  private opening?: Promise<void>;

  constructor(private readonly adapter: StorageAdapter) {}

  private async open(): Promise<void> {
    this.opening ??= retryLostCreate(() => this.adapter.exec(`
      CREATE TABLE IF NOT EXISTS agentos_usage_events (
        id TEXT PRIMARY KEY,
        recorded_at TEXT NOT NULL,
        session_id TEXT NOT NULL,
        persona_id TEXT,
        event_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agentos_usage_recorded ON agentos_usage_events (recorded_at, id);
      CREATE INDEX IF NOT EXISTS idx_agentos_usage_session ON agentos_usage_events (session_id, recorded_at, id);
      CREATE INDEX IF NOT EXISTS idx_agentos_usage_persona ON agentos_usage_events (persona_id, recorded_at, id);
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
      `INSERT INTO agentos_usage_events (id, recorded_at, session_id, persona_id, event_json)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      [id, event.recordedAt, event.sessionId, event.personaId ?? null, JSON.stringify(event)],
    );
    return result.changes > 0;
  }

  /** Reads usage history in timestamp order, optionally scoped to a session or persona. */
  async readAll(scope: UsageScope = {}): Promise<AgentOSUsageEvent[]> {
    await this.open();
    const predicates: string[] = [];
    const params: string[] = [];
    // An empty id is a session of its own, never every session.
    if (scope.sessionId !== undefined) {
      predicates.push('session_id = ?');
      params.push(scope.sessionId);
    }
    if (scope.personaId) {
      predicates.push('persona_id = ?');
      params.push(scope.personaId);
    }
    const where = predicates.length ? ` WHERE ${predicates.join(' AND ')}` : '';
    const rows = await this.adapter.all<{ event_json: string }>(
      `SELECT event_json FROM agentos_usage_events${where} ORDER BY recorded_at, id`, params,
    );
    // A row that does not decode as a usage event is skipped, as the JSONL ledger skips an unreadable line.
    return rows.flatMap((row) => readUsageEvent(row.event_json) ?? []);
  }

  /** Removes the events in this ledger. */
  async clear(): Promise<void> {
    await this.open();
    await this.adapter.run('DELETE FROM agentos_usage_events');
  }
}

/** The optional fields of a usage event that hold text: present, each is a string. */
const OPTIONAL_TEXT_FIELDS = ['personaId', 'providerId', 'modelId', 'userId', 'tenantId', 'source'] as const;

const MEDIA_KINDS = ['images', 'videos', 'audioClips'] as const;

/**
 * The counts of a `media` value that are whole numbers, zero or more, or undefined when it holds none. Anything else
 * in it is left out, so a bad count never costs a row its tokens and cost.
 */
function mediaCounts(media: unknown): MediaCounts | undefined {
  if (media === null || typeof media !== 'object' || Array.isArray(media)) return undefined;
  const counts: MediaCounts = {};
  for (const kind of MEDIA_KINDS) {
    const count = (media as Record<string, unknown>)[kind];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) counts[kind] = count;
  }
  return Object.keys(counts).length > 0 ? counts : undefined;
}

/** `event` with its media counts checked: a `media` that holds no count is left off. */
function withCheckedMedia(event: AgentOSUsageEvent): AgentOSUsageEvent {
  if (event.media === undefined) return event;
  const { media: _unchecked, ...rest } = event;
  const media = mediaCounts(event.media);
  return media ? { ...rest, media } : rest;
}

/**
 * Decodes one stored usage event. Token counts and any cost must be finite numbers. The session, time and any
 * optional text fields must be strings. Media counts that are not whole numbers, zero or more, are left off.
 */
function readUsageEvent(line: string): AgentOSUsageEvent | undefined {
  try {
    const event = JSON.parse(line) as AgentOSUsageEvent | null;
    if (!event || typeof event !== 'object' || typeof event.sessionId !== 'string' || typeof event.recordedAt !== 'string') return undefined;
    if (OPTIONAL_TEXT_FIELDS.some((field) => event[field] !== undefined && typeof event[field] !== 'string')) return undefined;
    if (![event.promptTokens, event.completionTokens, event.totalTokens].every(Number.isFinite)) return undefined;
    if (event.costUSD !== undefined && !Number.isFinite(event.costUSD)) return undefined;
    return withCheckedMedia(event);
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
  const handle = await fs.open(source, 'r');
  const lines = handle.readLines({ encoding: 'utf8', autoClose: false });
  const result = { imported: 0, skipped: 0 };
  try {
    let lineNumber = 0;
    for await (const raw of lines) {
      lineNumber++;
      const line = raw.trim();
      if (!line) continue;
      const event = readUsageEvent(line);
      if (!event) {
        result.skipped++;
        continue;
      }
      // The source is append-only. File identity and physical line position preserve repeated identical events
      // while preventing a retry or an edit of an already imported line from counting that position twice.
      const id = sha256Hex(JSON.stringify([source, lineNumber]));
      if (await ledger.append(event, id)) result.imported++;
      else result.skipped++;
    }
  } finally {
    lines.close();
    await handle.close();
  }
  return result;
}

const DEFAULT_LEDGER_DIR = '.framers';
const DEFAULT_LEDGER_FILE = 'usage-ledger.jsonl';

export function getDefaultAgentOSUsageLedgerPath(): string {
  return path.join(os.homedir(), DEFAULT_LEDGER_DIR, DEFAULT_LEDGER_FILE);
}

/** Pairs the returned image count with any tokens and cost the provider reported. */
export function imageUsageForLedger(images: number, usage?: ImageProviderUsage): AgentOSUsageRecordInput['usage'] {
  return {
    media: { images },
    promptTokens: usage?.promptTokens,
    completionTokens: usage?.completionTokens,
    totalTokens: usage?.totalTokens,
    costUSD: usage?.totalCostUSD,
  };
}

function hasMeaningfulUsage(usage?: AgentOSUsageRecordInput['usage']): boolean {
  if (!usage) return false;
  return [
    usage.promptTokens,
    usage.completionTokens,
    usage.totalTokens,
    usage.costUSD,
    ...Object.values(mediaCounts(usage.media) ?? {}),
  ].some((value) => typeof value === 'number' && Number.isFinite(value) && value > 0);
}

function toAggregate(events: AgentOSUsageEvent[], requestedSessionId?: string, requestedPersonaId?: string): AgentOSUsageAggregate {
  const ledger = new UsageLedger();
  let media: MediaCounts | undefined;
  for (const event of events) {
    if (event.media) {
      media ??= {};
      for (const kind of MEDIA_KINDS) {
        const count = event.media[kind];
        if (count !== undefined) media[kind] = (media[kind] ?? 0) + count;
      }
    }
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

  const aggregate = summaries.reduce<AgentOSUsageAggregate>(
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
  if (media) aggregate.media = media;
  return aggregate;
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

/** Returns whether calls use a SQL ledger or a file ledger, including one set by the environment. */
export function usageLedgerInEffect(options?: Pick<AgentOSUsageLedgerOptions, 'ledger' | 'enabled' | 'path'>): boolean {
  return Boolean(options?.ledger || resolveAgentOSUsageLedgerPath(options));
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
        const event = JSON.parse(line) as AgentOSUsageEvent | null;
        return event && typeof event === 'object' ? withCheckedMedia(event) : undefined;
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
    media: mediaCounts(input.usage?.media),
  };

  if (ledger) return ledger.append(event);
  if (!ledgerPath) return false;

  await fs.mkdir(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
  await fs.appendFile(ledgerPath, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
  return true;
}

export async function getRecordedAgentOSUsage(options?: ReadAgentOSUsageOptions): Promise<AgentOSUsageAggregate> {
  if (options?.ledger) {
    return toAggregate(await options.ledger.readAll(options), options.sessionId, options.personaId);
  }
  const events = await readRecordedAgentOSUsageEvents(options);
  const filtered = events.filter((event) => {
    if (options?.sessionId !== undefined && event.sessionId !== options.sessionId) return false;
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
