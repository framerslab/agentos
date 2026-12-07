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
    const encode = (query, { text_pair }) =>
      new Array(3 + query.split(/\s+/).length + text_pair.split(/\s+/).length).fill(1);
    const tokenize = (queries, { text_pair, max_length, return_tensor }) => {
      const inputIds = text_pair.map((text, index) => encode(queries[index], { text_pair: text }).slice(0, max_length));
      if (return_tensor === false) return { input_ids: inputIds };
      if (modelId === 'fixture/length-aware' || modelId === 'fixture/recall-options') {
        const width = Math.max(...inputIds.map((ids) => ids.length));
        const suffix = modelId === 'fixture/recall-options' ? 'options-shapes' : 'shapes';
        appendFileSync(`${fixture}.${suffix}`, JSON.stringify({ rows: text_pair.length, width }) + '\n');
      }
      return text_pair;
    };
    tokenize.encode = encode;
    return tokenize;
  },
};
export const AutoModelForSequenceClassification = {
  async from_pretrained(modelId, options) {
    if (modelId === 'fixture/replacement-refused') throw new Error('fixture host replacement failed');
    if (modelId === 'fixture/blocked-host-load') {
      while (existsSync(`${fixture}.host-load`)) await delay(10);
    }
    if (modelId === 'fixture/custom-cache') {
      const cached = env.useCustomCache && await env.customCache?.match(modelId);
      if (!cached || env.allowRemoteModels !== false) throw new Error('fixture model requires the offline custom cache');
    }
    const { model_file_name: modelFileName, dtype, session_options: sessionOptions } = options;
    appendFileSync(fixture, JSON.stringify({ modelId, pid: process.pid, modelFileName, dtype, sessionOptions }) + '\n');
    const stuckLoad = `${fixture}.load`;
    while (holdModel && existsSync(stuckLoad)) await delay(10);
    return async (documents) => {
      if (documents.includes('expired')) appendFileSync(`${fixture}.expired`, 'started\n');
      if (documents.includes('hold-host')) {
        while (existsSync(`${fixture}.host-inference`)) await delay(10);
      }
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
