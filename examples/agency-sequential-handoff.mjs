#!/usr/bin/env node
// Example: agency() with a sequential hand-off.
//
// Three agents in one agency. The orchestration strategy (sequential here)
// decides the order. The first agent receives the prompt; each later agent
// receives the original task followed by the previous agent's output. Nothing
// else is shared: agency() builds no shared memory store and runs no retrieval
// of its own, so what flows between agents is the text each one returns.
//
// What this example shows:
//   1. strategy: 'sequential' runs the roster in order; each agent's output,
//      with the original task above it, is the next agent's input
//   2. Same .generate() surface as a single agent — drop-in swap
//   3. result.agentCalls lists who ran, in what order, with what input
//   4. The companion file examples/single-agent-briefing.mjs runs a single
//      agent() on a comparable task. Diff the two files to see what the
//      hand-off adds on top of one agent.
//   5. The companion file examples/emergent-hierarchical-spawning.mjs adds
//      runtime synthesis on top: the team can mint a new specialist mid-run
//      when its static roster falls short.
//
// Run it from a clone, after `pnpm install`:
//   OPENAI_API_KEY="sk-..." pnpm example agency-sequential-handoff
// For another provider, set AGENTOS_PROVIDER (anthropic, gemini, ...) and that provider's key.
// The script imports the package's build (../dist): `pnpm install` builds it, `pnpm example`
// builds it when it is missing, and `pnpm run build` rebuilds it after a change under src/.
// Needs: OPENAI_API_KEY, or the key of the provider AGENTOS_PROVIDER names. Without it the
// script stops before its first call and prints the variable to set.

import { agency } from '../dist/index.js';
import { defaultTextModel, requireProviderKey } from './lib/provider-key.mjs';

const provider = requireProviderKey(process.env.AGENTOS_PROVIDER || 'openai');

async function main() {
  const team = agency({
    provider,
    model: defaultTextModel(provider), // the provider's default text model: gpt-6.3-astra on OpenAI
    strategy: 'sequential',
    agents: {
      researcher: {
        instructions: 'List the factual claims that matter for the comparison, one per line.',
      },
      writer: {
        instructions: "Compose a two-paragraph briefing from the researcher's notes you receive.",
      },
      reviewer: {
        instructions: 'Review the briefing you receive: flag any claim that needs a source and any sentence a reader could misread.',
      },
    },
  });

  const result = await team.generate(
    'Compare QUIC and TCP for low-latency game networking.',
  );

  console.log('\n--- final answer ---\n');
  console.log(result.text);

  console.log('\n--- agent calls (who ran, in what order, with what input) ---');
  for (const call of result.agentCalls ?? []) {
    console.log(`  ${call.agent}: ${String(call.input).slice(0, 120)}`);
  }

  if (result.usage) {
    console.log('\n--- usage ---');
    console.log(JSON.stringify(result.usage, null, 2));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
