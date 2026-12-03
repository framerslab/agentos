/** Owns one local cross-encoder session. The parent sends at most one pass at a time. */
import { parentPort, workerData } from 'node:worker_threads';
import { LocalCrossEncoderSession } from './LocalCrossEncoderReranker.js';
import type {
  LocalRerankWorkerMessage,
  LocalRerankWorkerOptions,
  LocalRerankWorkerRequest,
} from './localRerankWorkerClient.js';

async function serve(): Promise<void> {
  const port = parentPort;
  if (!port) return;
  const options = workerData as LocalRerankWorkerOptions;
  const reply = (message: LocalRerankWorkerMessage): void => port.postMessage(message);
  const model = new LocalCrossEncoderSession(options.config, options.cacheSettings);
  try {
    await model.initialize(options.modelId);
  } catch {
    reply({ kind: 'load_failed' });
    return;
  }

  port.on('message', async ({ id, query, texts, topN }: LocalRerankWorkerRequest) => {
    try {
      const output = await model.rerank(
        { query, documents: texts.map((content, index) => ({ id: String(index), content })) },
        { providerId: 'local', modelId: options.modelId, topN },
      );
      reply({
        kind: 'result',
        id,
        value: {
          scores: output.results.map(({ id: index, relevanceScore }) => ({ index: Number(index), relevanceScore })),
          diagnostics: output.diagnostics,
        },
      });
    } catch {
      reply({ kind: 'error', id });
    }
  });
  reply({ kind: 'ready' });
}

void serve();
