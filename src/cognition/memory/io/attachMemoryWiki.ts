/** @fileoverview Wire a markdown memory wiki onto a Memory facade + soul workspace. */
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { WikiMemoryError } from '../../../api/runtime/wikiMemoryError.js';
import { errorFields } from '../../../core/logging/events.js';
import { WriteChains } from '../../learning/writeChains.js';
import { WikiCompiler, wikiUtcDay } from '../../substrate/memory/wiki/WikiCompiler.js';
import { UserWikiStore, type UserWikiPagesPort } from '../../substrate/memory/wiki/UserWikiStore.js';
import type { WikiMemoryStore } from '../../substrate/memory/wiki/WikiMemoryStore.js';
import { originOfPage, renderCatalog } from '../../substrate/memory/wiki/WikiPageCodec.js';
import type { WikiPage, WikiPageStorePort } from '../../substrate/memory/wiki/types.js';
import type { AttachedWiki } from './facade/Memory.js';
import { conversationScopeKey, parseConversationScopeKey } from '../retrieval/store/conversationScopeKey.js';
import { memoryLog } from '../log.js';
import type { ForgottenLedger } from '../suppression/ForgottenLedger.js';
import { guardedWrite } from '../suppression/guardedWrite.js';
import type { WikiCompilerStorePort } from '../../substrate/memory/wiki/WikiCompiler.js';
import { ReadMemoryPageTool, type ReadMemoryPagePort } from './tools/ReadMemoryPageTool.js';

interface TraceLike {
  id: string;
  content: string;
  tags: string[];
  entities: string[];
  createdAt?: number;
}

interface ClusterAssignment {
  pageId: string;
  traceIds: string[];
}

/**
 * Minimal Memory-facade surface this helper needs (structural: the facade's types alone are imported, never the
 * class): the trace calls the operator's pages are indexed with, and the page rows a subject's own pages are kept in
 * (`UserWikiPagesPort`).
 */
export interface WikiAttachableMemory extends UserWikiPagesPort {
  /**
   * Whether a subject other than `scopeId` holds a page of that id, or, with null, whether any subject does. It
   * tells a refusal's log line why a page was not found; no caller's result depends on it.
   */
  pageExistsOutside(scopeId: string | null, pageId: string): Promise<boolean>;
  remember(content: string, options?: Record<string, unknown>): Promise<{ id: string }>;
  forget(traceId: string): Promise<void>;
  /** Deletes traces for good: the chunks of an operator page that was edited, removed or deleted. */
  deleteTraces(ids: readonly string[]): Promise<unknown>;
  /** Takes the wiki: a page store per conversation scope, the compiler, and the two optional compile hooks. */
  attachWiki(wiki: AttachedWiki): void;
  useFolderWikiPages?(agentId: string, source?: 'folder' | 'adapter'): void;
  /**
   * Runs work in the page-write turn of a conversation scope (`Memory.inPageTurn`): a page write made under a
   * PostgreSQL store's write barrier takes it before the barrier. @internal
   */
  inPageTurn?<T>(scopeId: string, work: () => Promise<T>): Promise<T>;
  /** The traces among `traceIds` the store holds, live or marked deleted (`Memory.storedTracesAmong`). @internal */
  storedTracesAmong?(traceIds: readonly string[]): Promise<ReadonlyArray<{ id: string }>>;
  /** Names traces for a scope's next compile to read whatever their time (`Memory.addRebuildSources`). @internal */
  addRebuildSources?(scopeId: string, traceIds: readonly string[]): Promise<void>;
  /**
   * Deletes a page while it lists a trace the store no longer holds, read in the scope's and the page's turns
   * (`Memory.deletePageListingGoneTraces`): a page a later compile wrote is kept. @internal
   */
  deletePageListingGoneTraces?(scopeId: string, pageId: string): Promise<boolean>;
}

