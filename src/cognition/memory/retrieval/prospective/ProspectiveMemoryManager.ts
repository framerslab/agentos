/**
 * @fileoverview Prospective Memory Manager — goal/intention-triggered reminders.
 *
 * Prospective memory = memory for future intentions (e.g., "remind me to...",
 * "I need to...", "when X happens, do Y").
 *
 * Trigger types:
 * - time_based: Fires at or after a specified timestamp
 * - event_based: Fires when a named event occurs
 * - context_based: Fires when semantic similarity to a cue exceeds threshold
 *
 * Checked each turn before prompt construction. Triggered items are
 * injected into the "Reminders" section of the assembled memory context.
 *
 * @module agentos/memory/prospective/ProspectiveMemoryManager
 */

import type { IEmbeddingManager } from '../../../../core/embeddings/IEmbeddingManager.js';
import type { CognitiveRetrievalOptions, MemoryScope } from '../../core/types.js';
import { uuid } from '../../core/util/crossPlatformCrypto.js';
import type { Brain } from '../store/Brain.js';
import { activeReminders, claimReminder, deleteReminder, HEARD_LIMIT, insertReminder, saveCue, stillHeld } from './reminderRows.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The condition that makes a reminder due. */
export type ProspectiveTriggerType = 'time_based' | 'event_based' | 'context_based';

/** A reminder and the conditions under which it can be delivered. */
export interface ProspectiveMemoryItem {
  id: string;
  /** Scope that owns this reminder. Defaults to `user`. */
  scope?: MemoryScope;
  /** Without an owner the reminder is available to every call of this agent. */
  scopeId?: string;
  /** Set on a reminder taken from a conversation. */
  heard?: boolean;
  /** What the agent should remember to do. */
  content: string;
  /** How this memory is triggered. */
  triggerType: ProspectiveTriggerType;
  /** For time_based: Unix ms when this should fire. */
  triggerAt?: number;
  /** For event_based: event name to match. */
  triggerEvent?: string;
  /** For context_based: embedding of the cue phrase. */
  cueEmbedding?: number[];
  /** For context_based: raw cue text (for display). */
  cueText?: string;
  /** Minimum similarity for context-based triggers. @default 0.7 */
  similarityThreshold?: number;
  /** Importance / priority. */
  importance: number;
  /** Whether this has been triggered and delivered. */
  triggered: boolean;
  /** Whether to re-trigger (recurring). */
  recurring: boolean;
  /** Creation timestamp. */
  createdAt: number;
  /** Source trace ID (if linked to a memory trace). */
  sourceTraceId?: string;
  /**
   * Optional visibility/restriction rank (higher = more restricted). When set,
   * the item is withheld from {@link ProspectiveMemoryManager.check} whenever
   * the caller's `maxTierRank` is lower. Generic: callers map their own tier
   * system (e.g. content policy tiers) to a numeric rank.
   */
  tierRank?: number;
}

// ---------------------------------------------------------------------------
// ProspectiveMemoryManager
// ---------------------------------------------------------------------------

type Scopes = NonNullable<CognitiveRetrievalOptions['scopes']>;

function visible(item: ProspectiveMemoryItem, scopes: Scopes): boolean {
  return item.scopeId === undefined || scopes.some(
    ({ scope, scopeId }) => scope === (item.scope ?? 'user') && scopeId === item.scopeId,
  );
}

/** Registers reminders and checks which ones are due on each turn. */
export class ProspectiveMemoryManager {
  private items: Map<string, ProspectiveMemoryItem> = new Map();
  private writes: Promise<void> = Promise.resolve();
  private writeError?: unknown;
  private readonly removed = new Set<string>();
  private lastHeard = 0;

  constructor(
    private readonly embeddingManager?: IEmbeddingManager,
    private readonly storage?: { brain: () => Brain | null; agentId: string; hasTrace?: (id: string) => boolean },
  ) {}

