#!/usr/bin/env node
// Example: agency().stream() raw live output vs finalized approved output
//
// Run it from a clone, after `pnpm install`:
//   OPENAI_API_KEY="sk-..." pnpm example agency-streaming
// For another provider, set AGENTOS_PROVIDER (anthropic, gemini, ...) and that provider's key.
// The script imports the package's build (../dist): `pnpm install` builds it, `pnpm example`
// builds it when it is missing, and `pnpm run build` rebuilds it after a change under src/.
// Needs: OPENAI_API_KEY, or the key of the provider AGENTOS_PROVIDER names. Without it the
// script stops before its first call and prints the variable to set.

import { agency } from '../dist/index.js';
import { requireProviderKey } from './lib/provider-key.mjs';

const provider = requireProviderKey(process.env.AGENTOS_PROVIDER || 'openai');

async function main() {
  const team = agency({
    provider,
    strategy: 'sequential',
    agents: {
      researcher: {
        instructions:
          'You are a careful researcher. Gather the most important facts and risks.',
      },
      writer: {
        instructions:
          'You are a concise writer. Turn the research into four crisp bullet points.',
      },
    },
    hitl: {
      approvals: { beforeReturn: true },
      handler: async () => ({
        approved: true,
        modifications: {
          output:
            'Approved for delivery:\n' +
            '- Rollout risk 1\n' +
            '- Rollout risk 2\n' +
            '- Rollout risk 3\n' +
            '- Rollout risk 4',
        },
      }),
    },
  });

  const stream = team.stream('Summarize the main HTTP/3 rollout risks.');

  console.log('=== raw textStream ===\n');
  for await (const chunk of stream.textStream) {
    process.stdout.write(chunk);
  }
  process.stdout.write('\n');

  console.log('\n=== fullStream final-output ===\n');
  for await (const event of stream.fullStream) {
    if (event.type === 'final-output') {
      console.log(event.text);
      console.log(`agentCalls=${event.agentCalls.length}`);
    }
  }

  console.log('\n=== finalTextStream ===\n');
  for await (const approved of stream.finalTextStream) {
    console.log(approved);
  }

  console.log('\n=== finalized scalars ===\n');
  console.log(await stream.text);
  console.log(await stream.usage);

  await team.close();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