export interface AttachMemoryWikiOptions {
  memory: WikiAttachableMemory;
  memoryDir?: string;
  /** Adapter for operator wiki pages. The caller owns the adapter. */
  operatorAdapter?: StorageAdapter;
  agentId: string;
  /** LLM merge caller for the compiler (caller supplies its configured model). */
  llm: (prompt: string) => Promise<string>;
  /** Chunk text for indexing (e.g. SemanticChunker.chunk). */
  chunk: (text: string) => Array<{ text: string }>;
  /** Existing agent tools to augment; read_memory_page is appended. */
  tools?: unknown[];
  /** The clock that dates compiled pages, as an ISO 8601 timestamp. Defaults to the current time. */
  now?: () => string;
  /** Override the default by-entity heuristic clusterer. */
  cluster?: (traces: TraceLike[]) => Promise<ClusterAssignment[]>;
  /**
   * Maps the subject a tool call runs for to the subject whose pages it reads, before any key is built: a host that
   * files every session that names no user under one user passes the same mapping its writes use, so the page tool
   * reads the key those writes went to. Unset, the subject is read as given.
   */
  subjectOf?: (subject: { kind: 'user' | 'session'; id: string }) => { kind: 'user' | 'session'; id: string };
  /**
   * Whether a subject is served its own pages, by the key they are filed under: false reads and lists the operator's
   * pages alone for it, and its own pages answer as pages that do not exist. A host whose policy keeps no memory for
   * an account answers false for it. Unset, every subject is served its own pages.
   */
  ownPagesServed?: (scopeKey: string) => boolean | Promise<boolean>;
  /**
   * Asked once a batch of a scope's traces, before the compiler: the traces to compile (a host can screen their
   * text) and, optionally, the model call that compiles them in place of `llm`, or why this scope's compile does not
   * run. A skipped scope keeps its watermark and is logged.
   */
  beforeScopeCompile?: AttachedWiki['beforeScopeCompile'];
  /**
   * The reason to log for an error a scope's compile threw, such as `'budget'` for a spend budget's refusal: the
   * scope is then skipped, its traces wait for the next compile, and the other scopes compile. Undefined, or no
   * answer: the error rejects the compile call once every scope has run.
   */
  compileSkipReasonOf?: AttachedWiki['compileSkipReasonOf'];
  /**
   * `false`: no compile. No compiler is attached to the facade, so its `compileWiki()` writes nothing and no
   * subject's page is ever made; the operator's pages are indexed and read as before.
   */
  compile?: false;
  /**
   * Whether a subject is forgotten: the forgotten-user ledger's check (`ForgottenLedger.isForgotten`). With it, a
   * forgotten asker of `read_memory_page` gets no page and an empty listing, a forgotten subject's scope is not
   * compiled, and a page a compile wrote after the subject's tombstone is deleted once that compile is done. Each
   * refusal writes one line with the reason `forgotten`.
   */
  isForgotten?: (subject: { kind: 'user' | 'session'; id: string }) => Promise<boolean>;
  /**
   * The forgotten-user ledger `isForgotten` reads. With it, a compiled page's write holds the write barrier of a
   * PostgreSQL store shared, and reads the subject's tombstone after the lock.
   *
   * @internal
   */
  ledger?: ForgottenLedger;
  /**
   * Runs one scope's compile: a host that orders each subject's writes, compiles and deletion one after another
   * passes it, and runs `work` in the subject's turn. Unset: the compile runs at once.
   */
  runScope?: <T>(scopeId: string, work: () => Promise<T>) => Promise<T>;
  /**
   * The conversation key of the user the memory from before per-user scope is attributed to (a souled agent's
   * `legacyMemory`), or undefined. For that asker alone, `read_memory_page` reads and lists the pages an earlier
   * version compiled under memory/ as their own; a page whose front matter cannot be read stays withheld from them too.
   */
  legacyOwnerKey?: () => Promise<string | undefined>;
}

export interface CatalogEntry {
  id: string;
  summary: string;
}

type CatalogSubject = { kind: 'user' | 'session'; id: string };
type AttachmentOptions = Omit<AttachMemoryWikiOptions, 'memoryDir' | 'operatorAdapter'>;
interface OperatorPageSource extends WikiPageStorePort {
  load(): Promise<WikiPage[]>;
  refreshForRead?(): Promise<WikiPage[]>;
  refreshCatalog?(): Promise<void>;
  pageOrigin?(id: string): ReturnType<WikiMemoryStore['pageOrigin']>;
  withheldPages?(): ReturnType<WikiMemoryStore['withheldPages']>;
}

