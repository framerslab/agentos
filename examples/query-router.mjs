#!/usr/bin/env node
// Example: QueryRouter — one-call grounded Q&A over a markdown corpus.
//
// Point the router at your docs directory, call route(), and get back a
// fully-attributed answer (text + sources + classification metadata).
//
// This script demonstrates:
//   - Initializing a corpus from local markdown directories
//   - The three-stage pipeline (classify -> retrieve -> generate)
//   - Lifecycle hooks for observability (onClassification, onRetrieval)
//   - Inspecting the result shape: answer, classification, sources,
//     tiersUsed, fallbacksUsed
//
// Run it from a clone, after `pnpm install`:
//   OPENAI_API_KEY="sk-..." pnpm example query-router
// The script imports the package's build (../dist): `pnpm install` builds it, `pnpm example`
// builds it when it is missing, and `pnpm run build` rebuilds it after a change under src/.
// Needs: OPENAI_API_KEY, for the embeddings and the model, or the key of another provider the
// router can select for the model (ANTHROPIC_API_KEY, GEMINI_API_KEY, GROQ_API_KEY,
// TOGETHER_API_KEY, MISTRAL_API_KEY, XAI_API_KEY, OPENROUTER_API_KEY or MINIMAX_API_KEY).
// Without any of them the script stops before its first call and prints the variables to set.
//
// The router uses the first of those providers whose key is set, in that order, for
// classification and generation, and embeds with the same provider (OpenAI when it is MiniMax).
// When the embedding provider has no key or its embedding calls fail, retrieval runs on
// keywords alone.

import { QueryRouter } from '../dist/index.js';
import { requireOneOf } from './lib/provider-key.mjs';

// The provider keys QueryRouter's default configuration selects from, in its order
// (resolveDefaultProvider in src/orchestration/pipeline/query/types.ts).
requireOneOf(
  [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'GROQ_API_KEY',
    'TOGETHER_API_KEY',
    'MISTRAL_API_KEY',
    'XAI_API_KEY',
    'OPENROUTER_API_KEY',
    'MINIMAX_API_KEY',
  ],
  'a provider key for the router',
);

async function main() {
  const router = new QueryRouter({
    knowledgeCorpus: ['./docs', './packages/agentos/docs'],
    availableTools: ['web_search', 'deep_research'],
    onClassification: (result) => {
      console.log(
        `[classification] tier=${result.tier} strategy=${result.strategy} confidence=${result.confidence.toFixed(2)}`
      );
    },
    onRetrieval: (result) => {
      console.log(
        `[retrieval] chunks=${result.chunks.length} durationMs=${result.durationMs}`
      );
    },
  });

  await router.init();
  console.log('\n=== corpus stats ===\n');
  console.log(router.getCorpusStats());

  const result = await router.route(
    'How does AgentOS memory retrieval work, and when does it fall back to keyword search?'
  );

  console.log('\n=== answer ===\n');
  console.log(result.answer);

  console.log('\n=== routing metadata ===\n');
  console.log('classified tier:', result.classification.tier);
  console.log('tiers used:', result.tiersUsed);
  console.log('fallbacks used:', result.fallbacksUsed);

  console.log('\n=== sources ===\n');
  for (const source of result.sources) {
    console.log(`- ${source.heading} (${source.path})`);
  }

  await router.close();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