  /**
   * Register a new prospective memory item.
   */
  async register(
    input: Omit<ProspectiveMemoryItem, 'id' | 'triggered' | 'createdAt' | 'cueEmbedding'> & { cueText?: string },
  ): Promise<ProspectiveMemoryItem> {
    let cueEmbedding: number[] | undefined;
    if (input.triggerType === 'context_based' && input.cueText && this.embeddingManager) {
      const resp = await this.embeddingManager.generateEmbeddings({ texts: input.cueText });
      if (resp.embeddings[0]?.length) cueEmbedding = resp.embeddings[0];
    }

    const storage = this.storage;
    const brain = storage?.brain();
    const item: ProspectiveMemoryItem = {
      ...input,
      id: `pm_${uuid()}`,
      scope: input.scope ?? 'user',
      cueEmbedding,
      triggered: false,
      // Break ties when several notes come from one drain in the same millisecond.
      createdAt: input.heard ? (this.lastHeard = Math.max(Date.now(), this.lastHeard + 1)) : Date.now(),
    };
    if (brain && storage) {
      await this.writes;
      await insertReminder(brain, storage.agentId, item);
    } else if (item.sourceTraceId !== undefined && storage?.hasTrace && !storage.hasTrace(item.sourceTraceId)) {
      throw new Error('Cannot register reminder: the source trace is missing or deleted.');
    }
    this.items.set(item.id, item);
    if (item.heard) {
      const heard = [...this.items.values()].filter(
        (other) => other.heard && other.scope === item.scope && other.scopeId === item.scopeId,
      );
      for (const oldest of heard.slice(0, Math.max(0, heard.length - HEARD_LIMIT))) this.items.delete(oldest.id);
    }
    return item;
  }

  private queue(write: () => Promise<void>): void {
    this.writes = this.writes.then(write).catch((error: unknown) => {
      this.writeError ??= error;
    });
  }

  /** Persists reminders registered before the store acquired its Brain. */
  attach(brain: Brain): void {
    const items = [...this.items.values()];
    if (!items.length || !this.storage) return;
    const { agentId } = this.storage;
    // Each on its own: one that is refused keeps no other from being saved.
    for (const item of items) this.queue(() => insertReminder(brain, agentId, item));
  }

  /** Waits for queued writes and reports a failure even if a prompt was assembled in between. */
  async settled(): Promise<void> {
    await this.writes;
    if (this.writeError !== undefined) {
      const error = this.writeError;
      this.writeError = undefined;
      throw error;
    }
  }

  /** Refreshes the host's cache, or reads just the scopes of a check. */
  async refresh(scopes?: Scopes): Promise<ProspectiveMemoryItem[]> {
    const brain = this.storage?.brain();
    if (!brain || !this.storage) {
      return this.getActive().filter((item) => !scopes || visible(item, scopes));
    }
    await this.writes;
    const rows = await activeReminders(brain, this.storage.agentId, scopes);
    const active = rows.filter((item) => !this.removed.has(item.id));
    // What the process holds for other scopes stays, so that a host can still remove it by id.
    this.forget((item) => !scopes || visible(item, scopes));
    for (const item of active) this.items.set(item.id, item);
    return active;
  }

  /** Rebuilds missing or incompatible cues in one request, leaving failed texts for a later check. */
  private async repairCues(items: ProspectiveMemoryItem[], dimension: number): Promise<void> {
    if (!dimension || !this.embeddingManager) return;
    const stale = items.filter((item) =>
      item.triggerType === 'context_based' && item.cueText && item.cueEmbedding?.length !== dimension,
    );
    if (!stale.length) return;
    const { embeddings } = await this.embeddingManager.generateEmbeddings({ texts: stale.map((item) => item.cueText!) });
    const brain = this.storage?.brain();
    for (const [index, item] of stale.entries()) {
      const vector = embeddings[index];
      if (vector?.length !== dimension) continue;
      if (brain && this.storage) await saveCue(brain, this.storage.agentId, item, vector);
      item.cueEmbedding = vector;
    }
  }