export interface AttachMemoryWikiResult<S extends OperatorPageSource = WikiMemoryStore> {
  /** The operator's page source. */
  store: S;
  /** The store of one subject's own pages, which are rows of the Memory facade: a user's or a session's scope key. */
  storeFor: (scopeId: string) => UserWikiStore;
  tools: unknown[];
  catalogFor(subject?: CatalogSubject): Promise<{ operator: CatalogEntry[]; own: CatalogEntry[] }>;
  operatorIndex(): Promise<string>;
}

/** Group by the first usable entity, or by the trace's stored UTC day. */
async function defaultCluster(traces: TraceLike[]): Promise<ClusterAssignment[]> {
  const byPage = new Map<string, string[]>();
  for (const trace of traces) {
    const day = wikiUtcDay(trace.createdAt);
    if (!day) continue;
    const entity = trace.entities[0]?.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-');
    const slug = entity?.replace(/^-/, '').replace(/-$/, '').slice(0, 60);
    const pageId = slug ? 'entities/' + slug : 'log/' + day;
    const ids = byPage.get(pageId) ?? [];
    ids.push(trace.id);
    byPage.set(pageId, ids);
  }
  return [...byPage.entries()].map(([pageId, traceIds]) => ({ pageId, traceIds }));
}

/**
 * Construct the wiki store + compiler over an agent's memory/ directory, attach
 * the write-back loop to the Memory facade, boot-index the markdown into the
 * store, and append the read_memory_page tool to the agent's tool list.
 *
 * The write-back loop compiles one conversation scope at a time into that scope's own pages, which are rows of the
 * facade (`storeFor`) and never files: the compiler is given each scope's store with its traces, and writes nothing
 * under memory/. The default clusterer runs over one scope's traces at a time, so new pages group by UTC day or supplied entity within a subject.
 *
 * The pages under memory/ are the operator's. At attach, `index.md` is written again from them, so a line an earlier
 * version wrote for a page it compiled is gone from it; a failure to write it is a warning, and the attach goes on,
 * since the prompt's index is rendered from the pages and not read from that file. The operator's pages are then
 * indexed for recall under the operator's conversation key of the agent. Page files that are not the operator's
 * (see `WikiMemoryStore.withheldPages`) are counted in one `memory.legacy_pages` log line.
 *
 * Call this from the layer that owns the Memory facade and the loaded soul: the
 * agent factory consumes an AgentMemoryProvider hook, not the facade itself, so
 * the wiring lives one level up.
 *
 * The `read_memory_page` tool it adds answers by who asks (see {@link ReadMemoryPageTool}): a subject reads its own
 * pages, kept as rows of the store under its conversation key, and the operator's pages; another subject's page, and
 * a page an earlier version compiled into the folder, answer a subject as a page that does not exist. A call with no
 * user reads the folder's pages alone. The keys are built here from the agent's id and the turn's subject (through
 * `subjectOf` when the host maps subjects); nothing a tool call passes reaches them.
 *
 * @returns The store (for direct reads) and the augmented tools array.
 * @throws TypeError when `agentId` is not a non-empty string: no key could tell this agent's pages from another's.
 */
export async function attachMemoryWiki(opts: AttachMemoryWikiOptions): Promise<AttachMemoryWikiResult> {
  if (typeof opts.agentId !== 'string' || opts.agentId === '') {
    throw new TypeError('attachMemoryWiki: agentId must be a non-empty string');
  }
  const { WikiMemoryStore } = await import('../../substrate/memory/wiki/WikiMemoryStore.js');
  const store = new WikiMemoryStore({
    memoryDir: opts.memoryDir,
    adapter: opts.operatorAdapter,
    agentId: opts.agentId,
    managedCompilation: opts.compile !== false,
    port: {
      remember: (content, options) => opts.memory.remember(content, options),
      forget: (id) => opts.memory.forget(id),
      deleteTraces: (ids) => opts.memory.deleteTraces(ids),
      chunk: opts.chunk,
    },
  });

  try {
    await store.checkManagedPageIds();
  } catch (error) {
    if (error instanceof WikiMemoryError) memoryLog.warn('memory.wiki_refused', { code: error.code });
    throw error;
  }
  const attached = await attachWikiWithOperatorPages(opts, store);
  opts.memory.useFolderWikiPages?.(opts.agentId, opts.operatorAdapter ? 'adapter' : 'folder');
  return attached;
}

