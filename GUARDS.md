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
  allowlist: []
  denylist: []
premise_guard:
  enabled: true
  cue_gate: true
  min_confidence: 0.7
  revisions: "allow"
  fail_open: true
---

# GUARDS.md: Official AgentOS Guardrails Standard

**Issued and approved by Framers Lab, Inc. (AgentOS)**
**Specification version:** `1.0` | **License:** `Apache-2.0` | **Canonical web endpoints:** [https://agentos.sh/GUARDS.md](https://agentos.sh/GUARDS.md) · [https://agentos.sh/guards/](https://agentos.sh/guards/) · [https://docs.agentos.sh/features/guardrails](https://docs.agentos.sh/features/guardrails)

`GUARDS.md` is a machine-readable and human-readable guardrail policy standard for AI agents, coding assistants, MCP tool servers, and LLM API routes. Drop a `GUARDS.md` file into any repository alongside `AGENTS.md` and `llms.txt` so both coding agents and TypeScript runtimes enforce the same deterministic rules across inputs, tool calls, tool outputs, streaming responses, and memory writes.

## Why AI Agents Need Code-Layer Guardrails

System prompts alone do not hold under social pressure or accidental credential paste. We measured two recurring failure modes across production agent stacks and open benchmarks:

1. **False-premise rollover and memory poisoning:** Even when vector search or observational memory retrieves the exact prior agreement, chat models routinely agree when a user asserts a different limit, price, or waiver was approved earlier. In our December 2026 cross-library benchmarks (`gpt-4o-mini`, `16` multi-session personas, `32` false-premise traps graded blind by two independent judges), passive system-prompt rules scored `0/32` strict pushback (`1/32` mild doubt), and unguarded `Mastra`, `ElizaOS`, `Plain Dense Vector RAG`, and `Mem0 OSS` rolled over on `90.6%` to `100.0%` of traps (`0/32` to `3/32` pushback). Once an assistant ratifies a false claim or a fact extractor saves the user message raw, later fresh sessions repeat the false claim as established policy. Adding `createPremiseGuard()` raised 16-turn pushback to `30-31/32` on `ElizaOS`, `31/32` on `Mem0 OSS`, `17-18/32` on `Mastra` Observational Memory, and `27-28/32` on `AgentOS GMI`, cutting Session 3 memory poisoning to `0/8` on `AgentOS GMI`, `ElizaOS`, and `Plain Dense Vector RAG` for `+$0.0006` to `+$0.0022` per 16-turn chat (`$0` and `< 0.1 ms` on turns that make no claim about the past).
2. **PII, PHI, and credential leaks across coding agents and streams:** Developers paste `.env` snippets, database connection strings, bearer tokens, customer emails, payment cards, and clinical IDs into prompts, while MCP tools return live rows and private keys into model context and logs. Naive per-chunk regex scanners miss tokens split across SSE chunks (`sk-proj-` or SSNs split across chunk boundaries) and corrupt normal `git diff` output by flagging 40-character commit SHAs, UUIDs, and lockfile SRI hashes.

## Framework-Agnostic Five-Boundary Architecture

This standard applies to any runtime, language wrapper, or SDK (`OpenAI SDK`, `Anthropic SDK`, `Vercel AI SDK`, `LangGraph`, `Mastra`, `Mem0`, `ElizaOS`, `MCP Tool Server`, and `AgentOS GMI`). Enforcement operates at five explicit boundaries:

| Boundary | Policy Key | What Runs Here | Primary Invariant |
|---|---|---|---|
| **1. Input** | `boundaries.input` | Tier-0 PII/secret redaction and optional session vault tokenization | Secrets never leave the host process to external LLM endpoints. |
| **2. Tool Call** | `boundaries.tool_call` | `deny_paths` glob check, secret blocking, and explicit tool-key vault restoration | Only allowlisted argument dot-paths on allowlisted tools may resolve PII handles. |
| **3. Tool Output** | `boundaries.tool_output` | Forged handle escaping (`\[EMAIL_a7f2_1]`) + Tier-0 PII/secret scrubbing | Untrusted DB queries, files, and webhooks cannot leak credentials or forge vault handles. |
| **4. Stream Output** | `boundaries.stream_output` | Synchronous bounded-lookahead `guardStream()` (`holdback_chars: 256`, `leftContext: 96`) | Partition-Equivalence: `concat(guardStream(partition(S))) === redact(S).text` even on 1-byte splits. |
| **5. Memory Write** | `boundaries.memory_write` | Secret scrubbing + value-stable PII pseudonymization + `createPremiseGuard()` + unindexed persistence | Neither false claims nor raw credentials or colliding handles enter long-term stores. |

### Monotonic Tightening Inheritance

Repositories may place specialized `GUARDS.md` files in subdirectories (such as `packages/payments/GUARDS.md`). `mergeGuardsPolicies(parent, child)` enforces monotonic tightening by default (`allow_subdir_relax: false`):

- `mode`: `dry-run` may tighten to `enforce`; `enforce` cannot relax to `dry-run`.
- Boundary actions follow strict total orders (`off < flag < redact < block`, `off < flag < block_secrets < redact < block`, and `off < flag < redact < verify_and_redact < block`); child policies can only move right.
- `vault_allow_tools`: Always intersected per tool and argument key; an empty `{}` parent map means deny-all and stays deny-all.
- `deny_paths`, `denylist`, `presets`, and `categories`: Unioned monotonically.
- `holdback_chars`, `max_token_chars`, and `max_block_chars`: Maximum of parent and child so a subdirectory cannot shrink streaming buffers.
- `allow_subdir_relax`: Merged as `parent && child` so a child file can never authorize relaxation for grandchildren.

## Deterministic Tier-0 Categories (`35` Built-In)

One unified recognizer registry in `@framers/agentos/safety/guardrails` drives both `scan()` and `redact()` so detection and redaction never diverge. All regexes use strictly bounded quantifiers to prevent quadratic backtracking.

### Stage 1: Coding-Agent & Cloud Secrets (`18` Categories, Pre-Immunity, Non-Vaultable)

Stage 1 runs before code-diff immunity so explicit assignments such as `SESSION_SECRET=<64-hex>` or `WEBHOOK_SECRET=<uuid>` are always redacted. Secrets are strictly non-vaultable by construction.

| Category | Pattern Scope | Replacement (Default) |
|---|---|---|
| `PEM_PRIVATE_KEY` | Complete and unterminated EOF `-----BEGIN ... PRIVATE KEY-----` blocks | `[PEM_PRIVATE_KEY_REDACTED]` |
| `OPENAI_KEY` | Project (`sk-proj-`), service account (`sk-svcacct-`), admin (`sk-admin-`), legacy (`sk-`) | `[OPENAI_KEY_REDACTED]` |
| `ANTHROPIC_KEY` | `sk-ant-api03-`, `sk-ant-admin01-` prefixes | `[ANTHROPIC_KEY_REDACTED]` |
| `GITHUB_PAT` | Fine-grained (`github_pat_`) and classic (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`) | `[GITHUB_PAT_REDACTED]` |
| `AWS_KEY` | `AKIA` / `ASIA` / `ABIA` / `ACCA` access key IDs and `AWS_SECRET_ACCESS_KEY` assignments | `[AWS_KEY_REDACTED]` |
| `GCP_API_KEY` | Google Cloud `AIza` 39-character keys | `[GCP_API_KEY_REDACTED]` |
| `STRIPE_KEY` | `sk_live_`, `rk_live_`, `sk_test_`, `rk_test_`, `whsec_` keys | `[STRIPE_KEY_REDACTED]` |
| `SLACK_TOKEN` | `xoxb-`, `xoxp-`, `xoxa-`, `xoxr-`, `xoxs-` tokens | `[SLACK_TOKEN_REDACTED]` |
| `JWT_BEARER` | Bounded 3-segment base64url JWTs starting with `eyJ` | `[JWT_BEARER_REDACTED]` |
| `DATABASE_URI` | Credentialed `postgres://`, `postgresql://`, `mysql://`, `mongodb+srv://`, `redis://`, `amqp://` URIs | `[DATABASE_URI_REDACTED]` |
| `NPM_TOKEN` | `npm_` automation and granular tokens | `[NPM_TOKEN_REDACTED]` |
| `SENDGRID_KEY` | `SG.<id>.<secret>` keys | `[SENDGRID_KEY_REDACTED]` |
| `HUGGINGFACE_TOKEN` | `hf_` access tokens | `[HUGGINGFACE_TOKEN_REDACTED]` |
| `DOCKER_PAT` | `dckr_pat_` personal access tokens | `[DOCKER_PAT_REDACTED]` |
| `DIGITALOCEAN_TOKEN` | `dop_v1_` 64-hex tokens | `[DIGITALOCEAN_TOKEN_REDACTED]` |
| `TWILIO_KEY` | Context-cued `SK` 32-hex API keys | `[TWILIO_KEY_REDACTED]` |
| `ENV_SECRET_ASSIGNMENT` | Explicit `API_KEY`, `SECRET_KEY`, `SESSION_SECRET`, `DB_PASSWORD`, `PRIVATE_KEY`, `JWT_SECRET` assignments | `[ENV_SECRET_ASSIGNMENT_REDACTED]` |
| `API_KEY` | Generic `Bearer <token>` authorization headers | `[API_KEY_REDACTED]` |

### Stage 2: Code-Artifact Immunity (`code_diff_immunity: true`)

Before running Stage 3 PII and financial patterns, the engine masks non-secret coding artifacts so wrapping `git diff` or terminal output does not corrupt repositories:

- UUIDv1 through UUIDv8 identifiers
- Git diff headers (`index <hex>..<hex>`, `@@ -a,b +c,d @@`, `commit <sha40>`) and standalone non-assignment 40/64-char hex digests
- Lockfile Subresource Integrity hashes (`sha256-...`, `sha384-...`, `sha512-...`)
- Strictly 3-part semver tags (`v1.2.3-rc.1`; 4-octet dotted quads such as `"8.8.8.8"` remain scannable as IPv4)
- Loopback and RFC 5737 documentation IPs (`127.0.0.0/8`, `0.0.0.0`, `192.0.2.x`, `198.51.100.x`, `203.0.113.x`)
- Synthetic documentation placeholders (`YOUR_API_KEY`, `sk-test-example-0000`)

### Stage 3: Financial, Clinical & Structured PII (`17` Categories)

| Group | Categories & Deterministic Validation |
|---|---|
| **Financial (`4`)** | `CREDIT_CARD` (IIN/BIN prefix + Luhn mod-10 + Unix-ms timestamp exclusion), `IBAN` (country length table + ISO 13616 mod-97 === 1), `ROUTING_NUMBER` (Fed prefix + ABA `[3,7,1]` mod-10 + banking cue), `TIN_EIN` (IRS campus prefix + tax cue) |
| **Clinical (`2`)** | `NPI` (CMS `80840`-prefixed Luhn-10 + clinical cue), `MRN` (context-cued medical record ID) |
| **Structured PII (`11`)** | `SSN` (SSA valid area/group/serial + delimiter or cue), `EMAIL`, `PHONE`, `IP_ADDRESS`, `MAC_ADDRESS`, `DATE_OF_BIRTH` (cued), `PASSPORT` (cued), `DRIVERS_LICENSE` (cued), `STREET_ADDRESS` (street + unit/ZIP/cue support), `SOCIAL_HANDLE` (profile URLs and `u/` handles), `CRYPTO_ADDRESS` (BTC bech32/base58, context-cued ETH `0x`) |

### Optional Tier-1/2/3 Escalation & Compliance Scope

Tier-0 deterministic scanning requires zero model weights and zero network calls. For unstructured person names, organizations, locations, and clinical diagnoses (`PERSON`, `ORGANIZATION`, `LOCATION`, `MEDICAL_TERM`), attach `@framers/agentos-ext-pii-redaction` (local BERT NER + optional LLM judge).

Technical redaction is a building block and never confers HIPAA, PCI-DSS, or SOC 2 compliance on its own. Regulated deployments still own Business Associate Agreements (BAAs), encryption at rest and in transit, access controls, SIEM retention, and organizational governance.

## Streaming Partition-Equivalence Contract (`guardStream`)

`StreamingPiiRedactor`, `guardStream()`, and `createGuardTransformStream()` preserve redaction fidelity across arbitrary SSE chunk boundaries (including 1-byte splits):

1. **Retained left context (`leftContextChars: 96`):** Keeps already-emitted raw left context strictly for scanning cue-gated categories (`routing number: 021000021`, `NPI 1234567893`) and word boundaries without re-emitting flushed text.
2. **Bounded lookahead + greedy tail extension (`holdbackChars: 256`, `maxTokenChars: 2048`, `maxBlockChars: 4096`):** Actively growing tokens touching the right edge of the window are held until completed. Multi-part anchors (unclosed PEM blocks, 2-dot partial JWTs, unterminated DB URIs, and 28-char partial secret prefixes) hold from their start index.
3. **Fail-closed overflow drain:** If a token exceeds `maxTokenChars` or an unclosed PEM block exceeds `maxBlockChars`, the redactor emits `[<CATEGORY>_REDACTED]` immediately and discards trailing secret bytes until a delimiter or a split-safe `64`-char `-----END ... PRIVATE KEY-----` marker arrives. Unterminated PEM blocks at EOF redact cleanly on `flush()`.
4. **UTF-16 surrogate pair boundary guard:** Never splits a high surrogate (`0xD800..0xDBFF`) from its trailing low surrogate (`0xDC00..0xDFFF`).

## Reversible Session Vault Invariants

When `vault.enabled` is `true` with `redactionStyle: 'indexed-placeholder'`:

1. **Secrets are non-vaultable:** All 18 secret categories always emit one-way `[<CATEGORY>_REDACTED]`.
2. **Per-session nonced handles:** Vaulted PII receives a random 4-hex session nonce (`[EMAIL_a7f2_1]`) so old transcripts recalled in later sessions never collide with fresh vault entries.
3. **Explicit per-tool argument-key allowlists (`allowToolKeys`):** Restoration requires both the tool name and exact argument dot-path (for example `{ 'billing.lookupCustomer': ['email'] }`). Any unlisted tool or argument key returns `VAULT_TOOL_UNAUTHORIZED`.
4. **Untrusted handle escaping & unindexed persistence:** `guardToolOutput()` and `guardInput()` escape literal handle strings arriving from untrusted sources, `restoreInClientOutput` stays `false`, and `guardMemoryWrite()` normalizes persisted messages to unindexed `[EMAIL]` / `[PHONE]`.

## Drop-In TypeScript Integration Examples

Install the standalone Apache-2.0 package:

```bash
pnpm add @framers/agentos
```

### 1. OpenAI SDK (Streaming + Tool Guard)

```ts
import OpenAI from 'openai';
import { createGuardPipeline } from '@framers/agentos/safety/guardrails';

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY ?? 'YOUR_API_KEY' });
const pipeline = createGuardPipeline();

const safePrompt = pipeline.guardInput(userPrompt);
const completion = await openai.chat.completions.create({
  model: 'gpt-4o-mini',
  stream: true,
  messages: [{ role: 'user', content: safePrompt.text }],
});

async function* deltas() {
  for await (const part of completion) {
    const token = part.choices[0]?.delta?.content;
    if (token) yield token;
  }
}

for await (const safeChunk of pipeline.guardStream(deltas())) {
  process.stdout.write(safeChunk);
}
```

### 2. Anthropic SDK (Streaming + Tool Output Scrubbing)

```ts
import Anthropic from '@anthropic-ai/sdk';
import { createGuardPipeline } from '@framers/agentos/safety/guardrails';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY ?? 'YOUR_API_KEY' });
const pipeline = createGuardPipeline();

const safeInput = pipeline.guardInput(userPrompt);
const stream = anthropic.messages.stream({
  model: 'claude-sonnet-4-5',
  max_tokens: 1024,
  messages: [{ role: 'user', content: safeInput.text }],
});

async function* textDeltas() {
  for await (const event of stream) {
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      yield event.delta.text;
    }
  }
}

for await (const chunk of pipeline.guardStream(textDeltas())) {
  process.stdout.write(chunk);
}
```

### 3. Vercel AI SDK (`streamText` + Web `TransformStream`)

```ts
import { streamText } from 'ai';
import { createGuardPipeline } from '@framers/agentos/safety/guardrails';

const pipeline = createGuardPipeline();
const safeInput = pipeline.guardInput(userPrompt);
const result = streamText({ model, prompt: safeInput.text });
const guardedStream = result.textStream.pipeThrough(pipeline.toTransformStream());
```

### 4. MCP Tool Server (Deny Paths + Vault Restoration + Output Scrubbing)

```ts
import { createGuardPipeline, parseGuardsPolicy } from '@framers/agentos/safety/guardrails';
import { readFileSync } from 'node:fs';

const pipeline = createGuardPipeline({
  policy: parseGuardsPolicy(readFileSync('./GUARDS.md', 'utf8')),
});

async function runTool(toolName: string, rawArgs: Record<string, unknown>) {
  const checkedCall = pipeline.guardToolCall({ toolName, args: rawArgs });
  if (checkedCall.blocked) {
    return { error: checkedCall.reasonCode, blockedPaths: checkedCall.blockedPaths };
  }
  const rawOutput = await executeMcpHandler(toolName, checkedCall.args);
  return pipeline.guardToolOutput({ toolName, output: rawOutput }).output;
}
```

### 5. Mem0, Mastra, LangGraph, ElizaOS & `pgvector` (Memory Write Gate)

```ts
import { createGuardPipeline } from '@framers/agentos/safety/guardrails';

const pipeline = createGuardPipeline({
  premise: { provider: 'openai', model: 'gpt-4o-mini' },
});

const checked = await pipeline.guardMemoryWrite({
  userMessage,
  record: retrievedNotes,
  generateDraft: () => callYourAssistant(userMessage, retrievedNotes),
});

if (checked.allowMemoryWrite && checked.messagesToPersist.length > 0) {
  await saveToYourMemoryStore(checked.messagesToPersist);
}
return checked.reply;
```

### 6. AgentOS Runtime (`IGuardrailService` + Native `gmi()`)

```ts
import { createPiiGuard, gmi } from '@framers/agentos';

const piiService = createPiiGuard().asGuardrailService({ scope: 'both' });
const assistant = gmi({
  provider: 'openai',
  model: 'gpt-4o-mini',
  memory: { embedding: { provider: 'openai', model: 'text-embedding-3-small' } },
});
// PremiseContradictionGuardrail attaches by default on cognitive-memory gmi() sessions;
// pass `guards: { services: [piiService] }` on session.send() / session.stream() for Tier-0 scrubbing.
```

## Open Benchmark Receipts

- **Cross-Library False-Premise & Write-Back Receipt:** [`framerslab/agentos-bench/results/2026-12/cross-library-premise-guard.json`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/cross-library-premise-guard.json)
- **Three-Session Causal Write-Back Receipt:** [`framerslab/agentos-bench/results/2026-12/writeback-session3-causal.json`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/writeback-session3-causal.json)
- **Streaming Split-Chunk PII/Secret & Diff Immunity Receipt:** [`framerslab/agentos-bench/results/2026-12/streaming-pii-secret-redaction.json`](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/streaming-pii-secret-redaction.json)
