/**
 * @module core/providers/ApiKeyPool
 *
 * A pool of API keys for one provider: several keys, a strategy that picks
 * one for each attempt, failure kinds that take a key out of rotation and
 * the rules that bring it back, probes that re-admit a failed key only when
 * it works again, and state that a host may persist across restarts.
 *
 * Accepts a single key or comma-separated keys. The default strategy is the
 * weighted round-robin of the first version (the first key gets higher
 * rotation weight, configurable); `ordered` prefers the earliest usable key
 * in the configured order, so a list is a cost order (credited keys first,
 * the paid key last) and a working key keeps being used until it fails.
 *
 * This is a core AgentOS primitive -- every provider that accepts an API key
 * uses it for multi-key rotation and failover.
 *
 * @example
 * ```ts
 * // Single key, zero rotation overhead:
 * const pool = new ApiKeyPool('sk_abc');
 * pool.next(); // 'sk_abc'
 *
 * // Several keys, round-robin with first-key priority (the default):
 * const pool = new ApiKeyPool('sk_primary,sk_backup,sk_overflow');
 * pool.next(); // weighted rotation, primary selected ~2x more
 *
 * // Several keys in cost order, failing over on any key failure:
 * const pool = new ApiKeyPool('sk_credited,sk_paid', { strategy: 'ordered', probe });
 * pool.markFailed('sk_credited', 'billing'); // out until the probe passes
 * pool.next(); // 'sk_paid'
 * ```
 */

import { createLogger, type ILogger } from '../logging/index.js';
import type { KeyPoolStateStore, KeyState } from './KeyPoolStateStore.js';
import type { KeyFailureKind } from './quotaErrors.js';

/** What a probe of a failed key answers: it works, it still fails in a kind, or the probe itself failed. */
export type ProbeResult = 'ok' | KeyFailureKind | 'unknown';

/** Configuration for an ApiKeyPool instance. */
export interface ApiKeyPoolConfig {
  /** Cooldown before retrying a quota-exhausted key, a positive number of milliseconds. Default: 15 minutes. */
  cooldownMs?: number;
  /** Weight multiplier for the first key under round-robin, a positive whole number. Default: 2. Set to 1 for equal weighting. */
  primaryWeight?: number;
  /** `round-robin` (default, the first version's behaviour) or `ordered` (the earliest usable key in the configured order). */
  strategy?: 'round-robin' | 'ordered';
  /** The first recheck delay of a key failed for auth or billing; doubles on each failed return. Default: 30 minutes. */
  recheckMs?: number;
  /** The recheck delay's ceiling. Default: 6 hours. */
  maxRecheckMs?: number;
  /** The longest rest a Retry-After may ask for, a positive number of milliseconds. Default: 1 hour. */
  maxRetryAfterMs?: number;
  /** How long a probe may run before it counts as `unknown`. Default: 10 seconds. */
  probeTimeoutMs?: number;
  /** How long `ready()` waits for the store's load before it carries on with a fresh state. Default: 10 seconds. */
  loadTimeoutMs?: number;
  /** How long `flush()` and `close()` wait for the store's writes. Default: 5 seconds. */
  storeTimeoutMs?: number;
  /** Probes a failed key off the request path, told the kind of its last failure; without one, failed keys return by time. */
  probe?: (key: string, kind: KeyFailureKind | undefined) => Promise<ProbeResult>;
  /** Persists the pool's state; used only with `id`. */
  store?: KeyPoolStateStore;
  /** The pool's identity for its store and its log lines. */
  id?: string;
  /** The logger the pool writes its state changes to. Default: the library's `key-pool` logger. */
  logger?: ILogger;
}

interface Entry {
  key: string;
  state: KeyState;
}

/** What a store call came to: its value, its rejection, or the deadline. */
type StoreOutcome<T> = { outcome: 'ok'; value: T } | { outcome: 'error'; error: unknown } | { outcome: 'timeout' };

const DEFAULT_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_PRIMARY_WEIGHT = 2;
const DEFAULT_RECHECK_MS = 30 * 60_000;
const DEFAULT_MAX_RECHECK_MS = 6 * 60 * 60_000;
const DEFAULT_MAX_RETRY_AFTER_MS = 60 * 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_LOAD_TIMEOUT_MS = 10_000;
const DEFAULT_STORE_TIMEOUT_MS = 5_000;
const SAVE_DEBOUNCE_MS = 250;
const STORE_FAILURE_LOG_INTERVAL_MS = 60_000;