/** Attaches conversation pages over a supplied operator page source. @internal */
export async function attachWikiWithOperatorPages<S extends OperatorPageSource>(
  opts: AttachmentOptions,
  store: S,
): Promise<AttachMemoryWikiResult<S>> {
  // One compiler for every scope, with no store of its own: each compile is given the store of the scope it runs for.
  const compiler = new WikiCompiler({
    llm: opts.llm,
    cluster: opts.cluster ?? defaultCluster,
    now: opts.now,
  });
  const storeFor = (scopeId: string): UserWikiStore => new UserWikiStore({ scopeId, pages: opts.memory, chunk: opts.chunk });

  if (opts.compile !== false) {
    opts.memory.attachWiki({
      ...compileGuardsOf(opts, storeFor),
      compiler,
      validateStoredDay: opts.cluster === undefined,
      ...(opts.compileSkipReasonOf ? { compileSkipReasonOf: opts.compileSkipReasonOf } : {}),
    });
  }

  try {
    await store.refreshCatalog?.();
  } catch (error) {
    memoryLog.warn('memory.wiki_step_skipped', { step: 'index', ...errorFields(error) });
  }
  await store.index();

  const withheld = await store.withheldPages?.();
  if (withheld?.length) memoryLog.warn('memory.legacy_pages', { count: withheld.length });

  const reads = new WriteChains();
  const refreshPages = () => reads.run('operator', async () => {
    try {
      return await (store.refreshForRead?.() ?? store.load());
    } catch (error) {
      memoryLog.warn('memory.wiki_step_skipped', { step: 'catalog', ...errorFields(error) });
      return [];
    }
  });
  const port = pagePortOf(opts, store, refreshPages);
  const tools = [...(opts.tools ?? []), new ReadMemoryPageTool(port)];
  return {
    store,
    storeFor,
    tools,
    catalogFor: async (subject) => {
      const operator: CatalogEntry[] = [];
      const own: CatalogEntry[] = [];
      const operatorPages = async (): Promise<void> => {
        for (const page of await refreshPages()) {
          if (originOfPage(page) === 'operator') operator.push({ id: page.id, summary: page.summary });
        }
      };
      if (!subject) {
        await operatorPages();
        return { operator, own };
      }
      let listed: Awaited<ReturnType<ReadMemoryPagePort['listPages']>>;
      try {
        listed = await port.listPages({ subject });
      } catch (error) {
        // A subject's listing that fails gives the turn the operator's pages alone, never another subject's.
        memoryLog.warn('memory.wiki_step_skipped', { step: 'catalog', ...errorFields(error) });
        await operatorPages();
        return { operator, own };
      }
      for (const { id, summary, owner } of listed) (owner === 'operator' ? operator : own).push({ id, summary });
      return { operator, own };
    },
    operatorIndex: async () => renderCatalog(await refreshPages()).trim(),
  };
}

/**
 * The compile's side of the wiki the facade is given: the page store of each scope, the hook asked before a scope's
 * traces go to the compiler, and the runner of each scope's compile.
 *
 * With `isForgotten`, a forgotten subject's scope is skipped before any of its text reaches the compiler, and the
 * store a compile writes through checks the subject again around each page it writes: a page written after the
 * subject's tombstone is deleted once the scope's compile is done (the scope's own compile holds the scope, so its
 * page cannot be deleted from inside it).
 */
