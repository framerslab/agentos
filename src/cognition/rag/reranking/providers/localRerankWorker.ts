/** Owns one local cross-encoder session. The parent sends at most one pass at a time. */
import { register } from 'node:module';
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
  // ONNX Runtime 1.21 is unsafe across Node environments. Use the fixed
  // binding in this thread while leaving the host's Transformers.js intact.
  register('./localRerankOrtLoader.js', import.meta.url);
  const options = workerData as LocalRerankWorkerOptions;
  const reply = (message: LocalRerankWorkerMessage): void => port.postMessage(message);
  const model = new LocalCrossEncoderSession(options.config, options.cacheSettings);
  const dispose = async (): Promise<void> => {
    try {
      await model.dispose();
    } catch {
      // This worker is closing even if the backend could not dispose its session.
    } finally {
      port.close();
    }
  };
  try {
    await model.initialize(options.modelId);
  } catch {
    reply({ kind: 'load_failed' });
    await dispose();
    return;
  }

  port.on('message', async (message: LocalRerankWorkerRequest | 'dispose') => {
    if (message === 'dispose') {
      await dispose();
      return;
    }
    const { id, query, texts, topN } = message;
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