/** A short non-reversible digest of a key (FNV-1a, 64 bits, 12 hex characters), an identity that holds no secret. */
export function keyFingerprint(key: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < key.length; i++) {
    hash ^= BigInt(key.charCodeAt(i));
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0').slice(0, 12);
}

/** The strategy variables already logged as naming no strategy, by name and value, so each writes its warning once. */
const ignoredStrategyLogged = new Set<string>();

/**
 * The pool strategy the environment asks for when a provider's config names
 * none: `AGENTOS_KEY_POOL_STRATEGY_<PROVIDER>` (ANTHROPIC, OPENAI, GEMINI,
 * OPENROUTER, REQUESTY, and GROQ, MISTRAL, TOGETHER, XAI, LITELLM, OPPER, VOIGHT and MINIMAX,
 * which send through an OpenAIProvider, and DEEPGRAM, ELEVENLABS and CARTESIA)
 * for one provider, else `AGENTOS_KEY_POOL_STRATEGY` for
 * every provider; `ordered` prefers the earliest usable key (a cost order:
 * credited keys first, the paid key last), `round-robin` spreads load. A
 * variable that names neither strategy is skipped, so a typo in a provider's
 * own variable leaves the shared one in force, and logged once per value as
 * `key_pool.strategy_ignored`, naming the variable and not what it holds.
 */
export function keyPoolStrategyFromEnv(
  providerId?: string,
  env: Record<string, string | undefined> = globalThis.process?.env ?? {},
): Pick<ApiKeyPoolConfig, 'strategy'> {
  const own = providerId ? `AGENTOS_KEY_POOL_STRATEGY_${providerId.replace(/[^a-z0-9]+/gi, '_').toUpperCase()}` : undefined;
  for (const variable of [own, 'AGENTOS_KEY_POOL_STRATEGY']) {
    if (!variable) continue;
    const value = env[variable];
    if (!value) continue;
    if (value === 'ordered' || value === 'round-robin') return { strategy: value };
    const logged = `${variable}=${value}`;
    if (!ignoredStrategyLogged.has(logged)) {
      ignoredStrategyLogged.add(logged);
      createLogger('key-pool').warn('key_pool.strategy_ignored', { variable });
    }
  }
  return {};
}

/**
 * A timing option as a positive, finite number of milliseconds, or the default when it is not given. Anything else
 * is refused: a zero or negative recheck makes every failed key due at once and an interval of zero fires without
 * pause, so a probe would follow a probe; a zero probe timeout makes every probe unknown.
 */
function positiveMs(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`ApiKeyPool: ${name} must be a positive number of milliseconds (got ${String(value)})`);
  }
  return value;
}

/** A timer that never keeps the process alive. */
function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const maybeUnref = timer as unknown as { unref?: () => void };
  if (typeof maybeUnref.unref === 'function') maybeUnref.unref();
}