function compileGuardsOf(
  opts: AttachmentOptions,
  storeFor: (scopeId: string) => UserWikiStore,
): Pick<AttachedWiki, 'storeFor' | 'beforeScopeCompile' | 'runScope'> {
  const isForgotten = opts.isForgotten;
  const subjectOfScope = (scopeId: string) => {
    const subject = parseConversationScopeKey(scopeId)?.subject;
    return subject && subject.kind !== 'operator' ? subject : undefined;
  };
  if (!isForgotten) {
    return {
      storeFor,
      ...(opts.beforeScopeCompile ? { beforeScopeCompile: opts.beforeScopeCompile } : {}),
      ...(opts.runScope ? { runScope: opts.runScope } : {}),
    };
  }
  /** The pages a compile wrote for a subject forgotten while it ran, by scope: deleted once the scope's compile is done. */
  const takenBack = new Map<string, Set<string>>();
  /**
   * The pages a compile did not write, or took back, because one of the traces they list was deleted, by scope: once the
   * scope's compile is done, the page of each id goes while it still lists a trace the store no longer holds.
   */
  const stalePages = new Map<string, Set<string>>();
  /** Adds `id` to the set of `scopeId` in `pages`. */
  const note = (pages: Map<string, Set<string>>, scopeId: string, id: string): void => {
    const ids = pages.get(scopeId) ?? new Set<string>();
    ids.add(id);
    pages.set(scopeId, ids);
  };
  /**
   * The traces left of the pages a compile did not write because one of their traces was deleted, by scope: named for
   * the scope's next compile once this one is done, after the compile has cleared the rebuild requests it read.
   */
  const rebuildAfter = new Map<string, Set<string>>();
  const guardedStoreFor = (scopeId: string): WikiCompilerStorePort => {
    const inner = storeFor(scopeId);
    const subject = subjectOfScope(scopeId);
    if (!subject) return inner;
    return {
      readPage: (id) => inner.readPage(id),
      writePage: async (page) => {
        /** Takes the page back once the scope's compile is done: the compile holds the scope, so not from inside it. */
        const takeBack = async (): Promise<void> => {
          const ids = takenBack.get(scopeId) ?? new Set<string>();
          ids.add(page.id);
          takenBack.set(scopeId, ids);
        };
        const listed = [...new Set(page.sources)];
        /** The traces among those the page lists that the store holds, live or marked deleted. */
        const storedOf = async (): Promise<Set<string>> =>
          new Set((await opts.memory.storedTracesAmong!(listed)).map((row) => row.id));
        /**
         * The page lists a trace the store no longer holds: the page of that id goes once the compile is done, and the
         * traces it lists that are left are named for the scope's next compile, which builds the page again from them.
         * Both are recorded before the rebuild request is written, so a request that fails still takes the page back;
         * the traces are named again once the compile is done.
         */
        const sourcesGone = async (stored: Set<string>): Promise<void> => {
          const left = listed.filter((id) => stored.has(id));
          // Named again once the compile is done: a compile that read them as rebuild requests clears its requests
          // when it ends, though this page was not written.
          const again = rebuildAfter.get(scopeId) ?? new Set<string>();
          for (const id of left) again.add(id);
          rebuildAfter.set(scopeId, again);
          note(stalePages, scopeId, page.id);
          memoryLog.warn('memory.compile_skipped', { reason: 'sources_gone' });
          try {
            await opts.memory.addRebuildSources!(scopeId, left);
          } catch (error) {
            memoryLog.warn('memory.rebuild_sources_unwritten', errorFields(error));
          }
        };
        /**
         * Writes the page while every trace it lists is still stored, read inside the write's own check: on a
         * PostgreSQL store under the write barrier, where no deletion lands between the read and the write. On a store
         * without the barrier the traces are read again once the page is written, and a page that lists a trace
         * deleted meanwhile is taken back. A trace marked deleted but still stored counts as stored. The check runs
         * on a memory that reads its stored traces and keeps rebuild requests (`storedTracesAmong`, `addRebuildSources`),
         * as `Memory` does.
         */
        const whileSourcesStored = async (): Promise<void> => {
          const checks = listed.length > 0 && opts.memory.storedTracesAmong !== undefined && opts.memory.addRebuildSources !== undefined;
          if (checks) {
            const stored = await storedOf();
            if (listed.some((id) => !stored.has(id))) return sourcesGone(stored);
          }
          await inner.writePage(page);
          if (checks && opts.ledger?.barrierStore === undefined) {
            const stored = await storedOf();
            if (listed.some((id) => !stored.has(id))) await sourcesGone(stored);
          }
        };
        const guarded = () =>
          guardedWrite({ isForgotten, ...(opts.ledger ? { ledger: opts.ledger } : {}) }, subject, whileSourcesStored, takeBack);
        // On a PostgreSQL store the guarded write holds the store's write barrier on a connection: it takes the page's
        // turn before that, as a page delete does, so it never holds the connection while it waits for a delete that
        // needs it. A store that guards its own subject writes finds this write checked already, and writes in it.
        let outcome: Awaited<ReturnType<typeof guarded>>;
        const turned = () =>
          opts.ledger?.barrierStore !== undefined && opts.memory.inPageTurn ? opts.memory.inPageTurn(scopeId, guarded) : guarded();
        try {
          // The vectors of the page's chunks are worked out before the page's turn and the guarded write, so no embedding
          // model is called while the write holds the store's write barrier.
          outcome = await inner.withPreparedWrite(page, turned, { kind: subject.kind, id: subject.id });
        } catch (error) {
          if ((error as { code?: unknown } | null | undefined)?.code !== 'MEMORY_SUBJECT_FORGOTTEN') throw error;
          outcome = { status: 'refused' };
        }
        if (outcome.status === 'refused') memoryLog.warn('memory.compile_skipped', { reason: 'forgotten' });
      },
    };
  };
  const runScope = async <T>(scopeId: string, work: () => Promise<T>): Promise<T> => {
    const compile = async (): Promise<T> => {
      try {
        return await work();
      } finally {
        // The traces left of a page that was not written are named first: a stop between the two steps leaves them
        // named for the next compile, never a page gone with nothing to build it again from.
        const again = rebuildAfter.get(scopeId);
        rebuildAfter.delete(scopeId);
        if (again !== undefined && again.size > 0 && opts.memory.addRebuildSources) {
          try {
            await opts.memory.addRebuildSources(scopeId, [...again]);
          } catch (error) {
            memoryLog.warn('memory.rebuild_sources_unwritten', errorFields(error));
          }
        }
        // A page whose subject was forgotten goes as it is. A page left by a deleted trace goes while it still lists a
        // trace the store no longer holds: one another compile of the scope wrote meanwhile from traces the store holds
        // is kept. A delete that fails is tried again once the scope's next compile is done, and says so in one
        // `memory.erasure_unfinished` line; the subject's deletion and the next re-application of the tombstones also
        // find a page that lists a recorded trace.
        for (const [pages, conditional] of [[takenBack, false], [stalePages, true]] as const) {
          const ids = pages.get(scopeId);
          pages.delete(scopeId);
          for (const id of ids ?? []) {
            try {
              if (conditional && opts.memory.deletePageListingGoneTraces) await opts.memory.deletePageListingGoneTraces(scopeId, id);
              else await storeFor(scopeId).deletePage(id);
            } catch (error) {
              note(pages, scopeId, id);
              memoryLog.warn('memory.erasure_unfinished', errorFields(error));
            }
          }
        }
      }
    };
    return opts.runScope ? opts.runScope(scopeId, compile) : compile();
  };
  const beforeScopeCompile: NonNullable<AttachedWiki['beforeScopeCompile']> = async (scopeId, traces) => {
    const subject = subjectOfScope(scopeId);
    if (subject && (await isForgotten(subject))) return { skip: 'forgotten' };
    return opts.beforeScopeCompile ? opts.beforeScopeCompile(scopeId, traces) : { traces };
  };
  return { storeFor: guardedStoreFor, beforeScopeCompile, runScope };
}

