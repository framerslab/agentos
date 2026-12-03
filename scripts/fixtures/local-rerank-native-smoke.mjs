import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import * as transformers from '@huggingface/transformers';
import { LocalCrossEncoderReranker } from '@framers/agentos/cognition/rag/reranking';

const location = process.argv[2];
mkdirSync(resolve(location, 'onnx'), { recursive: true });
writeFileSync(resolve(location, 'config.json'), JSON.stringify({ model_type: 'bert' }));
writeFileSync(resolve(location, 'tokenizer_config.json'), JSON.stringify({
  tokenizer_class: 'BertTokenizer',
  unk_token: '[UNK]',
}));
writeFileSync(resolve(location, 'tokenizer.json'), JSON.stringify({
  added_tokens: [],
  normalizer: null,
  pre_tokenizer: null,
  post_processor: null,
  decoder: null,
  model: {
    type: 'WordPiece',
    unk_token: '[UNK]',
    continuing_subword_prefix: '##',
    max_input_chars_per_word: 100,
    vocab: { '[UNK]': 0 },
  },
}));
// IR 8, opset 13, one float input and output joined by an Identity node.
writeFileSync(
  resolve(location, 'onnx/model.onnx'),
  Buffer.from('CAg6PgoQCgF4EgF5IghJZGVudGl0eRIIaWRlbnRpdHlaDwoBeBIKCggIARIECgIIAWIPCgF5EgoKCAgBEgQKAggBQgIQDQ==', 'base64'),
);

transformers.env.localModelPath = dirname(location);
const config = {
  providerId: 'local',
  defaultModelId: basename(location),
  localFilesOnly: true,
  intraOpNumThreads: 1,
};
const host = new LocalCrossEncoderReranker({ ...config, providerOptions: { transformers } });
const worker = new LocalCrossEncoderReranker(config);
try {
  // First verify the fixture and keep the host's native session open as the worker starts.
  await host.initialize();
  await worker.initialize();
} finally {
  await Promise.all([worker.dispose(), host.dispose()]);
}
