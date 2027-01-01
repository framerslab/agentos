import type { SoulMind } from '../../../api/runtime/soulStore.js';
import type { Memory } from './facade/Memory.js';

/**
 * Deletes the records that need the trace rows first, then the mind's copies and finally the store's.
 * Returns the number of rows deleted. On failure, `deleted` on the error counts the rows the mind took.
 */
export async function deleteTracesForGood(input: {
  memory: Memory;
  mind?: Pick<SoulMind, 'deleteTraces'>;
  ids: readonly string[];
  documentChunks?: 'delete';
}): Promise<number> {
  const { memory, mind, ids, documentChunks } = input;
  let deleted = 0;
  try {
    if (mind) {
      if (documentChunks === 'delete') await memory.deleteDocumentChunksOf(ids);
      await memory.deleteGraphRecordsOf(ids);
      try {
        deleted = (await mind.deleteTraces(ids)).deleted;
      } catch (error) {
        // The mind may have deleted some rows before it failed.
        memory.markErasureOwed();
        throw error;
      }
      if (deleted > 0) memory.markErasureOwed();
    }
    try {
      const result = documentChunks === 'delete'
        ? await memory.deleteTraces(ids, { documentChunks })
        : await memory.deleteTraces(ids);
      deleted += result.deleted;
    } catch (error) {
      // Once the mind has taken every row, only the index rewrite and checkpoint remain.
      if (!mind || (await memory.storedTracesAmong(ids)).length > 0) throw error;
      memory.markErasureOwed();
    }
    return deleted;
  } catch (error) {
    const failure = error instanceof Error && Object.isExtensible(error) && !('deleted' in error)
      ? error
      : Object.assign(new Error(error instanceof Error ? error.message : String(error)), { cause: error });
    throw Object.assign(failure, { deleted });
  }
}
