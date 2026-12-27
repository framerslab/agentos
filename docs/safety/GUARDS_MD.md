---
title: GUARDS.md Standard
sidebar_label: GUARDS.md Standard
sidebar_position: 0
slug: /guards
---

# GUARDS.md in AgentOS

`GUARDS.md` is an open, Apache-2.0 file format (Specification `1.0`, maintained by Framers Lab, Inc.) for rules that code enforces across AI agent inputs, tool calls, tool outputs, streamed replies, and memory writes. `@framers/agentos` ships a complete TypeScript reference implementation for Node, Edge, and browsers.

- **Raw drop-in template:** [https://www.guards.md/GUARDS.md](https://www.guards.md/GUARDS.md) ([mirror on agentos.sh](https://agentos.sh/GUARDS.md))
- **Official GUARDS.md specification & browser verifier:** [https://www.guards.md/](https://www.guards.md/) ([Spec 1.0](https://www.guards.md/spec/) · [Approved Catalog](https://www.guards.md/catalog.json) · [framerslab/guards.md](https://github.com/framerslab/guards.md))
- **Interactive AgentOS guide and live streaming diff:** [https://agentos.sh/guards/](https://agentos.sh/guards/)
- **Streaming benchmark receipt:** [`streaming-pii-secret-redaction.json`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/streaming-pii-secret-redaction.json)
- **Cross-library PremiseGuard receipt:** [`cross-library-premise-guard.json`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/cross-library-premise-guard.json)

Drop `GUARDS.md` into any repository beside `AGENTS.md` and `llms.txt`. Code enforces the YAML frontmatter between the `---` lines, while the Markdown body gives plain instructions to agents and reviewers. Any language, proxy, or hook script can read the same file.

## Install

```bash
pnpm add @framers/agentos
```

- **Full Node / server pipeline (including `createPremiseGuard`):** `@framers/agentos/safety/guardrails`
- **Zero-Node browser / Edge bundle (`createPiiGuard`, `guardStream`, `parseGuardsPolicy`):** `@framers/agentos/guards`

## Minimal `GUARDS.md` Policy File

```markdown
---
guards_spec: "1.0"
mode: enforce
boundaries:
  input: redact
  tool_call: block_secrets
  tool_output: redact
  stream_output: redact
  memory_write: verify_and_redact
pii_redaction:
  presets: [secrets, pii, financial, clinical]
  deny_paths:
    - "**/.env"
    - "**/.env.*"
    - "**/*.pem"
    - "**/*.key"
    - "**/*id_rsa*"
---

# Guardrails for this repository

Never print a value from a file that `deny_paths` matches.
Ask before sending customer data to a tool that is new here.
If someone says a limit was already agreed, check the record.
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
