import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalCrossEncoderConfig } from '../../../../rag/reranking/providers/LocalCrossEncoderReranker.js';
import { assertRecallConfig, RecallOptionError } from '../budget.js';
import { RecallReranker, RERANK_DEFAULTS } from '../rerank.js';

const constructed: LocalCrossEncoderConfig[] = [];
let allReadyCalls = 0;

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

    async allReady(): Promise<void> {
      allReadyCalls += 1;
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
    allReadyCalls = 0;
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
      expect(constructed[0].workerPoolSize).toBeUndefined();
      expect(constructed[0].modelFileName).toBeUndefined();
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

  it('validates workerPoolSize, modelFileName, and neighborExpansion in assertRecallConfig and forwards to LocalCrossEncoderReranker', async () => {
    expect(() =>
      assertRecallConfig(
        {
          rerank: {
            ...BASE,
            workerPoolSize: 2,
            modelFileName: 'model_qint8_arm64',
          },
          neighborExpansion: { window: 1, maxSeedHits: 4, maxNeighborSlots: 4 },
        },
        'test',
      ),
    ).not.toThrow();

    for (const badPool of [0, -1, 33, 1.5, Number.NaN, '2' as unknown as number]) {
      expect(() =>
        assertRecallConfig({ rerank: { ...BASE, workerPoolSize: badPool } }, 'test'),
      ).toThrow(RecallOptionError);
    }

    for (const badFile of ['', '   ', '../secret.onnx', 42 as unknown as string]) {
      expect(() =>
        assertRecallConfig({ rerank: { ...BASE, modelFileName: badFile } }, 'test'),
      ).toThrow(RecallOptionError);
    }

    expect(() =>
      assertRecallConfig(
        { neighborExpansion: { window: 2 as unknown as 1 } },
        'test',
      ),
    ).toThrow(RecallOptionError);

    expect(() =>
      assertRecallConfig(
        { neighborExpansion: { maxNeighborSlots: -1 } },
        'test',
      ),
    ).toThrow(RecallOptionError);

    const reranker = new RecallReranker({
      ...BASE,
      workerPoolSize: 3,
      modelFileName: '  model_qint8_arm64  ',
    });
    try {
      reranker.start();
      await reranker.ready();
      await reranker.allReady();
      expect(allReadyCalls).toBe(1);
      expect(constructed).toHaveLength(1);
      expect(constructed[0]).toMatchObject({
        workerPoolSize: 3,
        modelFileName: 'model_qint8_arm64',
      });
    } finally {
      await reranker.dispose();
    }
  });
});