/**
 * What `read_memory_page` reads through: the asker's own pages (rows of the store under the asker's conversation
 * key), then the operator's folder. Every refusal answers null, as a page that does not exist does, and writes one
 * `memory.page_read_refused` line with its reason. A forgotten asker (`isForgotten`) is answered no page and an
 * empty listing.
 */
function pagePortOf(
  opts: AttachmentOptions,
  operatorStore: OperatorPageSource,
  refreshPages: () => Promise<WikiPage[]>,
): ReadMemoryPagePort {
  const refused = (reason: 'other_user' | 'no_user' | 'legacy' | 'forgotten'): null => {
    memoryLog.warn('memory.page_read_refused', { reason });
    return null;
  };
  /** The subject an asker's pages are kept for. */
  const subjectFor = (asker: { kind: 'user' | 'session'; id: string }) => (opts.subjectOf ? opts.subjectOf(asker) : asker);
  /** The store of one subject's own pages, and the key they are filed under. */
  const ownPages = (asker: { kind: 'user' | 'session'; id: string }) => {
    const key = conversationScopeKey(opts.agentId, subjectFor(asker));
    return { key, own: new UserWikiStore({ scopeId: key, pages: opts.memory, chunk: opts.chunk }) };
  };
  /** Whether the older memory under memory/ is attributed to the asker whose pages are kept under `key`. */
  const ownsLegacy = async (key: string): Promise<boolean> =>
    opts.legacyOwnerKey ? (await opts.legacyOwnerKey()) === key : false;
  /** Whether the asker's memory is forgotten: such an asker is answered nothing at all. */
  const forgotten = async (asker: { kind: 'user' | 'session'; id: string }): Promise<boolean> =>
    opts.isForgotten ? opts.isForgotten(subjectFor(asker)) : false;
  return {
    readPage: async (id, asker) => {
      if (asker.subject && (await forgotten(asker.subject))) return refused('forgotten');
      const shared = (await refreshPages()).find((page) => page.id === id) ?? null;
      if (!asker.subject) {
        // Nobody: the operator's folder as it is, the pages an earlier version compiled among them.
        if (shared) return shared;
        // A file that cannot be parsed reads as no page, with no line.
        if ((await (operatorStore.pageOrigin?.(id) ?? Promise.resolve(null))) !== null) return null;
        return (await opts.memory.pageExistsOutside(null, id)) ? refused('no_user') : null;
      }
      const { key, own } = ownPages(asker.subject);
      const served = opts.ownPagesServed ? await opts.ownPagesServed(key) : true;
      const page = served ? await own.readPage(id) : null;
      if (page) return page;
      // The folder's page is served only when the text just read is an operator page's, or a page an earlier version
      // compiled and the older memory is attributed to the asker.
      if (shared && originOfPage(shared) === 'operator') return shared;
      if (served && shared && originOfPage(shared) === 'compiled' && (await ownsLegacy(key))) return shared;
      // A page an earlier version compiled, or one that cannot be told from one, may hold what someone else said:
      // no user is served it.
      const origin = shared ? originOfPage(shared) : await (operatorStore.pageOrigin?.(id) ?? Promise.resolve(null));
      if (origin === 'compiled' || origin === 'uncertain') return refused('legacy');
      return (await opts.memory.pageExistsOutside(key, id)) ? refused('other_user') : null;
    },
    listPages: async (asker) => {
      if (asker.subject && (await forgotten(asker.subject))) {
        memoryLog.warn('memory.page_read_refused', { reason: 'forgotten' });
        return [];
      }
      const shared = await refreshPages();
      if (!asker.subject) {
        return shared.map((page) => ({ id: page.id, summary: page.summary, owner: 'operator' as const }));
      }
      const { key, own } = ownPages(asker.subject);
      const served = opts.ownPagesServed ? await opts.ownPagesServed(key) : true;
      const legacy = served && (await ownsLegacy(key)) ? shared.filter((page) => originOfPage(page) === 'compiled') : [];
      let pages: WikiPage[] = [];
      if (served) {
        try {
          pages = await own.listPages();
        } catch (error) {
          memoryLog.warn('memory.wiki_step_skipped', { step: 'catalog', ...errorFields(error) });
        }
      }
      return [
        ...pages.map((page) => ({ id: page.id, summary: page.summary, owner: 'own' as const })),
        ...legacy.map((page) => ({ id: page.id, summary: page.summary, owner: 'own' as const })),
        ...shared
          .filter((page) => originOfPage(page) === 'operator')
          .map((page) => ({ id: page.id, summary: page.summary, owner: 'operator' as const })),
      ];
    },
  };
}
