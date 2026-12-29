// Loads the built package on plain Node, as an application does. The test suite runs the source under Vitest, which gives
// every module a `require` and finds files the npm package leaves out, so what breaks only once built shows here. Runs
// after the build (ci.yml, "The built package runs on plain Node").
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const dist = (file) => import(new URL(`../dist/${file}`, import.meta.url).href);
console.log = console.error = console.warn = () => undefined;

test('a Zod tool reaches the model with its parameters', async () => {
  const { adaptTools } = await dist('api/runtime/toolAdapter.js');
  const [tool] = adaptTools({ forecast: { parameters: z.object({ city: z.string().describe('City name') }), execute: async () => 'sunny' } });
  assert.deepEqual(tool.inputSchema, { type: 'object', properties: { city: { type: 'string', description: 'City name' } }, required: ['city'] });
});

test('provenance keys are made, sign and verify', async () => {
  const { AgentKeyManager } = await dist('safety/provenance/crypto/AgentKeyManager.js');
  const keys = await AgentKeyManager.generate('agent');
  const signature = await keys.sign('a text');
  assert.equal(await keys.verify('a text', signature), true);
  assert.equal(await keys.verify('another text', signature), false);
});

test('the mission planner and the graph expander have their prompts', async () => {
  const { MissionPlanner } = await dist('orchestration/planning/MissionPlanner.js');
  const { createMissionExpansionHandler } = await dist('orchestration/planning/MissionExpansionHandler.js');
  const asked = [];
  const llmCaller = async (system, user) => { asked.push(system + user); throw new Error('asked'); };
  await new MissionPlanner({ llmCaller, branchCount: 1 }).plan('Compare three papers', { tools: [], providers: ['openai'] }).catch(() => undefined);
  assert.match(asked.join('\n'), /Compare three papers/);
  assert.equal(typeof createMissionExpansionHandler({ llmCaller, thresholds: {} }).handle, 'function');
});

test('the multimodal indexer takes a vision pipeline and makes its memory bridge', async () => {
  const { MultimodalIndexer } = await dist('cognition/rag/multimodal/MultimodalIndexer.js');
  const { MultimodalMemoryBridge } = await dist('cognition/rag/multimodal/MultimodalMemoryBridge.js');
  const indexer = new MultimodalIndexer({ embeddingManager: {}, vectorStore: {}, visionPipeline: {} });
  assert.ok(indexer.createMemoryBridge() instanceof MultimodalMemoryBridge);
});

test('the neo4j store type is found', { timeout: 60000 }, async () => {
  const { VectorStoreManager } = await dist('cognition/rag/VectorStoreManager.js');
  const provider = { id: 'graph', type: 'neo4j', uri: 'bolt://127.0.0.1:1', username: 'u', password: 'p' };
  const failure = await new VectorStoreManager().initialize({ managerId: 'm', providers: [provider], defaultProviderId: 'graph' }, []).then(() => undefined, (error) => error);
  // No server answers there. The store was still made: a missing one names `require` or the module.
  assert.doesNotMatch(String(failure?.details?.underlyingError ?? failure), /require is not defined|Cannot find module '\.|Neo4jVectorStore/);
});

test('no source file switches off the rule against require()', () => {
  const found = spawnSync('git', ['grep', '-n', 'no-require-imports', '--', 'src'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' });
  assert.equal(found.stdout, '');
});
