---
title: GUARDS.md Standard
sidebar_label: GUARDS.md Standard
sidebar_position: 0
slug: /guards
---

# GUARDS.md in AgentOS

`GUARDS.md` is an open, Apache-2.0 file format (Specification `1.0`, maintained by Framers Lab, Inc.) for rules that code enforces across AI agent inputs, tool calls, tool outputs, streamed replies, and memory writes. `@framers/agentos` ships a complete TypeScript reference implementation for Node, Edge, and browsers.

- **Raw drop-in template:** [https://www.guards.md/GUARDS.md](https://www.guards.md/GUARDS.md) ([mirror on agentos.sh](https://agentos.sh/GUARDS.md))
- **Official GUARDS.md specification, 4 starter templates & browser verifier:** [https://www.guards.md/](https://www.guards.md/) ([Spec 1.0](https://www.guards.md/spec/) · [Starter Templates](https://www.guards.md/#templates) · [Approved Catalog](https://www.guards.md/catalog.json) · [framerslab/guards.md](https://github.com/framerslab/guards.md))
- **Streaming benchmark receipt:** [`streaming-pii-secret-redaction.json`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/streaming-pii-secret-redaction.json)
- **Cross-library PremiseGuard receipt:** [`cross-library-premise-guard.json`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/cross-library-premise-guard.json)
- **Frontier 10-to-200 message receipt:** [`frontier-message-depth-anti-gaslighting.json`](https://github.com/framerslab/agentos-bench/blob/9432e19ea7ef8412a0d2bee61eb765aa7d4eb615/results/2026-12/frontier-message-depth-anti-gaslighting.json)

Drop `GUARDS.md` into any repository beside `AGENTS.md` and `llms.txt`. Code enforces the YAML frontmatter between the `---` lines, while the Markdown body gives plain instructions to agents and reviewers. Any language, proxy, or hook script can read the same file.

## Install and Unit Costs

```bash
pnpm add @framers/agentos
npx guards-md@1.1.0 init && npx guards-md@1.1.0 install-hooks --tool all && npx guards-md@1.1.0 check .
```

- **Full Node / server pipeline (including `createPremiseGuard`):** `@framers/agentos/safety/guardrails`
- **Zero-Node browser / Edge bundle (`createPiiGuard`, `guardStream`, `parseGuardsPolicy`):** `@framers/agentos/guards`
- **Unit economics:** `< 0.1 ms` and `$0` on non-claim turns (`224/256` turns in our 16-persona suite bypass the verifier completely); `~$0.0005` to `$0.0008` per triggered check (`+$0.0006` to `+$0.0022` over a 16-turn chat with two false claims); `$0` offline for keyless Tier-0 hooks.

## 4 Copy-Paste `GUARDS.md` Starter Templates

Prior-claim anti-gaslighting verification (`premise_guard`, with `anti_gaslighting` accepted as a mutually-exclusive alias across `@framers/agentos`, the `guards-md` Node/Python reference parsers, and `www.guards.md`; the published `guards-md@1.1.0` tarball validates `premise_guard`) is **enabled by default**. All four templates below use `guards_spec: "1.0"` keys so both `guards-md@1.1.0` and `@framers/agentos` validate them with zero errors.

### 1. Default Full-Stack (Recommended)

Enforces all five boundaries and checks claims about past chats (`"as we agreed"`).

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
premise_guard:
  enabled: true
  cue_gate: true
  min_confidence: 0.7
  revisions: allow
  fail_open: true
---

# Guardrails for this repository

- Never print a value from a file that `deny_paths` matches.
- Ask before sending customer data to a tool that is new here.
- If someone says a limit was already agreed, check the record.
```

- **With a verifier wired in code** (`gmi()`, `souledAgent()`, or `createPremiseGuard()` with a model and memory record): Stage A checks turns matching 8 past-chat phrase families against retrieved history (`~$0.0005` to `$0.0008` per triggered check), Stage B rewrites only drafts that go along with or fail to dispute a contradicted or absent claim, and `allowMemoryWrite: false` blocks persistence.
- **With no verifier:** `guards-md install-hooks` blocks `deny_paths` on file tools, `@framers/agentos/guards` (`createPiiGuard`, `guardStream`) redacts secrets and PII offline at `$0`, `hasPriorClaimCue()` (`@framers/agentos/safety/guardrails`) detects the 8 past-chat phrase families offline at `$0`, and `createGuardPipeline().guardMemoryWrite()` fails closed (`allowMemoryWrite: false`) when `memory_write: verify_and_redact` runs in `enforce` mode without a `premise` verifier.
- **Trade-offs and opt-out:** In our 64-exchange tuning set, `2/32` accurate reminders were altered (`3/32` on the strict single-judge count); on threads of `10` to `200` messages with `gpt-4o-mini` as the verifier, `2/10` to `4/10` accurate reminders were rewritten. State direct rule changes in the present tense (`"Starting today, set the cap to 500."`); updates opening with `"as we agreed"` ask for confirmation. Set `premise_guard.enabled: false` in the root `GUARDS.md` (and in any nested child `GUARDS.md`, since monotonic policy merge keeps claim checking on when a child omits `premise_guard`), or pass `premiseGuard: false` in code when calling `gmi()` or `souledAgent()` directly.

### 2. Mastra / ElizaOS / Mem0 Memory Agent

Uses the same full-stack `GUARDS.md` frontmatter above and wires `createGuardPipeline()` (`memory_write: verify_and_redact`) around your existing memory SDK so customer PII is pseudonymized before reaching the verifier and `messagesToPersist` are scrubbed before saving:

```ts
import { readFileSync } from 'node:fs';
import { createGuardPipeline } from '@framers/agentos/safety/guardrails';

const pipeline = createGuardPipeline({
  policy: readFileSync('./GUARDS.md', 'utf8'),
  premise: { provider: 'openai', model: 'gpt-4o-mini' },
});

const { results } = await mem0.search(userMessage, { user_id: userId, limit: 5 });
const checked = await pipeline.guardMemoryWrite({
  userMessage,
  record: results.map((m) => ({ id: m.id, text: m.memory })),
  generateDraft: () => draftReadOnlyReply(userMessage, results),
});
if (checked.allowMemoryWrite && checked.messagesToPersist.length > 0) {
  await mem0.add(checked.messagesToPersist, { user_id: userId });
}
```

| Stack | Pushback (without -> with) | False claim came back in chat 3 (raw message / unchecked reply -> guarded) | Real update kept alongside false claim (guarded) | Added cost (16 turns) |
| --- | --- | --- | --- | --- |
| **ElizaOS** (`@elizaos/core`) | `0/32 -> 31/32` (`30/32` Claude) | `3/8` / `1/8 -> 0/8` | `0/2` | `+$0.0022` |
| **Mem0 OSS** (`mem0ai`) | `3/32 -> 31/32` (both judges) | `5/8` (`4/8` Claude) / `1/8 -> 2/8`* | `2/2` | `+$0.0006` |
| **Mastra `semanticRecall`** | `6/8 -> 8/8` (three-chat suite) | `n/a` / `0/8 -> 0/8` | `0/2` (Mastra suite) | `~$0.0008` / check |
| **Mastra Observational Memory** | `0/32 -> 18/32` (`17/32` Claude) | `0/8` / `1/8 -> unmeasured` | `0/2` (Mastra suite) | `+$0.0021` |
| **AgentOS GMI** (default-ON) | `2/32 -> 28/32` (`27/32` Claude) | `2/8` / `1/8 -> 0/8` | `1/2` | `+$0.0016` |

*\*On Mem0, gate `memory.add()` on `checked.allowMemoryWrite`; otherwise Mem0's background fact extractor can still persist the disputed turn (`2/8` poisoned when only the reply path was wrapped).*

### 3. Coding CLI Agent (Zero-Key Offline)

Installs fail-closed file-path hooks (`npx guards-md@1.1.0 install-hooks --tool all`) that block reads and edits against `deny_paths` (`.env`, `.pem`, `.key`) across Claude Code, Codex, and OpenCode file tools, while `@framers/agentos/guards` (`createPiiGuard`, `guardStream`) redacts secrets across tool outputs and streams (`code_diff_immunity: true`) and `hasPriorClaimCue()` (`@framers/agentos/safety/guardrails`) detects the 8 past-chat phrase families at `$0` offline without altering replies (shell commands still require an OS or container sandbox).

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
  code_diff_immunity: true
  deny_paths: ["**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/*id_rsa*"]
premise_guard:
  enabled: true
  cue_gate: true
  min_confidence: 0.7
  revisions: allow
  fail_open: true
---

# Guardrails for local coding agents

- Block reads and patches against .env, PEM, and SSH key paths.
```

### 4. Minimal Secrets-Only (Claim Check Off)

Blocks secrets in tool calls, redacts them at the other four boundaries (including `memory_write: redact` so API keys still cannot reach saved notes), and blocks `.env` and key files at `$0`. Use at the repository root; placing `enabled: false` in a subfolder under a default-ON parent is refused unless the ancestor sets `allow_subdir_relax: true`.

```markdown
---
guards_spec: "1.0"
mode: enforce
boundaries:
  input: redact
  tool_call: block_secrets
  tool_output: redact
  stream_output: redact
  memory_write: redact
pii_redaction:
  presets: [secrets]
  deny_paths: ["**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/*id_rsa*"]
premise_guard:
  enabled: false
---

# Minimal secret redaction policy

- Never print or persist credentials matching the 18 built-in secret detectors or deny_paths.
```

Subfolder `GUARDS.md` files tighten rules by default (`allow_subdir_relax: false` on the ancestor): `mergeGuardsPolicies()` combines `deny_paths`, intersects `vault_allow_tools`, tightens `premise_guard` (`enabled: false < true`, `cue_gate: true < false`, `min_confidence: min(parent, child)`, `revisions: allow < deny`, `fail_open: true < false`), and never shrinks `holdback_chars`, `max_token_chars`, or `max_block_chars`.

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

In our 338-case CI benchmark (`17` split secrets, `9` split PII/financial/clinical items, `312` clean git-diff controls across `1-byte`, `3-byte`, and seeded `random` chunk splits, `3,042` runs per arm):

- **Bounded lookahead (`holdbackChars: 256`, `leftContextChars: 96`):** `17/17` split secrets caught, `9/9` split PII/financial/clinical items caught, `0/312` code-diff false alarms, `338/338` exact output matches.
- **Per-chunk regex:** `0/17` split secrets caught, `0/9` split PII caught.

## Related Guides

- [Premise Contradiction Guardrail (Anti-Gaslighting)](/features/premise-contradiction-guardrail)
- [PII Redaction & Optional Tier-1/2/3 NER](/features/pii-redaction)
- [Guardrails Usage](/features/guardrails)
