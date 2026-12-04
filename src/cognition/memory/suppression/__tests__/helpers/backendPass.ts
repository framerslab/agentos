/**
 * Which backend pass a wiki memory suite runs in, from AGENTOS_WIKI_PASS: `native` (better-sqlite3; the default, and
 * what Test & Lint runs), `sqljs-node-single` (better-sqlite3's native binding hidden by the job, so the library's
 * opens fall back to sql.js, one handle per file) or `postgres`. A pass whose precondition does not hold fails the
 * suite instead of skipping it.
 */
import { createRequire } from 'node:module';

export type WikiPass = 'native' | 'sqljs-node-single' | 'postgres';

const PASSES: readonly WikiPass[] = ['native', 'sqljs-node-single', 'postgres'];

function passOf(value: string | undefined): WikiPass {
  if (value === undefined || value === '') return 'native';
  if ((PASSES as readonly string[]).includes(value)) return value as WikiPass;
  throw new Error(`AGENTOS_WIKI_PASS names no pass: ${value}`);
}

export const PASS: WikiPass = passOf(process.env.AGENTOS_WIKI_PASS);

/**
 * Throws when the pass's precondition does not hold: the native binding still loads in the sql.js pass, or the
 * postgres pass has no database.
 */
export function assertPassReady(): void {
  if (PASS === 'sqljs-node-single') {
    let loads = true;
    try {
      const Database = createRequire(import.meta.url)('better-sqlite3') as new (file: string) => { close(): void };
      new Database(':memory:').close();
    } catch {
      loads = false;
    }
    if (loads) throw new Error('the sqljs-node-single pass needs better-sqlite3 hidden, and its native binding loaded');
  }
  if (PASS === 'postgres' && !process.env.AGENTOS_TEST_POSTGRES_URL) {
    throw new Error('the postgres pass needs AGENTOS_TEST_POSTGRES_URL');
  }
}

/** The adapter kind the library's SQLite opens give in this pass. */
export const SQLITE_KIND = PASS === 'sqljs-node-single' ? 'sqljs' : 'better-sqlite3';

/** A backend proof: one of the six an admitted wiki memory backend must pass (.github/wiki-memory-gates.json). */
export type Gate = 'B1' | 'B2' | 'B3' | 'B4' | 'B5' | 'B6';

/**
 * A proof case's title, `[B1 native] ...`: the proof and the backend the case really opens. In a SQLite describe the
 * backend is the pass; in a PostgreSQL describe pass 'postgres'. scripts/wiki-memory-gates.mjs counts a proof as met
 * only by a passing case titled with the job's own pass.
 */
export function gateTitle(gate: Gate, title: string, backend: WikiPass = PASS): string {
  return `[${gate} ${backend}] ${title}`;
}

/** Fails a proof case that writes through an adapter other than the backend its title names. */
export function assertBackend(adapter: { kind: string }, backend: WikiPass = PASS): void {
  const ok =
    backend === 'postgres'
      ? adapter.kind.includes('postgres')
      : adapter.kind === (backend === 'sqljs-node-single' ? 'sqljs' : 'better-sqlite3');
  if (!ok) throw new Error(`a ${backend} proof case wrote through a ${adapter.kind} adapter`);
}
