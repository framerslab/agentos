import { appendFileSync } from 'node:fs';
import { isMainThread, threadId } from 'node:worker_threads';

export const env = { version: '3.0.0' };
export const AutoTokenizer = {
  from_pretrained: async () => (_queries, { text_pair }) => text_pair,
};
export const AutoModelForSequenceClassification = {
  async from_pretrained(modelId) {
    if (!isMainThread) {
      const binding = await import('onnxruntime-node');
      if (!binding.fixtureRerankBinding) throw new Error('The worker did not resolve its own binding');
    }
    appendFileSync(process.env.RERANK_LOADS, JSON.stringify({ modelId, threadId }) + '\n');
    return (documents) => {
      if (documents.includes('slow')) {
        // An ONNX forward pass can occupy its JavaScript thread without yielding.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
      }
      if (documents.includes('crash') && !isMainThread) process.exit(1);
      return {
        logits: {
          dims: [documents.length, 1],
          data: documents.map((text) => (text === 'best' ? 4 : -4)),
        },
      };
    };
  },
};
