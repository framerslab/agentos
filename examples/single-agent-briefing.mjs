#!/usr/bin/env node
// Example: agent() — one agent handles the whole task.
//
// The baseline before agency(). One agent reasons through the brief on
// its own. No team, no shared state, no inter-agent flow. Its instructions
// and model live inside this single agent(), which calls the model directly
// (agent({ runtime: 'gmi' }) would serve it with a GMI instead).
//
// What this example shows:
//   1. agent() with provider + model + instructions only
//   2. .generate(prompt) returns the final text plus token usage
//   3. The same task in the companion file
//      examples/emergent-hierarchical-spawning.mjs runs through a
//      hierarchical agency() that spawns a security auditor at runtime
//      when its static roster falls short. Diff the two files to see
//      what an agency adds on top of a single brain.
//
// Run it from a clone, after `pnpm install`:
//   OPENAI_API_KEY="sk-..." pnpm example single-agent-briefing
// For another provider, set AGENTOS_PROVIDER (anthropic, gemini, ...) and that provider's key.
// The script imports the package's build (../dist): `pnpm install` builds it, `pnpm example`
// builds it when it is missing, and `pnpm run build` rebuilds it after a change under src/.
// Needs: OPENAI_API_KEY, or the key of the provider AGENTOS_PROVIDER names. Without it the
// script stops before its first call and prints the variable to set.

import { agent } from '../dist/index.js';
import { defaultTextModel, requireProviderKey } from './lib/provider-key.mjs';

const provider = requireProviderKey(process.env.AGENTOS_PROVIDER || 'openai');

async function main() {
  const researcher = agent({
    provider,
    model: defaultTextModel(provider), // the provider's default text model: gpt-6.3-astra on OpenAI
    instructions:
      'You are a research analyst. Find authoritative sources and ' +
      'write concise prose.',
  });

  const result = await researcher.generate(
    'Write a 2-paragraph briefing on agentic-AI sandbox security risks. ' +
    'Include a security-audit perspective on node:vm vs container isolation.',
  );

  console.log('\n--- final answer ---\n');
  console.log(result.text);

  if (result.usage) {
    console.log('\n--- usage ---');
    console.log(JSON.stringify(result.usage, null, 2));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
