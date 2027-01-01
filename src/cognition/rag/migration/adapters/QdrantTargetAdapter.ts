/**
 * @fileoverview Qdrant target adapter for the migration engine.
 * @module rag/migration/adapters/QdrantTargetAdapter
 *
 * Writes vector data to Qdrant collections and non-vector data
 * to a sidecar SQLite file. Creates collections with appropriate
 * vector configuration on first write.
 */

import type { IMigrationTarget } from '../types.js';
import type { BrainScopeIdForm } from '../../../memory/retrieval/store/scopeIdForm.js';
import { QdrantSidecarTarget } from './sidecarScopeIdForms.js';

/** Tables that go into Qdrant as point collections. */
const QDRANT_COLLECTIONS = new Set(['memory_traces', 'document_chunks']);

export class QdrantTargetAdapter implements IMigrationTarget {
  private createdCollections = new Set<string>();
  private readonly sidecar?: QdrantSidecarTarget;

  /**
   * These brains as the sidecar holds them, with their scope-id forms; set only with a
   * sidecar, since a target with none cannot report the form of what it holds.
   */
  readonly scopeIdForms?: (brainIds?: readonly string[]) => Promise<Map<string, BrainScopeIdForm>>;

  /** Removes one brain's scope-id form record from the sidecar; set only with a sidecar. */
  readonly clearScopeIdForm?: (brainId: string) => Promise<void>;

  /**
   * @param url    - Qdrant base URL.
   * @param apiKey - Optional API key for cloud instances.
   * @param sidecarPath - The SQLite file that takes the tables other than the vectors.
   */
  constructor(
    private readonly url: string,
    private readonly apiKey?: string,
    sidecarPath?: string,
    tablePrefix?: string,
  ) {
    if (sidecarPath) {
      const sidecar = new QdrantSidecarTarget(sidecarPath, tablePrefix);
      this.sidecar = sidecar;
      this.scopeIdForms = (brainIds) => sidecar.scopeIdForms(brainIds);
      this.clearScopeIdForm = (brainId) => sidecar.clearScopeIdForm(brainId);
    }
  }

  /** Build fetch headers. */
  private _headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) h['api-key'] = this.apiKey;
    return h;
  }

  /**
   * Ensure a Qdrant collection exists with the correct vector configuration.
   * For non-vector tables, ensures the sidecar SQLite file has the table.
   */
  async ensureTable(table: string, sampleRow: Record<string, unknown>): Promise<void> {
    if (QDRANT_COLLECTIONS.has(table)) {
      if (this.createdCollections.has(table)) return;
      // Determine vector dimensions from sample row.
      const embedding = sampleRow['embedding'];
      const dim = Array.isArray(embedding)
        ? embedding.length
        : (embedding instanceof Buffer ? embedding.byteLength / 4 : 1536);

      // Check if collection already exists.
      const checkRes = await fetch(`${this.url}/collections/${table}`, {
        headers: this._headers(),
      });

      if (!checkRes.ok) {
        // Create the collection with cosine distance.
        await fetch(`${this.url}/collections/${table}`, {
          method: 'PUT',
          headers: this._headers(),
          body: JSON.stringify({
            vectors: { size: dim, distance: 'Cosine' },
          }),
        });
      }

      this.createdCollections.add(table);
      return;
    }

    if (!this.sidecar) {
      throw new Error(`Qdrant target requires sidecarPath to migrate non-vector table '${table}'.`);
    }
    await this.sidecar.ensureTable(table, sampleRow);
  }

  /**
   * Write a batch of rows as Qdrant points.
   * Extracts `id` and `embedding` fields; everything else becomes payload.
   */
  async writeBatch(table: string, rows: Record<string, unknown>[]): Promise<number> {
    if (rows.length === 0) return 0;

    if (QDRANT_COLLECTIONS.has(table)) {
      // Convert rows to Qdrant point format.
      const points = rows.map(row => {
        const { id, embedding, ...payload } = row;
        // Convert Buffer embedding to number[] if needed.
        let vector: number[];
        if (embedding instanceof Buffer) {
          const f32 = new Float32Array(embedding.buffer, embedding.byteOffset, embedding.byteLength / 4);
          vector = Array.from(f32);
        } else if (Array.isArray(embedding)) {
          vector = embedding as number[];
        } else {
          vector = []; // Fallback — shouldn't happen.
        }

        return {
          id: String(id),
          vector,
          payload,
        };
      });

      // Upsert points in a single batch request.
      const wait = table === 'memory_traces' && this.sidecar ? '?wait=true' : '';
      const res = await fetch(`${this.url}/collections/${table}/points${wait}`, {
        method: 'PUT',
        headers: this._headers(),
        body: JSON.stringify({ points }),
      });

      return res.ok ? points.length : 0;
    }

    if (!this.sidecar) {
      throw new Error(`Qdrant target requires sidecarPath to migrate non-vector table '${table}'.`);
    }

    // The sidecar holds no traces. Read just the owners and deletion flags of the linked points.
    if (table === 'prospective_items') {
      const ids = [...new Set(rows.flatMap((row) => typeof row.source_trace_id === 'string' ? [row.source_trace_id] : []))];
      if (ids.length) {
        const response = await fetch(`${this.url}/collections/memory_traces/points`, {
          method: 'POST',
          headers: this._headers(),
          body: JSON.stringify({ ids, with_payload: ['brain_id', 'deleted'], with_vector: false }),
        });
        const live = new Map<string, string>();
        if (response.ok) {
          const { result } = await response.json() as { result: Array<{ id: string; payload?: { brain_id?: string; deleted?: number } }> };
          for (const { id, payload } of result) {
            if (payload?.brain_id && Number(payload.deleted ?? 0) === 0) live.set(String(id), payload.brain_id);
          }
        } else if (response.status !== 404) throw new Error('Could not check the source traces of the reminders.');
        return this.sidecar.writeBatch(table, rows, live);
      }
    }
    return this.sidecar.writeBatch(table, rows);
  }

  /** Close connections. */
  async close(): Promise<void> {
    await this.sidecar?.close();
  }
}
