import { mkdirSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { resolve } from 'node:path';
import { isMainThread, Worker, workerData } from 'node:worker_threads';

if (isMainThread) {
  const location = process.argv[2];
  const loader = process.argv[3];
  mkdirSync(resolve(location, 'onnx'), { recursive: true });
  writeFileSync(resolve(location, 'config.json'), JSON.stringify({ model_type: 'bert' }));
  // IR 8, opset 13, one float input and output joined by an Identity node.
  writeFileSync(
    resolve(location, 'onnx/model.onnx'),
    Buffer.from('CAg6PgoQCgF4EgF5IghJZGVudGl0eRIIaWRlbnRpdHlaDwoBeBIKCggIARIECgIIAWIPCgF5EgoKCAgBEgQKAggBQgIQDQ==', 'base64'),
  );
  // A host can already have loaded Transformers.js before it warms up the reranker.
  await import('@huggingface/transformers');
  const probe = new Worker(new URL(import.meta.url), { workerData: { location, loader }, execArgv: [] });
  await new Promise((done, fail) => {
    probe.once('error', fail);
    probe.once('exit', (code) => code === 0 ? done() : fail(new Error(`Native worker probe exited with code ${code}`)));
  });
} else {
  register(workerData.loader);
  // Surface the import or model error here. These inputs are entirely synthetic.
  await import('onnxruntime-node');
  const { AutoModelForSequenceClassification } = await import('@huggingface/transformers');
  const model = await AutoModelForSequenceClassification.from_pretrained(workerData.location, {
    dtype: 'fp32',
    local_files_only: true,
  });
  await model.dispose();
}
