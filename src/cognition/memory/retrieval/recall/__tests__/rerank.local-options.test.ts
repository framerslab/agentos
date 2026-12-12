import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalCrossEncoderConfig } from '../../../../rag/reranking/providers/LocalCrossEncoderReranker.js';
import { RecallReranker, RERANK_DEFAULTS } from '../rerank.js';

const constructed: LocalCrossEncoderConfig[] = [];

vi.mock('../../../../rag/reranking/providers/LocalCrossEncoderReranker.js', () => ({
  LocalCrossEncoderReranker: class {
    readonly providerId = 'local' as const;

    constructor(config: LocalCrossEncoderConfig) {
      constructed.push(config);
    }

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async initialize(): Promise<void> {
      return undefined;
    }

    async rerank(input: { documents: Array<{ id: string; content: string }> }) {
      return {
        results: input.documents.map((doc, index) => ({
          id: doc.id,
          content: doc.content,
          relevanceScore: 1 - index / Math.max(1, input.documents.length),
        })),
      };
    }

    async dispose(): Promise<void> {
      return undefined;
    }
  },
}));

describe('RecallReranker local provider configuration', () => {
  const BASE = {
    kind: 'local' as const,
    model: 'Xenova/ms-marco-MiniLM-L-6-v2',
    revision: 'a09144355adeed5f58c8ed011d209bf8ee5a1fec',
  };

  beforeEach(() => {
    constructed.length = 0;
  });

  it('defaults maxSequenceLength to RERANK_DEFAULTS.localMaxSequenceLength (256) when omitted', async () => {
    expect(RERANK_DEFAULTS.localMaxSequenceLength).toBe(256);
    const reranker = new RecallReranker(BASE);
    try {
      reranker.start();
      await reranker.ready();
      expect(constructed).toHaveLength(1);
      expect(constructed[0]).toMatchObject({
        providerId: 'local',
        defaultModelId: BASE.model,
        revision: BASE.revision,
        maxSequenceLength: 256,
      });
    } finally {
      await reranker.dispose();
    }
  });

  it('honors an explicit maxSequenceLength over the memory-recall default', async () => {
    for (const maxSequenceLength of [128, 512]) {
      constructed.length = 0;
      const reranker = new RecallReranker({ ...BASE, maxSequenceLength });
      try {
        reranker.start();
        await reranker.ready();
        expect(constructed).toHaveLength(1);
        expect(constructed[0].maxSequenceLength).toBe(maxSequenceLength);
      } finally {
        await reranker.dispose();
      }
    }
  });
});
