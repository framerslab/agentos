import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { env } from '@huggingface/transformers';
import { LocalCrossEncoderReranker } from '@framers/agentos/cognition/rag/reranking';

const location = process.argv[2];
mkdirSync(resolve(location, 'onnx'), { recursive: true });
writeFileSync(resolve(location, 'config.json'), JSON.stringify({ model_type: 'bert' }));
writeFileSync(resolve(location, 'tokenizer_config.json'), JSON.stringify({
  tokenizer_class: 'BertTokenizer',
  unk_token: '[UNK]',
}));
writeFileSync(resolve(location, 'tokenizer.json'), JSON.stringify({
  model: { type: 'WordPiece', unk_token: '[UNK]', vocab: { '[UNK]': 0 } },
}));
// IR 8, opset 13, one float input and output joined by an Identity node.
writeFileSync(
  resolve(location, 'onnx/model.onnx'),
  Buffer.from('CAg6PgoQCgF4EgF5IghJZGVudGl0eRIIaWRlbnRpdHlaDwoBeBIKCggIARIECgIIAWIPCgF5EgoKCAgBEgQKAggBQgIQDQ==', 'base64'),
);

// The host has already loaded its native runtime through the Transformers import.
env.localModelPath = dirname(location);
const provider = new LocalCrossEncoderReranker({
  providerId: 'local',
  defaultModelId: basename(location),
  localFilesOnly: true,
  intraOpNumThreads: 1,
});
try {
  await provider.initialize();
} finally {
  await provider.dispose();
}