function parseKeys(keys: string | string[]): string[] {
  const list = Array.isArray(keys) ? keys.map((k) => k.trim()) : keys.split(',').map((k) => k.trim());
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of list) {
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export class ApiKeyPool {
  private readonly entries: Entry[];
  private readonly weightedSlots: number[];
  private slotIndex = 0;
  private readonly cooldownMs: number;
  private readonly strategy: 'round-robin' | 'ordered';
  private readonly recheckMs: number;
  private readonly maxRecheckMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly probeTimeoutMs: number;
  private readonly loadTimeoutMs: number;
  private readonly storeTimeoutMs: number;
  private readonly probe?: (key: string, kind: KeyFailureKind | undefined) => Promise<ProbeResult>;
  private readonly store?: KeyPoolStateStore;
  private readonly id: string;
  private loggerInstance?: ILogger;
  private readonly configuredLogger?: ILogger;
  private readyPromise?: Promise<void>;
  private readonly inFlightProbes = new Map<string, Promise<void>>();
  /** The one-shot timer `startRechecks()` arms, if any: one per pool, re-armed after each run. */
  private recheckTimer: ReturnType<typeof setTimeout> | undefined;
  /** The longest wait between two runs of the timer while `startRechecks()` is on; undefined when it is off. */
  private recheckSweepMs: number | undefined;
  /** Counts the `startRechecks()` calls, so an earlier call's stop function cannot end a later call's timer. */
  private recheckGeneration = 0;
  private readonly pendingSaves = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlightSaves = new Set<Promise<void>>();
  private readonly lastLogged = new Map<string, number>();
  private lastStoreFailureLog = 0;

  constructor(keys: string | string[], config?: ApiKeyPoolConfig) {
    // A cooldown of zero makes a throttled key usable at once, so an ordered pool re-sends to the key that has just
    // answered 429 and the other key never serves; a Retry-After bound of zero does the same for a key the server
    // asked to rest. Both are refused with the other timings.
    this.cooldownMs = positiveMs('cooldownMs', config?.cooldownMs, DEFAULT_COOLDOWN_MS);
    this.strategy = config?.strategy ?? 'round-robin';
    this.recheckMs = positiveMs('recheckMs', config?.recheckMs, DEFAULT_RECHECK_MS);
    this.maxRecheckMs = positiveMs('maxRecheckMs', config?.maxRecheckMs, DEFAULT_MAX_RECHECK_MS);
    this.maxRetryAfterMs = positiveMs('maxRetryAfterMs', config?.maxRetryAfterMs, DEFAULT_MAX_RETRY_AFTER_MS);
    this.probeTimeoutMs = positiveMs('probeTimeoutMs', config?.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
    this.loadTimeoutMs = positiveMs('loadTimeoutMs', config?.loadTimeoutMs, DEFAULT_LOAD_TIMEOUT_MS);
    this.storeTimeoutMs = positiveMs('storeTimeoutMs', config?.storeTimeoutMs, DEFAULT_STORE_TIMEOUT_MS);
    this.probe = config?.probe;
    this.id = config?.id ?? '';
    this.store = config?.id ? config?.store : undefined;
    this.configuredLogger = config?.logger;
    const primaryWeight = config?.primaryWeight ?? DEFAULT_PRIMARY_WEIGHT;
    // The first key's rotation slots: zero or a fraction leaves it none, so round-robin never returns it.
    if (!Number.isInteger(primaryWeight) || primaryWeight < 1) {
      throw new RangeError(`ApiKeyPool: primaryWeight must be a positive whole number (got ${String(primaryWeight)})`);
    }

    const now = Date.now();
    this.entries = parseKeys(keys).map((key, index) => ({
      key,
      state: {
        fingerprint: keyFingerprint(key),
        label: `k${index}${key.length >= 4 ? key.slice(-4) : ''}`,
        status: 'ok',
        failures: 0,
        updatedAt: now,
        version: 1,
      },
    }));

    // Build weighted slot array: first key appears `primaryWeight` times, rest once each.
    this.weightedSlots = [];
    for (let i = 0; i < this.entries.length; i++) {
      const times = i === 0 ? primaryWeight : 1;
      for (let t = 0; t < times; t++) {
        this.weightedSlots.push(i);
      }
    }
  }

  /** Number of keys in the pool (including resting and failed ones). */
  get size(): number {
    return this.entries.length;
  }

  /** Whether any key exists at all. */
  get hasKeys(): boolean {
    return this.entries.length > 0;
  }

  /** Whether this key is one of the pool's (a per-request override or an OAuth token is not). */
  has(key: string): boolean {
    return this.entries.some((entry) => entry.key === key);
  }

  /**
   * Loads the persisted state once, when the pool has a store and an id; the
   * providers await it in `initialize()` before the first `next()`. Resolves
   * at once without a store. A load that throws, or that does not answer
   * within `loadTimeoutMs`, leaves a fresh state and logs one warning; rows
   * that arrive after the deadline are ignored.
   */
  ready(): Promise<void> {
    this.readyPromise ??= this.loadState();
    return this.readyPromise;
  }

  /**
   * The next key by the strategy. A single-key pool returns its key. With
   * several keys: a usable key, or, when none is usable, the resting key
   * whose rest ends first (a throttled key still goes out and its answer
   * updates the state; a failed key never does); `''` when every key is
   * failed, which the provider turns into its all-keys-failed error. A failed
   * key whose recheck is due has a probe scheduled here, off the request path.
   */
  next(): string {
    if (this.entries.length === 0) return '';
    if (this.entries.length === 1) return this.entries[0].key;

    const key = this.nextUsable();
    if (key) return key;

    // None usable. A resting key is merely throttled: the one whose rest ends
    // soonest goes out (the first version's behaviour), never a failed key (a
    // revoked or unpaid credential). Every key failed: nothing, so the
    // provider throws instead of sending such a credential again.
    const resting = this.entries.filter((entry) => entry.state.status === 'resting');
    if (resting.length === 0) return '';
    resting.sort((a, b) => (a.state.until ?? 0) - (b.state.until ?? 0));
    return resting[0].key;
  }

  /** Draws a usable key, skipping credentials already tried for the current request. */
  nextUsable(excluded?: ReadonlySet<string>): string {
    const now = Date.now();
    this.scheduleDueRechecks(now);
    if (this.strategy === 'ordered') {
      for (const entry of this.entries) {
        if (!excluded?.has(entry.key) && this.isUsable(entry, now)) return entry.key;
      }
    } else {
      const totalSlots = this.weightedSlots.length;
      for (let i = 0; i < totalSlots; i++) {
        const slotIdx = (this.slotIndex + i) % totalSlots;
        const entry = this.entries[this.weightedSlots[slotIdx]];
        if (!excluded?.has(entry.key) && this.isUsable(entry, now)) {
          this.slotIndex = (slotIdx + 1) % totalSlots;
          return entry.key;
        }
      }
    }
    return '';
  }

  /**
   * `next()`, and when it finds no key to hand out while a probe of a failed
   * key is in flight (one this draw just started because its recheck came
   * due, or the timer's), waits for the next probe to settle and draws again,
   * for as long as no key can be drawn and a probe is still running, each
   * probe bounded by `probeTimeoutMs`. So the first request after a recheck
   * comes due is served by the first key that came back, instead of failing
   * on a probe that was about to pass and re-opening the provider health
   * breaker for another window, and without waiting for the probe of another
   * key that hangs. The caller's `signal` ends the wait at once; the draw
   * then answers `''`, and the provider reports the abort. The providers
   * draw their first key of a request through it. With `usableOnly`, the
   * draw also skips keys whose quota cooldown has yet to end.
   */
  async nextAfterProbes(signal?: AbortSignal, options?: { usableOnly?: boolean }): Promise<string> {
    const draw = () => options?.usableOnly ? this.nextUsable() : this.next();
    let key = draw();
    // Each round waits for one probe to settle. A settled probe leaves the map and one that failed pushed its key's
    // recheck out, so the rounds end within one per key; the bound is a guard.
    for (let round = 0; key === '' && this.inFlightProbes.size > 0 && round <= this.entries.length; round++) {
      if (signal?.aborted) return '';
      const oneSettled = Promise.race(Array.from(this.inFlightProbes.values(), (probe) => probe.then(() => undefined, () => undefined)));
      if (signal) {
        let resolveAbort: (() => void) | undefined;
        const aborted = new Promise<void>((resolve) => {
          resolveAbort = resolve;
        });
        const onAbort = (): void => resolveAbort?.();
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          await Promise.race([oneSettled, aborted]);
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
        if (signal.aborted) return '';
      } else {
        await oneSettled;
      }
      key = draw();
    }
    return key;
  }

  /** How many keys `next()` may hand out now. */
  usable(): number {
    const now = Date.now();
    return this.entries.filter((entry) => this.isUsable(entry, now)).length;
  }

  /** Marks a key quota-exhausted: it rests for the cooldown, then re-enters rotation. */
  markExhausted(key: string): void {
    this.markFailed(key, 'quota');
  }

  /**
   * Records a key-scoped failure. `quota` rests the key (Retry-After when
   * given, else the cooldown); `auth` and `billing` take it out until a probe
   * passes, or until the recheck delay has run when there is no probe. A
   * result whose `at` is older than the key's last recorded result is
   * ignored, so an old answer never undoes a newer one. An auth or billing
   * failure counts toward the recheck delay only when its request started
   * after the key's previous failure was recorded, strictly later: the
   * answers of requests that were in flight together (each drew the key
   * while it was ok, so each started no later than that record) count once.
   */
  markFailed(key: string, kind: KeyFailureKind, detail?: { retryAfterMs?: number; status?: number; at?: number }): void {
    const entry = this.entries.find((e) => e.key === key);
    if (!entry) return;
    const now = Date.now();
    const at = detail?.at ?? now;
    const { state } = entry;
    if (at < (state.lastOkAt ?? 0) || at < (state.lastFailAt ?? 0)) return;
    const usableBefore = this.usable();

    const previous = state.status;
    state.lastFailAt = at;
    state.kind = kind;
    if (kind === 'quota') {
      // A Retry-After of zero (or none) rests the key for the cooldown: the
      // point of the rest is that the next draw prefers another key. The bound
      // applies to what the server asked, never to the configured cooldown.
      const asked = detail?.retryAfterMs;
      const rest = asked !== undefined && asked > 0 ? Math.min(asked, this.maxRetryAfterMs) : this.cooldownMs;
      state.status = 'resting';
      state.until = now + rest;
      state.nextRecheckAt = undefined;
    } else {
      // One failure per piece of evidence: a request that started after the previous record. Eight concurrent
      // answers from requests that all drew the key while it was ok are one failure, so the first recheck stays at
      // recheckMs instead of the delay's ceiling. A request that started in the same millisecond as that record drew
      // the key before it was marked (a pool of several keys does not hand out a failed key before its recheck), so
      // it counts with the others.
      if (state.status !== 'failed' || at > state.updatedAt) state.failures += 1;
      state.status = 'failed';
      state.until = undefined;
      state.nextRecheckAt = now + this.recheckDelay(state.failures);
    }
    state.updatedAt = now;
    // A transition: the status changed (a key that was ok always changes here).
    this.log('warn', 'key_pool.key_failed', entry, previous !== state.status, {
      kind,
      status: detail?.status,
      retryAfterMs: kind === 'quota' ? (state.until ?? now) - now : undefined,
      failures: state.failures,
      nextRecheckAt: state.nextRecheckAt,
    });
    // One line when the last usable key goes out, never for a single-key pool
    // (which keeps sending its key) and never again while the pool stays out.
    if (this.entries.length > 1 && usableBefore > 0 && this.usable() === 0) {
      this.log('warn', 'key_pool.all_keys_failed', undefined, true, { kinds: this.kindsSeen(), retryAfterMs: this.soonestReturnMs(now) });
    }
    this.scheduleSave(entry);
    this.armRecheckTimer();
  }

  /** Records a success: the key is usable, its failure count cleared, its last-good time kept. */
  markSuccess(key: string, at?: number): void {
    const entry = this.entries.find((e) => e.key === key);
    if (!entry) return;
    const now = Date.now();
    const when = at ?? now;
    const { state } = entry;
    if (when < (state.lastFailAt ?? 0)) return;
    const previous = state.status;
    state.lastOkAt = when;
    if (state.status !== 'ok' || state.failures !== 0) {
      state.status = 'ok';
      state.failures = 0;
      state.kind = undefined;
      state.until = undefined;
      state.nextRecheckAt = undefined;
      state.updatedAt = now;
      if (previous !== 'ok') this.log('info', 'key_pool.key_recovered', entry, true, { by: 'success' });
      this.scheduleSave(entry);
      this.armRecheckTimer();
    }
  }

  /**
   * Probes every failed key whose recheck is due (one probe per key at a
   * time, each under the probe timeout) and applies the answers. Settles when
   * the probes this call started have settled. Without a probe, does nothing:
   * failed keys then return by time.
   */
  async recheck(): Promise<void> {
    if (!this.probe) return;
    const now = Date.now();
    const started: Promise<void>[] = [];
    for (const entry of this.entries) {
      if (entry.state.status !== 'failed') continue;
      if ((entry.state.nextRecheckAt ?? 0) > now) continue;
      started.push(this.probeEntry(entry));
    }
    await Promise.all(started);
  }

  /**
   * Probes failed keys on the pool's own clock: one timer per pool, armed to
   * the soonest `nextRecheckAt` of a failed key (so the first probe runs
   * `recheckMs` after the failure, where an interval fixed at start could run
   * it up to twice that late) and at the latest `intervalMs` ahead, re-armed
   * after each run, each failure, each success and each probe. A second call
   * replaces the first; the returned function stops it. The timer never
   * keeps the process alive and holds the pool weakly where the runtime has
   * `WeakRef`: a pool nothing else holds (a provider dropped without
   * `shutdown()`, a manager evicted from `createProviderManager()`'s cache)
   * ends its timer at its next run instead of being kept alive by it.
   */
  startRechecks(intervalMs: number = this.recheckMs): () => void {
    const every = positiveMs('the recheck interval', intervalMs, this.recheckMs);
    this.stopRechecks();
    this.recheckGeneration += 1;
    const generation = this.recheckGeneration;
    this.recheckSweepMs = every;
    this.armRecheckTimer();
    return () => {
      if (this.recheckGeneration === generation) this.stopRechecks();
    };
  }

  /** Stops the timer `startRechecks()` armed, if any. Probes already running finish. */
  stopRechecks(): void {
    this.recheckSweepMs = undefined;
    if (this.recheckTimer === undefined) return;
    clearTimeout(this.recheckTimer);
    this.recheckTimer = undefined;
  }

  /**
   * Ends the pool's work for a host that is shutting down: stops the recheck
   * timer, waits for the probes in flight (each bounded by the probe
   * timeout), then writes every pending state change (bounded by
   * `storeTimeoutMs`), so what a probe found during shutdown is kept and a
   * store that does not answer cannot hold the host. The providers'
   * `shutdown()` calls it.
   */
  async close(): Promise<void> {
    this.stopRechecks();
    await Promise.allSettled(Array.from(this.inFlightProbes.values()));
    await this.flush();
  }

  /** A copy of every key's state, for hosts and tests. */
  snapshot(): KeyState[] {
    return this.entries.map((entry) => ({ ...entry.state }));
  }

  /**
   * Writes every pending state change now and waits for the writes in
   * flight, at most `storeTimeoutMs`, so a host that is shutting down keeps
   * the keys' standing without hanging on a store that does not answer (one
   * warning when the deadline passes); the providers' `shutdown()` calls it.
   * Resolves at once without a store.
   */
  async flush(): Promise<void> {
    const pending = Array.from(this.pendingSaves.keys());
    for (const timer of this.pendingSaves.values()) clearTimeout(timer);
    this.pendingSaves.clear();
    for (const key of pending) {
      const entry = this.entries.find((e) => e.key === key);
      if (entry) void this.saveNow(entry);
    }
    if (this.inFlightSaves.size === 0) return;
    const settled = await this.withinDeadline(Promise.all(Array.from(this.inFlightSaves)), this.storeTimeoutMs);
    if (settled.outcome === 'timeout') {
      this.logger().warn('key_pool.store_failed', { poolId: this.id, op: 'flush', reason: 'timeout', timeoutMs: this.storeTimeoutMs, pending: this.inFlightSaves.size });
    }
  }

  // ---------------------------------------------------------------------------

  private isUsable(entry: Entry, now: number): boolean {
    const { state } = entry;
    if (state.status === 'ok') return true;
    if (state.status === 'resting') return (state.until ?? 0) <= now;
    // failed: with a probe, only a passed probe re-admits; without one, time does.
    if (this.probe) return false;
    return (state.nextRecheckAt ?? 0) <= now;
  }

  private recheckDelay(failures: number): number {
    const doublings = Math.max(0, Math.min(failures - 1, 20));
    return Math.min(this.recheckMs * 2 ** doublings, this.maxRecheckMs);
  }

  protected kindsSeen(): KeyFailureKind[] {
    const kinds = new Set<KeyFailureKind>();
    for (const entry of this.entries) if (entry.state.kind) kinds.add(entry.state.kind);
    return Array.from(kinds);
  }

  /** The soonest a key may come back, in ms from `now`, for an all-keys-failed error. */
  soonestReturnMs(now: number = Date.now()): number | undefined {
    let soonest: number | undefined;
    for (const entry of this.entries) {
      const { state } = entry;
      const at = state.status === 'resting' ? state.until : state.status === 'failed' ? state.nextRecheckAt : undefined;
      if (at === undefined) continue;
      const ms = Math.max(0, at - now);
      if (soonest === undefined || ms < soonest) soonest = ms;
    }
    return soonest;
  }

  /**
   * Arms (or re-arms) the one-shot recheck timer: to the soonest failed key's
   * recheck when the pool has a probe, and at the latest a sweep ahead.
   * Nothing while `startRechecks()` is off.
   */
  private armRecheckTimer(): void {
    const sweepMs = this.recheckSweepMs;
    if (sweepMs === undefined) return;
    if (this.recheckTimer !== undefined) {
      clearTimeout(this.recheckTimer);
      this.recheckTimer = undefined;
    }
    const now = Date.now();
    let due = now + sweepMs;
    if (this.probe) {
      for (const entry of this.entries) {
        if (entry.state.status !== 'failed') continue;
        const at = entry.state.nextRecheckAt ?? now;
        if (at < due) due = at;
      }
    }
    const ref = typeof WeakRef === 'function' ? new WeakRef<ApiKeyPool>(this) : undefined;
    const strong = ref ? undefined : this;
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      const pool = ref ? ref.deref() : strong;
      if (!pool || pool.recheckTimer !== timer) return;
      pool.recheckTimer = undefined;
      void pool
        .recheck()
        .catch(() => undefined)
        .finally(() => pool.armRecheckTimer());
    }, Math.max(0, due - now));
    unrefTimer(timer);
    this.recheckTimer = timer;
  }

  private scheduleDueRechecks(now: number): void {
    if (!this.probe) return;
    for (const entry of this.entries) {
      if (entry.state.status !== 'failed') continue;
      if ((entry.state.nextRecheckAt ?? 0) > now) continue;
      if (this.inFlightProbes.has(entry.key)) continue;
      void this.probeEntry(entry).catch(() => undefined);
    }
  }

  private probeEntry(entry: Entry): Promise<void> {
    const inFlight = this.inFlightProbes.get(entry.key);
    if (inFlight) return inFlight;
    const run = this.runProbe(entry).finally(() => {
      this.inFlightProbes.delete(entry.key);
    });
    this.inFlightProbes.set(entry.key, run);
    return run;
  }

  private async runProbe(entry: Entry): Promise<void> {
    if (!this.probe) return;
    const startedAt = Date.now();
    let result: ProbeResult = 'unknown';
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      result = await Promise.race([
        this.probe(entry.key, entry.state.kind),
        new Promise<ProbeResult>((resolve) => {
          timer = setTimeout(() => resolve('unknown'), this.probeTimeoutMs);
        }),
      ]);
    } catch {
      result = 'unknown';
    } finally {
      if (timer) clearTimeout(timer);
    }
    const { state } = entry;
    // A newer result (a request's success or failure after the probe began) wins over the probe.
    if (startedAt < (state.lastFailAt ?? 0) || startedAt < (state.lastOkAt ?? 0)) return;
    const now = Date.now();
    if (result === 'ok') {
      state.status = 'ok';
      state.failures = 0;
      state.kind = undefined;
      state.until = undefined;
      state.nextRecheckAt = undefined;
      state.lastOkAt = startedAt;
      state.updatedAt = now;
      this.log('info', 'key_pool.key_recovered', entry, true, { by: 'probe' });
      this.scheduleSave(entry);
      this.armRecheckTimer();
      return;
    }
    if (result === 'quota') {
      state.status = 'resting';
      state.kind = 'quota';
      state.until = now + this.cooldownMs;
      state.nextRecheckAt = undefined;
      state.updatedAt = now;
      this.log('warn', 'key_pool.probe_failed', entry, true, { result });
      this.scheduleSave(entry);
      this.armRecheckTimer();
      return;
    }
    // auth, billing or unknown: still out; the next recheck waits longer.
    state.failures += 1;
    if (result !== 'unknown') state.kind = result;
    state.nextRecheckAt = now + this.recheckDelay(state.failures);
    state.updatedAt = now;
    this.log('warn', 'key_pool.probe_failed', entry, false, { result, failures: state.failures, nextRecheckAt: state.nextRecheckAt });
    this.scheduleSave(entry);
    this.armRecheckTimer();
  }

  /**
   * A store call raced against a deadline; what settles after the deadline is ignored, a late rejection included.
   * The deadline's timer keeps the process alive while it runs (it is cleared as soon as the call settles): a host
   * that awaits `ready()` or `flush()` on a store whose call never settles and holds no handle of its own reaches
   * the deadline and its warning, instead of exiting with the wait unfinished.
   */
  private withinDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<StoreOutcome<T>> {
    return new Promise<StoreOutcome<T>>((resolve) => {
      const timer = setTimeout(() => resolve({ outcome: 'timeout' }), timeoutMs);
      work.then(
        (value) => {
          clearTimeout(timer);
          resolve({ outcome: 'ok', value });
        },
        (error: unknown) => {
          clearTimeout(timer);
          resolve({ outcome: 'error', error });
        },
      );
    });
  }

  private async loadState(): Promise<void> {
    const store = this.store;
    if (!store || !this.id || this.entries.length === 0) return;
    // The load starts now, as ready() is called; a store whose load throws before it returns a promise is handled
    // as a rejection, and a load that never settles ends at the deadline, its late rows ignored.
    let work: Promise<KeyState[] | null>;
    try {
      work = Promise.resolve(store.load(this.id));
    } catch (error) {
      work = Promise.reject(error);
    }
    const loaded = await this.withinDeadline(work, this.loadTimeoutMs);
    if (loaded.outcome === 'timeout') {
      this.logger().warn('key_pool.store_failed', { poolId: this.id, op: 'load', reason: 'timeout', timeoutMs: this.loadTimeoutMs });
      return;
    }
    if (loaded.outcome === 'error') {
      const error = loaded.error;
      this.logger().warn('key_pool.store_failed', { poolId: this.id, op: 'load', error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const rows = loaded.value;
    if (!rows) return;
    let applied = 0;
    let otherVersion: number | undefined;
    for (const row of rows) {
      const version: number = row.version;
      if (version !== 1) {
        otherVersion = version;
        continue;
      }
      const entry = this.entries.find((e) => e.state.fingerprint === row.fingerprint);
      if (!entry) continue;
      if (!ApiKeyPool.rowIsNewer(row, entry.state)) continue;
      entry.state = { ...row, label: entry.state.label };
      applied += 1;
    }
    if (otherVersion !== undefined) {
      this.logger().warn('key_pool.store_failed', { poolId: this.id, op: 'load', reason: 'version', version: otherVersion });
    }
    this.logger().debug?.('key_pool.state_loaded', { poolId: this.id, rows: rows.length, applied });
    // Loaded failed keys may be due already: the timer, when on, probes them at once.
    if (applied > 0) this.armRecheckTimer();
  }

  /**
   * Whether a stored row replaces the in-memory state: a key with no recorded
   * result (nothing has succeeded or failed on it in this process) takes its
   * row; otherwise the row wins only when its latest result (a success or a
   * failure, by the time its request started) is later than the latest
   * result recorded here, the order the pool keeps its own results in. Both
   * sides are compared by their requests' start times, never one side's
   * write time against the other's start time, so a row written while a
   * request was in flight, about an older request, cannot undo the result
   * that request recorded when it answered.
   */
  private static rowIsNewer(row: KeyState, state: KeyState): boolean {
    if (state.lastOkAt === undefined && state.lastFailAt === undefined) return true;
    const rowLatest = Math.max(row.lastOkAt ?? 0, row.lastFailAt ?? 0);
    const stateLatest = Math.max(state.lastOkAt ?? 0, state.lastFailAt ?? 0);
    return rowLatest > stateLatest;
  }

  private scheduleSave(entry: Entry): void {
    if (!this.store || !this.id) return;
    const pending = this.pendingSaves.get(entry.key);
    if (pending) clearTimeout(pending);
    const timer = setTimeout(() => {
      this.pendingSaves.delete(entry.key);
      void this.saveNow(entry);
    }, SAVE_DEBOUNCE_MS);
    unrefTimer(timer);
    this.pendingSaves.set(entry.key, timer);
  }

  /** Writes one key's state to the store now; the write is tracked so `flush()` can wait for it. */
  private saveNow(entry: Entry): Promise<void> {
    const store = this.store;
    if (!store || !this.id) return Promise.resolve();
    const snapshot = { ...entry.state };
    const write: Promise<void> = store.save(this.id, snapshot)
      .then(() => this.logger().debug?.('key_pool.state_saved', { poolId: this.id, label: snapshot.label, status: snapshot.status }))
      .catch((error: unknown) => {
        const now = Date.now();
        if (now - this.lastStoreFailureLog < STORE_FAILURE_LOG_INTERVAL_MS) return;
        this.lastStoreFailureLog = now;
        this.logger().warn('key_pool.store_failed', { poolId: this.id, op: 'save', error: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => {
        this.inFlightSaves.delete(write);
      });
    this.inFlightSaves.add(write);
    return write;
  }

  private logger(): ILogger {
    this.loggerInstance ??= this.configuredLogger ?? createLogger('key-pool');
    return this.loggerInstance;
  }

  /**
   * One line per state transition; a repeat of the same event for the same
   * key without a transition is throttled to once per cooldown.
   */
  private log(level: 'info' | 'warn', event: string, entry: Entry | undefined, transition: boolean, meta: Record<string, unknown>): void {
    const throttleKey = `${event}:${entry?.state.fingerprint ?? '*'}`;
    const now = Date.now();
    if (!transition) {
      const last = this.lastLogged.get(throttleKey) ?? 0;
      if (now - last < this.cooldownMs) return;
    }
    this.lastLogged.set(throttleKey, now);
    const fields: Record<string, unknown> = {
      poolId: this.id || undefined,
      fingerprint: entry?.state.fingerprint,
      label: entry && entry.key.length > 4 ? entry.state.label : undefined,
      keyStatus: entry?.state.status,
    };
    for (const [k, v] of Object.entries(meta)) if (v !== undefined) fields[k] = v;
    this.logger()[level](event, fields);
  }
}
