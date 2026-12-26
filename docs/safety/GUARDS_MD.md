---
title: GUARDS.md Standard
sidebar_label: GUARDS.md Standard
sidebar_position: 0
slug: /guards
---

# GUARDS.md: AgentOS Guardrails Standard

**Official standard approved by AgentOS (Framers Lab, Inc.) · Specification `1.0` · Apache-2.0**

- **Raw policy specification:** [https://agentos.sh/GUARDS.md](https://agentos.sh/GUARDS.md)
- **Interactive playground & 9-stack switcher:** [https://agentos.sh/guards/](https://agentos.sh/guards/)
- **Streaming benchmark receipt:** [`streaming-pii-secret-redaction.json`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/streaming-pii-secret-redaction.json)
- **Cross-library PremiseGuard receipt:** [`cross-library-premise-guard.json`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/cross-library-premise-guard.json)

`GUARDS.md` is a single policy file you commit beside `AGENTS.md` and `llms.txt` so coding agents, MCP servers, and API routes share deterministic rules for PII redaction, credential scrubbing, and memory write verification.

## Install

```bash
pnpm add @framers/agentos
```

- **Full Node / server pipeline (including `createPremiseGuard`):** `@framers/agentos/safety/guardrails`
- **Zero-Node browser / Edge bundle (`createPiiGuard`, `guardStream`, `parseGuardsPolicy`):** `@framers/agentos/guards`

## Minimal `GUARDS.md` Policy File

```yaml
---
guards_spec: "1.0"
issuer: "Framers Lab, Inc."
standard: "AgentOS Guardrails"
license: "Apache-2.0"
mode: "enforce"
preset: "coding-agent"
allow_subdir_relax: false
boundaries:
  input: "redact"
  tool_call: "block_secrets"
  tool_output: "redact"
  stream_output: "redact"
  memory_write: "verify_and_redact"
pii_redaction:
  enabled: true
  presets: ["pii", "secrets", "financial", "clinical"]
  style: "placeholder"
  code_diff_immunity: true
  holdback_chars: 256
  max_token_chars: 2048
  max_block_chars: 4096
  vault_enabled: false
  vault_allow_tools: {}
  deny_paths: ["**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/*id_rsa*"]
premise_guard:
  enabled: true
  cue_gate: true
  min_confidence: 0.7
  revisions: "allow"
  fail_open: true
---
```

Subfolder `GUARDS.md` files tighten rules by default (`allow_subdir_relax: false`): `mergeGuardsPolicies()` combines `deny_paths`, intersects `vault_allow_tools`, and never shrinks `holdback_chars`, `max_token_chars`, or `max_block_chars`.

## Framework-Agnostic Five-Boundary Pipeline

```ts
import { readFileSync } from 'node:fs';
import { createGuardPipeline, parseGuardsPolicy } from '@framers/agentos/safety/guardrails';

const pipeline = createGuardPipeline({
  policy: parseGuardsPolicy(readFileSync('./GUARDS.md', 'utf8')),
  premise: { provider: 'openai', model: 'gpt-4o-mini' },
});

// 1. Input boundary
const safeInput = pipeline.guardInput(userPrompt);

// 2. Tool call boundary (deny_paths + secret block + explicit tool-key vault restore)
const callCheck = pipeline.guardToolCall({ toolName: 'billing.lookupCustomer', args: rawArgs });
if (callCheck.blocked) {
  throw new Error(`Blocked tool call: ${callCheck.reasonCode}`);
}

// 3. Tool output boundary (escapes forged handles + scrubs returned secrets/PII)
const safeToolOut = pipeline.guardToolOutput({ toolName: 'billing.lookupCustomer', output: rawResult });

// 4. Streaming output boundary (256-char lookahead + 96-char left context)
for await (const chunk of pipeline.guardStream(modelTokenStream)) {
  process.stdout.write(chunk);
}

// 5. Memory write boundary (scrubs secrets, pseudonymizes PII, checks prior claims)
const checked = await pipeline.guardMemoryWrite({
  userMessage,
  record: retrievedMemories,
  generateDraft: () => generateReply(safeInput.text, retrievedMemories),
});
if (checked.allowMemoryWrite) {
  await saveMemories(checked.messagesToPersist);
}
```

## Streaming Benchmark Results

In our 38-case CI benchmark (`17` split secrets, `9` split PII/financial/clinical items, `12` clean git-diff controls across `1-byte`, `3-byte`, and seeded `random` chunk splits, `570` timed runs per arm):

- **Bounded lookahead (`holdbackChars: 256`, `leftContextChars: 96`):** `17/17` split secrets caught, `9/9` split PII/financial/clinical items caught, `0/12` code-diff false alarms, `38/38` exact output matches, `p50 0.095 ms` (`0.197 ms` at 1-byte splits).
- **Per-chunk regex:** `0/17` split secrets caught, `0/9` split PII caught (`12/38` exact output matches, clean diffs only).

## Related Guides

- [Premise Contradiction Guardrail (Anti-Gaslighting)](/features/premise-contradiction-guardrail)
- [PII Redaction & Optional Tier-1/2/3 NER](/features/pii-redaction)
- [Guardrails Usage](/features/guardrails)
