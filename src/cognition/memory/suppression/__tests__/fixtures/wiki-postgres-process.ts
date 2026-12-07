/**
 * @file wiki-postgres-process.ts
 * One process of the PostgreSQL proofs (wiki.postgres.e2e.test.ts): a memory store with a forgotten-user ledger, opened
 * through the library's own calls on a pool of this process's own. The suite starts it with `node --import tsx`,
 * writes one JSON command a line to its standard input, and reads one JSON answer a line from its standard output.
 *
 * Each command carries an `id`, and its answer carries the same `id` with `ok` or `error` (the error's name, code and
 * message). A command that pauses writes `{ phase }` when it reaches its pause and goes on at `release` of the same
 * name; commands run side by side, so a `release` is read while the paused command waits.
 *
 * The store is named by the environment: `WIKI_PG_URL`, `WIKI_PG_SCHEMA` (the adapter's segment), `WIKI_PG_MAX` (the
 * pool's size), `WIKI_PG_COPY` (the tombstone copy's SQLite file, shared by the processes of one case) and
 * `WIKI_PG_AGENT` (the agent and Brain id).
 */
import { createInterface } from 'node:readline';
import { createPostgresAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { Memory } from '../../../io/facade/Memory.js';
import { forgetUserMemory, reapplyTombstones } from '../../../io/forgetUserMemory.js';
import { conversationScopeKey } from '../../../retrieval/store/conversationScopeKey.js';
import type { ForgottenLedger, SuppressionSubject } from '../../ForgottenLedger.js';
import { openForgottenCopy } from '../../forgottenCopy.js';
import { guardedWrite } from '../../guardedWrite.js';

/** One command, as the suite writes it. */
interface Command {
  id: number;
  op: 'open' | 'remember' | 'forget' | 'tombstone' | 'mark' | 'hold' | 'reapply' | 'count' | 'suppression' | 'release' | 'close';
  subject?: SuppressionSubject;
  text?: string;
  /** The name of the pause the command stops at, and of the `release` that lets it go on. */
  pause?: string;
  key?: { current: string; previous?: string[] };
}

const env = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`the fixture needs ${name}`);
  return value;
};

const AGENT = env('WIKI_PG_AGENT');
/** A store with no compiled page: the proofs here write traces alone. */
const NO_PAGES = { storeFor: () => ({ listPages: async () => [], deletePage: async () => undefined }) };

let adapter: StorageAdapter | undefined;
let copy: StorageAdapter | undefined;
let memory: Memory | undefined;

/** The pauses that are waiting, by name. */
const pauses = new Map<string, () => void>();
/** The releases that came before their pause, by name. */
const released = new Set<string>();

const say = (line: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`);
};

/** Says the pause was reached, and waits for its release. */
function pauseAt(name: string): Promise<void> {
  say({ phase: name });
  if (released.delete(name)) return Promise.resolve();
  return new Promise<void>((resolve) => pauses.set(name, resolve));
}

function opened(): { memory: Memory; ledger: ForgottenLedger; adapter: StorageAdapter } {
  if (!memory || !adapter || !memory.forgotten) throw new Error('the fixture has no open store');
  return { memory, ledger: memory.forgotten, adapter };
}

function subjectOf(command: Command): SuppressionSubject {
  if (!command.subject) throw new Error('the command needs a subject');
  return command.subject;
}

async function run(command: Command): Promise<unknown> {
  switch (command.op) {
    case 'open': {
      adapter = createPostgresAdapter({
        connectionString: env('WIKI_PG_URL'),
        segment: env('WIKI_PG_SCHEMA'),
        max: Number(env('WIKI_PG_MAX')),
        // A statement that waits for a connection its own holder has would wait for good: it fails after 5 seconds.
        connectionTimeoutMillis: 5_000,
        typeParsers: { int8: 'number' },
      });
      await adapter.open();
      copy = (await openForgottenCopy(env('WIKI_PG_COPY'))).adapter;
      memory = await Memory.createWithAdapter(adapter, {
        brainId: AGENT,
        graph: false,
        selfImprove: false,
        forgotten: { copy, ...(command.key ? { key: command.key } : {}) },
        leaveAdapterOpen: true,
      });
      return { kind: adapter.kind };
    }
    case 'remember': {
      const { memory: store, ledger } = opened();
      const subject = subjectOf(command);
      const outcome = await guardedWrite(
        ledger,
        subject,
        async () => {
          // Reached with the barrier held shared and the tombstone read: the write is in flight.
          if (command.pause) await pauseAt(command.pause);
          return store.remember(command.text ?? 'a turn', {
            type: 'episodic',
            scope: 'conversation',
            scopeId: conversationScopeKey(AGENT, subject),
            metadata: { subject },
          });
        },
        async (trace) => {
          await store.deleteTraces([trace.id]);
        },
      );
      return { status: outcome.status };
    }
    case 'forget': {
      const { memory: store } = opened();
      const report = await forgetUserMemory({ memory: store, agentId: AGENT, subject: subjectOf(command), wiki: NO_PAGES });
      return { complete: report.complete, written: report.tombstone.written };
    }
    case 'tombstone': {
      // A deletion that stops once its tombstone is written, holding the barrier alone, and erases when released.
      const { memory: store, ledger } = opened();
      const subject = subjectOf(command);
      const report = await ledger.exclusively(async () => {
        await ledger.markForgotten(subject);
        if (command.pause) await pauseAt(command.pause);
        return forgetUserMemory({ memory: store, agentId: AGENT, subject, wiki: NO_PAGES, writeTombstone: false });
      });
      return { complete: report.complete };
    }
    case 'mark': {
      // A tombstone alone, as the ledger's public marker writes it: nothing is erased.
      await opened().ledger.markForgotten(subjectOf(command));
      return {};
    }
    case 'hold': {
      // Holds the store's write barrier alone until released, and writes nothing.
      await opened().ledger.exclusively(async () => {
        if (command.pause) await pauseAt(command.pause);
      });
      return {};
    }
    case 'reapply': {
      const { memory: store } = opened();
      const reports = await reapplyTombstones({ memory: store, agentId: AGENT, wiki: NO_PAGES });
      return { subjects: reports.length };
    }
    case 'count': {
      const { adapter: db } = opened();
      const row = await db.get<{ n: number | string }>(
        "SELECT COUNT(*) AS n FROM memory_traces WHERE brain_id = ? AND scope = 'conversation' AND scope_id = ?",
        [AGENT, conversationScopeKey(AGENT, subjectOf(command))],
      );
      return { rows: Number(row?.n ?? 0) };
    }
    case 'suppression': {
      return { answer: await opened().ledger.suppressionOf(subjectOf(command)) };
    }
    case 'release': {
      const name = command.pause ?? '';
      const go = pauses.get(name);
      if (go) {
        pauses.delete(name);
        go();
      } else {
        released.add(name);
      }
      return {};
    }
    case 'close': {
      await memory?.close();
      await copy?.close();
      await adapter?.close();
      memory = undefined;
      copy = undefined;
      adapter = undefined;
      return {};
    }
  }
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (line.trim() === '') return;
  const command = JSON.parse(line) as Command;
  run(command).then(
    (ok) => say({ id: command.id, ok }),
    (error: unknown) => {
      const failure = error as { name?: unknown; code?: unknown; message?: unknown } | null | undefined;
      say({
        id: command.id,
        error: { name: String(failure?.name ?? 'Error'), code: String(failure?.code ?? ''), message: String(failure?.message ?? error) },
      });
    },
  );
});
lines.on('close', () => {
  // The suite closed the pipe: nothing more will be asked.
  process.exit(0);
});
say({ ready: true });