  /**
   * Check all prospective memories against the current context.
   * Returns items that should fire this turn.
   */
  async check(context: {
    now?: number;
    events?: string[];
    queryText?: string;
    queryEmbedding?: number[];
    /** Scopes being read on this turn, in addition to agent-wide reminders. */
    scopes?: CognitiveRetrievalOptions['scopes'];
    /**
     * Optional visibility ceiling. Items whose `tierRank` is greater than this
     * are withheld (not fired, not marked triggered) so they remain eligible
     * on a later turn at a higher ceiling. Omitted / non-finite → no gating.
     */
    maxTierRank?: number;
  }, deferClaim = false): Promise<ProspectiveMemoryItem[]> {
    const scopes = context.scopes ?? [];
    const active = await this.refresh(scopes);
    const now = context.now ?? Date.now();
    const triggered: ProspectiveMemoryItem[] = [];
    const eligible = active.filter((item) =>
      !(Number.isFinite(item.tierRank) && Number.isFinite(context.maxTierRank) && item.tierRank! > context.maxTierRank!),
    );
    // A cue that cannot be embedded now waits for a later check and holds no other reminder back.
    await this.repairCues(eligible, context.queryEmbedding?.length ?? 0).catch(() => undefined);

    for (const item of eligible) {
      let shouldFire = false;

      switch (item.triggerType) {
        case 'time_based':
          if (item.triggerAt && now >= item.triggerAt) {
            shouldFire = true;
          }
          break;

        case 'event_based':
          if (item.triggerEvent && context.events?.includes(item.triggerEvent)) {
            shouldFire = true;
          }
          break;

        case 'context_based':
          if (context.queryEmbedding && item.cueEmbedding?.length && item.cueEmbedding.length === context.queryEmbedding.length) {
            const similarity = cosineSimilarity(item.cueEmbedding, context.queryEmbedding);
            if (similarity >= (item.similarityThreshold ?? 0.7)) {
              shouldFire = true;
            }
          }
          break;
      }

      if (shouldFire) triggered.push(item);
    }

    triggered.sort((a, b) => b.importance - a.importance);
    return deferClaim ? triggered : this.claim(triggered);
  }

  /** Delivers the selected items in priority order. A later failure cannot undo an earlier delivery. */
  async claim(items: ProspectiveMemoryItem[]): Promise<ProspectiveMemoryItem[]> {
    const brain = this.storage?.brain();
    const delivered: ProspectiveMemoryItem[] = [];
    for (const item of items) {
      if (this.removed.has(item.id)) continue;
      try {
        if (brain && this.storage) {
          if (!(await claimReminder(brain, this.storage.agentId, item))) {
            this.items.delete(item.id);
            continue;
          }
        } else if (!this.items.has(item.id) || (item.triggered && !item.recurring)) continue;
      } catch (error) {
        if (!delivered.length) throw error;
        break;
      }
      item.triggered = true;
      delivered.push(item);
    }
    return delivered;
  }

  /** Rechecks the selected rows without claiming a second delivery. */
  async retained(items: ProspectiveMemoryItem[]): Promise<ProspectiveMemoryItem[]> {
    const brain = this.storage?.brain();
    const kept: ProspectiveMemoryItem[] = [];
    for (const item of items) {
      if (this.removed.has(item.id)) continue;
      if (brain && this.storage ? await stillHeld(brain, this.storage.agentId, item) : this.items.has(item.id)) {
        kept.push(item);
      }
    }
    return kept;
  }

  /** Drops cached reminders when the store deletes their owner or their source. */
  forget(where: (item: ProspectiveMemoryItem) => boolean): void {
    for (const item of this.items.values()) if (where(item)) this.items.delete(item.id);
  }

  /** Remove a prospective memory item. */
  remove(id: string): boolean {
    if (!this.items.delete(id)) return false;
    const brain = this.storage?.brain();
    if (brain && this.storage) {
      const { agentId } = this.storage;
      this.removed.add(id);
      this.queue(async () => {
        await deleteReminder(brain, agentId, id);
        this.removed.delete(id);
      });
    }
    return true;
  }

  /**
   * Get all active (non-triggered or recurring) items.
   */
  getActive(): ProspectiveMemoryItem[] {
    return Array.from(this.items.values()).filter(
      (item) => !item.triggered || item.recurring,
    );
  }

  /**
   * Get total item count.
   */
  getCount(): number {
    return this.items.size;
  }

  /**
   * Clear all items.
   */
  clear(): void {
    const brain = this.storage?.brain();
    if (brain && this.storage) {
      const { agentId } = this.storage;
      this.queue(() => deleteReminder(brain, agentId));
    }
    this.items.clear();
  }
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}
