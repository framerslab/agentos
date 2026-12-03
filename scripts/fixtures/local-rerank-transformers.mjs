import { appendFileSync, existsSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const fixture = process.env.RERANK_LOADS;
const coldGate = `${fixture}.import`;
while (existsSync(coldGate)) await delay(10);
let holdModel = false;

export const env = { version: '3.0.0' };
export const AutoTokenizer = {
  async from_pretrained(modelId) {
    const failOnce = `${fixture}.fail-once`;
    if (modelId === 'fixture/load-fails' && existsSync(failOnce)) {
      rmSync(failOnce);
      holdModel = true;
      throw new Error('fixture tokenizer load failed');
    }
    return (_queries, { text_pair }) => text_pair;
  },
};
export const AutoModelForSequenceClassification = {
  async from_pretrained(modelId) {
    appendFileSync(fixture, JSON.stringify({ modelId, pid: process.pid }) + '\n');
    const stuckLoad = `${fixture}.load`;
    while (holdModel && existsSync(stuckLoad)) await delay(10);
    return (documents) => {
      if (documents.includes('expired')) appendFileSync(`${fixture}.expired`, 'started\n');
      if (documents.includes('slow')) {
        // An ONNX forward pass can occupy its JavaScript thread without yielding.
        const buffer = new Int32Array(new SharedArrayBuffer(4));
        const inferenceGate = `${fixture}.inference`;
        const watchdog = performance.now() + 5000;
        while (existsSync(inferenceGate) && performance.now() < watchdog) {
          Atomics.wait(buffer, 0, 0, 10);
        }
      }
      if (documents.includes('crash') && process.send) process.exit(1);
      return {
        logits: {
          dims: [documents.length, 1],
          data: documents.map((text) => (text === 'best' ? 4 : -4)),
        },
      };
    };
  },
};
