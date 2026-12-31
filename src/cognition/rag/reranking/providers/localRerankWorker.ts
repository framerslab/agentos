/** Owns one local cross-encoder session. The parent sends at most one pass at a time. */
import { LocalCrossEncoderSession } from './LocalCrossEncoderReranker.js';
import type {
  LocalRerankWorkerMessage,
  LocalRerankWorkerOptions,
  LocalRerankWorkerRequest,
} from './localRerankWorkerClient.js';

async function serve(): Promise<void> {
  const proc = process;
  const send = proc.send?.bind(proc);
  if (!send) return;
  // An idle parent may exit without explicitly disposing the provider.
  proc.once('disconnect', () => proc.exit());
  const options = await new Promise<LocalRerankWorkerOptions>((resolve) => proc.once('message', resolve));
  const reply = (message: LocalRerankWorkerMessage): void => {
    if (proc.connected) send(message, (error) => {
      if (error && proc.connected) proc.disconnect?.();
    });
  };
  const model = new LocalCrossEncoderSession(options.config, options.cacheSettings);
  let disposed = false;
  let ready = false;
  const dispose = async (): Promise<void> => {
    try {
      await model.dispose();
    } catch {
      // This worker is closing even if the backend could not dispose its session.
    } finally {
      if (proc.connected) proc.disconnect?.();
    }
  };

  proc.on('message', async (message: LocalRerankWorkerRequest | 'dispose') => {
    if (message === 'dispose') {
      if (disposed) return;
      disposed = true;
      if (!ready) {
        // Exit immediately via IPC disconnect listener without blocking behind a stalled model load.
        if (proc.connected) proc.disconnect?.();
        return;
      }
      await dispose();
      return;
    }
    if (!ready || disposed) return;
    const { id, query, texts, topN, maxSequenceLength, batchSize, pieceMaxChars, maxQueryTokens } = message;
    const passStarted = performance.now();
    try {
      const output = await model.scorePass(
        { query, documents: texts.map((content, index) => ({ id: String(index), content })) },
        { providerId: 'local', modelId: options.modelId, topN },
        {
          ...(maxSequenceLength !== undefined ? { maxSequenceLength } : {}),
          ...(batchSize !== undefined ? { batchSize } : {}),
          ...(pieceMaxChars !== undefined ? { pieceMaxChars } : {}),
          ...(maxQueryTokens !== undefined ? { maxQueryTokens } : {}),
        },
      );
      const workerElapsedMs = Math.max(0, performance.now() - passStarted);
      const workerRssBytes =
        typeof proc.memoryUsage === 'function' ? proc.memoryUsage().rss : undefined;
      reply({
        kind: 'result',
        id,
        value: {
          scores: output.results.map(({ id: index, relevanceScore }) => ({ index: Number(index), relevanceScore })),
          diagnostics: output.diagnostics && {
            ...output.diagnostics,
            providerMetrics: {
              ...(output.diagnostics.providerMetrics ?? {}),
              ...(workerRssBytes !== undefined ? { workerRssBytes } : {}),
            },
          },
          workerElapsedMs,
        },
      });
    } catch {
      reply({ kind: 'error', id });
    }
  });

  try {
    await model.initialize(options.modelId);
  } catch {
    if (!disposed) {
      disposed = true;
      reply({ kind: 'load_failed' });
    }
    await dispose();
    return;
  }

  if (disposed) {
    await dispose();
    return;
  }
  ready = true;
  reply({ kind: 'ready' });
}

void serve();
