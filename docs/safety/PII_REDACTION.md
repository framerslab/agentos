---
title: PII Redaction (and PHI scrubbing)
description: Four-tier PII detection and redaction guardrail for AgentOS — regex, NER, optional LLM judge, and redaction engine — covering 18 entity types by default, including SSN, payment information, dates of birth, names, locations, and clinical terminology, and two contact types, street addresses and social handles, when named. Designed to slot into HIPAA-PHI scrubbing pipelines without claiming HIPAA compliance itself.
keywords:
  - pii redaction
  - phi scrubbing
  - hipaa
  - medical pii
  - agent guardrail
  - regex ner llm judge
  - data redaction
  - entity recognition
  - protected health information
  - clinical terminology
  - allowlist denylist
  - audit logger
  - streaming redaction
  - placeholder mask hash
---

# PII Redaction (and PHI scrubbing)

> **Zero-dependency standalone Tier-0 PII, PHI, and coding-agent secret redaction:** For framework-agnostic sub-millisecond deterministic redaction (`35` built-in categories, coding-diff false-positive immunity, bounded-lookahead `guardStream()` across arbitrary SSE splits, and scoped reversible tool vaults) with zero NER weights, import `createPiiGuard()`, `redactPii()`, `guardStream()`, and `createGuardPipeline()` directly from `@framers/agentos/safety/guardrails`. See [https://www.guards.md/](https://www.guards.md/), [`GUARDS.md`](../../GUARDS.md), and [https://agentos.sh/guards/](https://agentos.sh/guards/).

`@framers/agentos-ext-pii-redaction` is the optional extension pack that adds local BERT NER and an optional LLM-judge tier (`PERSON`, `ORGANIZATION`, `LOCATION`, `MEDICAL_TERM`) on top of regex scanning so NER weights never enter the dependency graph for agents that do not need them.

The package covers 18 entity categories including `SSN`, `CREDIT_CARD`, `EMAIL`, `PHONE`, `IBAN`, `PASSPORT`, `DRIVERS_LICENSE`, `GOV_ID`, `DATE_OF_BIRTH`, `API_KEY`, `AWS_KEY`, `CRYPTO_ADDRESS`, `PERSON`, `ORGANIZATION`, `LOCATION`, `MEDICAL_TERM`, and a catch-all `UNKNOWN_PII` bucket for spans the LLM judge or a custom denylist flag without a more specific label. Two more types, `STREET_ADDRESS` and `SOCIAL_HANDLE`, are detected only when `entityTypes` names them; `CONTACT_PII_ENTITY_TYPES` holds both.

Every class, entity type, redaction style, and config field below corresponds to a surface in the package's `src/` directory (published as `@framers/agentos-ext-pii-redaction`). It also covers, with deliberate care, what this guardrail does and does not contribute to a HIPAA-compliant healthcare deployment.

## What it actually is

A four-tier detection pipeline, plus an optional fifth LLM-judge tier, feeding into a single redaction engine that applies one of four masking strategies per matched span:

| Tier | What it does | Cost |
|---|---|---|
| **Tier 0 — Regex recognizer** | 500+ curated patterns for structured PII: phone numbers, emails, SSNs, payment cards (Luhn-validated), IBAN, passport numbers, US state driver's licenses, API tokens, AWS keys, crypto wallet addresses, IP addresses, and date-of-birth heuristics. | Deterministic, no LLM, no model load. |
| **Tier 1a — NLP prefilter** | `compromise.js`-based lightweight NLP that flags candidate spans for the heavier model. Catches obvious person names and locations without instantiating the NER model. | ~5-10ms per chunk on a laptop. |
| **Tier 1b — NER model recognizer** | BERT-based local model for `PERSON`, `ORGANIZATION`, `LOCATION`, `MEDICAL_TERM`. Loaded lazily on first scan; subsequent scans share the same instance via the SharedServiceRegistry. | First load: ~110MB and ~1-2s startup. Inference: ~30-80ms per chunk. |
| **Tier 2 — Entity merger** | Deduplicates overlapping spans across recognizers, resolves conflicts by confidence score, returns a non-overlapping sorted entity list. | In-process, microsecond-scale. |
| **Tier 3 — LLM judge (optional)** | A second LLM call (typically `gpt-6-luna` or `claude-haiku`) that re-examines candidate spans flagged by earlier tiers and catches context-dependent PII — like a name embedded in a free-form complaint that NER missed, or a medical condition referenced by colloquial phrasing. Disabled by default. | One small LLM call per chunk when enabled. Cached via LRU (default 256 entries). |
| **Redaction engine** | Applies one of four masking strategies to the final entity list and returns the redacted text. | In-process, microsecond-scale. |

In redaction mode (the default) the guardrail registers with `config.canSanitize = true`, so it runs in Phase 1 of the two-phase guardrail dispatcher: sanitize results chain sequentially through the other Phase 1 sanitizers, then the redacted text feeds the Phase 2 classifiers in parallel. `config.evaluateStreamingChunks` is `false` unless the pack options set it.

## The shortest useful example

```typescript
import { AgentOS } from '@framers/agentos';
import { createPiiRedactionGuardrail } from '@framers/agentos-ext-pii-redaction';

const agentos = await AgentOS.create({
  extensionManifest: {
    packs: [
      {
        identifier: 'pii-redaction',
        required: true,
        factory: () =>
          createPiiRedactionGuardrail({
            entityTypes: ['EMAIL', 'PHONE', 'SSN', 'CREDIT_CARD', 'PERSON', 'MEDICAL_TERM'],
            redactionStyle: 'placeholder',
            enableNerModel: true,
            guardrailScope: 'both',
            confidenceThreshold: 0.6,
          }),
      },
    ],
  },
});
```

With `required: true`, `AgentOS.create()` rejects if the redaction pack cannot load, so the runtime never starts without it.

Three things are happening on every turn:

1. **Inbound user messages and outbound assistant messages are both scanned** (`guardrailScope: 'both'`).
2. **Regex runs first**, then the NER model, then the entity merger collapses overlaps.
3. **Detected spans are replaced** with `[EMAIL]`, `[SSN]`, `[MEDICAL_TERM]`, etc., before the redacted text reaches the LLM, storage, or any tool.

The model is on unless `enableNerModel` is `false`. Its file loads on the first scan in which the NLP prefilter proposes a name, an organization or a place, so a pack whose `entityTypes` holds only `EMAIL` and `CREDIT_CARD` never pays the 110MB cost.

## The eighteen entity types

Defined in the package's `src/types.ts`:

| Entity | Tier that detects it | Notes |
|---|---|---|
| `SSN` | Regex | US Social Security Numbers, NNN-NN-NNNN. Excludes known invalid prefixes (000, 666, 9xx). |
| `CREDIT_CARD` | Regex | 13-19 digits, Luhn-validated to suppress false positives like phone numbers. |
| `EMAIL` | Regex | RFC 5321 addresses. |
| `PHONE` | Regex | E.164 plus common local formats. |
| `IP_ADDRESS` | Regex | IPv4 and IPv6. |
| `IBAN` | Regex | ISO 13616 international bank accounts. |
| `PASSPORT` | Regex | Multi-country passport patterns. |
| `DRIVERS_LICENSE` | Regex | US state patterns and common international formats. |
| `GOV_ID` | Regex | Generic government IDs not covered above. |
| `DATE_OF_BIRTH` | Regex + NLP prefilter | Detected only when contextual signals confirm a birthday (e.g. "DOB:", "born on", parent of "year old"). |
| `API_KEY` | Regex | Bearer tokens, `sk-…`, `gh…`, etc. |
| `AWS_KEY` | Regex | `AKIA…` access key IDs and secret access keys. |
| `CRYPTO_ADDRESS` | Regex | Bitcoin, Ethereum, and major altcoin wallet patterns. |
| `PERSON` | NER model | Personal names. |
| `ORGANIZATION` | NER model | Company, agency, or institution names. |
| `LOCATION` | NER model | Cities, countries, addresses. |
| `MEDICAL_TERM` | NER model + LLM judge | Clinical terminology, diagnoses, medications, health conditions. |
| `UNKNOWN_PII` | LLM judge / denylist | Catch-all for spans flagged by the judge or by a custom denylist rule that does not map to a more specific type. |

Narrow the `entityTypes` array in the pack options to skip irrelevant patterns. Performance improves measurably when you do — the regex engine compiles only the patterns for selected types.

### Two contact types, when named

`STREET_ADDRESS` and `SOCIAL_HANDLE` are off unless `entityTypes` names them. Neither is in `ALL_PII_ENTITY_TYPES`, which keeps its 18 types and stays the default of `entityTypes`, so a host that names no types gets the 18 as before and reports neither. `CONTACT_PII_ENTITY_TYPES` lists both:

```typescript
import {
  CONTACT_PII_ENTITY_TYPES,
  REGEX_TIER_TYPES,
  createPiiRedactionGuardrail,
} from '@framers/agentos-ext-pii-redaction';

createPiiRedactionGuardrail({
  entityTypes: [...REGEX_TIER_TYPES, ...CONTACT_PII_ENTITY_TYPES],
});
// "I live at 42 Maple Street, Apt 3. Add me on insta: sunny.side"
// becomes "I live at [STREET_ADDRESS]. Add me on insta: [SOCIAL_HANDLE]"
```

Both are found in the regex tier by the pack's contact recognizer (`ContactRecognizer`), with pattern code of its own: no model, no network call and no optional library. The regex library's own address and handle patterns are not used for them.

| Type | What it finds | Score |
|---|---|---|
| `STREET_ADDRESS` | A house number, one to four name words and a street word, with at least one support | 0.9 |
| | A post-office box: `P.O. Box 123`, `PO Box 123`, `Post Office Box 123` | 0.9 |
| | The same street shape with no support | 0.45 |
| `SOCIAL_HANDLE` | A link to a profile or an invite | 0.95 |
| | A service word and a name | 0.9 |
| | A bare `@name` with no service word | 0.4 |

**Street addresses.** The formats covered are English-language addresses of the United States, the United Kingdom, Canada and Australia. Addresses in other languages and in other countries' formats are not detected. The house number is one to six digits with an optional letter or second number (`221B`, `12-14`, `4/12`). Support is any of these:

- a unit (`apt`, `apartment`, `unit`, `suite`, `ste`, `flat` or `#` with its number), after the street or before the house number;
- a postal code within 60 characters after the street: a US ZIP after a state, an Australian postcode after a state or territory, a Canadian postal code, or a UK postcode;
- a city and a region after a comma or on the next line (a US state, a Canadian province or territory, an Australian state or territory, or a UK nation, by name or by code; another region such as a UK county when the city and the region each follow a comma and each is capitalized);
- an address cue in the 40 characters before it, such as "live at", "address", "located at" or "send it to".

The entity covers the unit, the city, the region and the postal code found with the street; the cue stays in the text.

**Social handles.** A link to a profile or an invite on Instagram, Telegram, Discord, X or Twitter, TikTok, Snapchat, WhatsApp (`wa.me`) or Reddit scores 0.95; a link to one of a service's own pages (`instagram.com/p/...`, `x.com/home`, `reddit.com/r/...`) names no account and is not one. A name next to a service word (instagram, insta, ig, snapchat, snap, discord, telegram, tg, kik, twitter, tiktok or reddit, as in "insta: name" or "add me on snap name") scores 0.9, and Reddit's `u/name` counts with no service word. A bare `@name` scores 0.4. The entity is the name alone, so a string in `allowlist`, such as a room's own account name, matches it.

**The threshold.** Entities under `confidenceThreshold` (0.5 unless set) are dropped. Without `llmJudge`, a bare `@name` (0.4) and an address shape with no support (0.45) are reported only to a host that lowers the threshold. What raises a handle above it is a service word beside the name (0.9) or a link to the profile (0.95); what raises an address is a support (0.9). With `llmJudge` set, every entity scored between 0.3 and 0.7 goes to the judge's model, which with these types means every bare `@name` and every unsupported address shape. An entity the judge confirms takes the judge's confidence before the threshold applies, so a bare `@name` or an unsupported address the judge confirms at or above the threshold is reported at the default setting.

## Redaction styles

`RedactionStyle`:

| Style | Example output | Use when |
|---|---|---|
| `'placeholder'` (default) | `[EMAIL]`, `[SSN]`, `[MEDICAL_TERM]` | Human-readable logs, prompts where the LLM should know that *something* was there but not what. |
| `'mask'` | `***` | The downstream consumer must not even learn the category. |
| `'hash'` | `a3f2c1d8` (SHA-256 truncated to 8 hex chars) | The same input should produce the same redacted token across runs — useful for analytics that need stable identifiers without recovering the original. |
| `'category-tag'` | `<PII type="EMAIL"/>` | Downstream consumer is another machine and needs structured tagging. |

## Refusing instead of redacting

`onDetect` is `'redact'` unless set. With `onDetect: 'refuse'` the guardrail rejects detected personal data so the sender can edit it: it answers `BLOCK` with `reasonCode: 'PII_PRESENT'`, and its metadata holds the detected types (`entityTypes`), their count (`entityCount`) and the tiers that ran (`tiersExecuted`). It never rewrites the text: in this mode it returns no `SANITIZE`, no redacted text and no matched text.

- **`refuseTypes`** names the types that refuse. Left out, every detected type refuses; an empty list refuses none. Other detected types are left alone. `entityTypes` decides what the pipeline detects, so every entry of `refuseTypes` must be in `entityTypes` too (or in the default set when `entityTypes` is left out), and building a guardrail that breaks this throws: `createPiiRedactionGuardrail({ onDetect: 'refuse', refuseTypes: ['STREET_ADDRESS'] })` fails, because the default set holds no contact type.
- **`sequential: true`** runs the guardrail in the dispatcher's first phase, before the guards that do not sanitize, so a refused input or final response reaches none of the second phase's guards: a `BLOCK` in the first phase ends the evaluation. Streamed `TEXT_DELTA` chunks skip a refusing guardrail (see **Output** below), so a second-phase guard with `evaluateStreamingChunks` set can receive a delta that holds personal data before the final response is refused. The first phase runs its guards (every guard with `canSanitize` or `sequential` set) one at a time in registration order, so a first-phase guard registered before this one still receives the message; register the PII guardrail first when nothing may see personal data it refuses. It sets both `config.sequential` and `config.canSanitize`; core 0.15.124 reads the latter to run the guardrail in its first phase, so the ordering holds on older cores too. It does not make refuse mode rewrite text. `sequential` is `false` unless set and changes nothing outside refuse mode. Without it, a refusing guardrail does not set `canSanitize`.
- **Output.** For output, refuse mode ignores streaming deltas and `evaluateStreamingChunks`, and judges the complete `FINAL_RESPONSE` text. A host that must keep personal data out of what it delivers withholds delivery until that final evaluation.

```typescript
import { moderateContent, type IGuardrailService } from '@framers/agentos';
import { CONTACT_PII_ENTITY_TYPES, createPiiRedactionGuardrail } from '@framers/agentos-ext-pii-redaction';

const pack = createPiiRedactionGuardrail({
  entityTypes: ['EMAIL', 'PHONE', ...CONTACT_PII_ENTITY_TYPES],
  onDetect: 'refuse',
  sequential: true,
  guardrailScope: 'input',
});
const guard = pack.descriptors.find((item) => item.kind === 'guardrail')!.payload as IGuardrailService;
const decision = await moderateContent(
  { text: 'my address is 221 Baker Street, London NW1 6XE' },
  { guards: [guard], context: { userId: 'member', sessionId: 'session' } },
);
// decision.outcome === 'refuse'; decision.deciding.reasonCode === 'PII_PRESENT'
// No sanitized text is returned.
```

The example uses [`moderateContent()`](/features/guardrails), core's entry point for content between people, which core 0.17.1 exports. Refusal through the older guardrail dispatcher works with the pack's existing peer range (`@framers/agentos` 0.12.0 or later). `EMAIL` and `PHONE` come from the optional `openredaction` library, and detection throws when a type it serves is asked for and it is missing; the two contact types alone need no optional library.

## Allowlist and denylist

Two escape hatches:

```typescript
createPiiRedactionGuardrail({
  // Strings or regexes that should NEVER be redacted, even if a recognizer flags them.
  allowlist: ['support@example.com', /\b192\.168\.\d+\.\d+\b/],

  // Strings or regexes that should ALWAYS be redacted as UNKNOWN_PII,
  // regardless of whether any recognizer flagged them.
  denylist: ['ACME-INTERNAL-SECRET', /employee_id:\s*\d{6}/],
});
```

The allowlist resolves before the entity merger; allowlisted spans never enter the redaction engine. The denylist runs as a final pass with `source: 'denylist'` and entity type `UNKNOWN_PII`. Both accept either exact strings or `RegExp`.

## Streaming evaluation

For streaming completions, set `evaluateStreamingChunks: true` to redact PII as SSE deltas arrive rather than only at message-finalize time. This reduces the window during which PII could leak through a UI but increases CPU overhead.

```typescript
createPiiRedactionGuardrail({
  evaluateStreamingChunks: true,
  maxStreamingEvaluations: 50, // bound memory growth on long streams
});
```

The guardrail keeps its own sentence buffer for each stream: text deltas accumulate, and the buffer is scanned when a sentence boundary (`. `, `? `, `! ` or a newline) arrives, so the redactor does not see a `J` followed by `ohn` from two separate SSE chunks. The core runtime's [`SentenceBoundaryBuffer`](https://github.com/framerslab/agentos/blob/master/src/safety/guardrails/SentenceBoundaryBuffer.ts) is a separate, exported helper that this guardrail does not use.

## Audit logging

The package reserves a service id for an audit logger, `agentos:pii:audit-logger` (`PII_SERVICE_IDS.AUDIT_LOGGER`), but registers no logger and emits no audit records. A host that needs an audit trail of redactions registers its own logger under that id or records the guardrail's results itself, keeping the entity types and detection sources and leaving out the matched text.

## HIPAA, PHI, and what this guardrail is and is not

HIPAA compliance is a regulatory regime that applies to a *deploying organization*, not to a piece of software. A library cannot be "HIPAA compliant" on its own. The framework or guardrail you choose is a component; what makes a system HIPAA-conformant is the organizational wrapper around it: a Business Associate Agreement with every vendor that touches PHI, audit log retention policies, encryption at rest and in transit, access controls, breach notification protocols, periodic third-party assessments (HITRUST is common), and a designated privacy officer. None of that ships in an npm package.

What this guardrail does is provide one of the technical building blocks a HIPAA-conformant healthcare deployment commonly needs: **automatic detection and redaction of Protected Health Information categories from agent inputs and outputs**, on which a host builds its own audit trail.

The HIPAA Privacy Rule's "Safe Harbor" de-identification standard at [45 CFR §164.514(b)(2)](https://www.ecfr.gov/current/title-45/section-164.514) enumerates 18 identifier categories that must be removed for a dataset to be considered de-identified. This guardrail's recognizers cover the categories that map cleanly to text-extractable identifiers:

| 45 CFR §164.514(b)(2) identifier | Covered by which recognizer |
|---|---|
| (A) Names | `PERSON` (NER model) |
| (B) Geographic subdivisions smaller than a state | `LOCATION` (NER model) |
| (C) All elements of dates except year (DOB, admission/discharge, death) | `DATE_OF_BIRTH` (regex + NLP prefilter); other date contexts require custom recognizers or LLM-judge prompts |
| (D) Telephone numbers | `PHONE` (regex) |
| (E) Fax numbers | `PHONE` (regex, when used as fax) |
| (F) Email addresses | `EMAIL` (regex) |
| (G) Social Security Numbers | `SSN` (regex) |
| (H) Medical record numbers | `GOV_ID` (regex) + custom `denylist` patterns |
| (I) Health plan beneficiary numbers | `GOV_ID` (regex) + custom `denylist` patterns |
| (J) Account numbers | `CREDIT_CARD`, `IBAN`, custom `denylist` |
| (K) Certificate / license numbers | `DRIVERS_LICENSE`, `PASSPORT`, `GOV_ID` (regex) |
| (L) Vehicle identifiers (VINs, license plates) | Not covered out of the box; use the `denylist` |
| (M) Device identifiers and serial numbers | Not covered out of the box; use the `denylist` |
| (N) Web URLs | Not covered out of the box; add a regex pattern via custom recognizer |
| (O) IP addresses | `IP_ADDRESS` (regex) |
| (P) Biometric identifiers | Not applicable to text |
| (Q) Full-face photographs | Not applicable to text |
| (R) Any other unique identifying number, characteristic, or code | `UNKNOWN_PII` via LLM judge; custom `denylist` for known internal IDs |

Plus the `MEDICAL_TERM` recognizer covers clinical terminology that isn't in the Safe Harbor list but is often scrubbed alongside it: diagnoses, medications, condition names, procedure references.

### What this means in practice

If you are building a healthcare deployment on AgentOS:

1. **Use this guardrail in `guardrailScope: 'both'` mode** so PHI is scrubbed from inbound user messages before it reaches the LLM and from outbound assistant messages before it reaches any downstream tool or log.
2. **Enable the NER model and the LLM judge** for the strongest recall on `PERSON`, `LOCATION`, and `MEDICAL_TERM` categories.
3. **Add organization-specific `denylist` patterns** for medical record numbers, internal patient identifiers, vehicle and device serial numbers, and any other Safe Harbor categories not covered out of the box.
4. **Record redaction events yourself** (the package emits none), send them to your SIEM, and retain them for the period your compliance program requires.
5. **Use [Human-in-the-Loop](/features/human-in-the-loop)** to gate any agent action that touches PHI through a human approver until your usage patterns are validated.
6. **Sign Business Associate Agreements** with your LLM provider, your hosting platform, and any third-party tool the agent calls. AgentOS itself does not transmit data anywhere; the BAA chain is about the inference and infrastructure vendors.

This guardrail is a building block. It does not, and cannot, make a deployment HIPAA-compliant on its own. Any documentation, sales material, or compliance review claim that conflates "uses AgentOS PII redaction" with "is HIPAA-compliant" is incorrect on both directions: the guardrail covers more than HIPAA requires (financial PII, API keys), and HIPAA requires more than the guardrail provides (BAAs, audits, retention policies, encryption controls, organizational governance).

## Operational notes

**Latency.** Regex tier: microseconds per chunk. NLP prefilter: ~5-10ms. NER model first-call: ~1-2s for model load, ~30-80ms per inference after that. LLM judge: full provider round-trip (~300-800ms typical for a small model). The judge runs inside this guardrail, a Phase 1 sanitizer, so its latency adds to the turn before the Phase 2 classifiers run.

**Memory.** The NER model is ~110MB on disk and ~150MB resident. It loads lazily on first scan. Subsequent scans, the streaming guardrail, and the `pii_scan`/`pii_redact` tools all share the same instance through [`SharedServiceRegistry`](https://github.com/framerslab/agentos/blob/master/src/extensions/SharedServiceRegistry.ts).

**Cost.** Regex and NER tiers are free at inference time after the model load. The LLM judge is the only paid surface — one small completion per scan, typically 200-500 tokens in and 50-100 tokens out. A 256-entry LRU cache reduces this further when the same text repeats across turns.

**False positives.** Phone-shaped numbers in product codes, credit-card-shaped numbers in ISBN listings, and email-shaped strings in URLs are the most common false positives. Use the `allowlist` for known safe patterns rather than disabling the recognizer category entirely.

**False negatives.** The regex tier cannot infer context: it will not flag a name as PERSON, and it will not detect a medical condition referenced colloquially ("my arthritis is acting up"). The NER model improves recall on names and locations. The LLM judge is the recall safety net for context-dependent PII.

**Streaming pitfalls.** A name split across two SSE chunks (`"Jo"` then `"hn"`) would be missed by a per-chunk regex. The guardrail's per-stream sentence buffer scans whole sentences, so the redactor sees sentence-shaped windows.

## Where things live

| Concern | Source |
|---|---|
| Package root | [`@framers/agentos-ext-pii-redaction`](https://www.npmjs.com/package/@framers/agentos-ext-pii-redaction) |
| Entity type union, redaction styles, pack options | `src/types.ts` |
| Regex recognizer (500+ patterns) | `src/recognizers/RegexRecognizer.ts` |
| Contact recognizer (`STREET_ADDRESS`, `SOCIAL_HANDLE`) | `ContactRecognizer` in `src/recognizers/ContactRecognizer.ts` |
| NER model recognizer | `src/recognizers/NerModelRecognizer.ts` |
| NLP prefilter | `src/recognizers/NlpPrefilterRecognizer.ts` |
| LLM judge recognizer (optional Tier 3) | `src/recognizers/LlmJudgeRecognizer.ts` |
| Detection pipeline orchestrator | `src/PiiDetectionPipeline.ts` |
| Redaction engine | `src/RedactionEngine.ts` |
| Service IDs for DI lookup | `PII_SERVICE_IDS` in `src/types.ts` |
| Streaming sentence buffer (in core) | [`src/safety/guardrails/SentenceBoundaryBuffer.ts`](https://github.com/framerslab/agentos/blob/master/src/safety/guardrails/SentenceBoundaryBuffer.ts) |

## Further reading

- [Guardrails Usage](/features/guardrails) for the broader guardrail dispatcher (two-phase Phase 1 sanitizers + Phase 2 classifiers) that this pack plugs into.
- [Creating Custom Guardrails](/features/creating-guardrails) for writing a custom recognizer or sanitizer.
- [Human-in-the-Loop (HITL)](/features/human-in-the-loop) for gating PHI-touching actions through human approval.
- [Safety Primitives](/features/safety-primitives) for the broader catalog of safety surfaces (cost guards, circuit breakers, tool execution guards, action deduplicators).
- [Provenance & Immutability](/features/provenance-immutability) for the surface that records every memory write with cryptographic chaining, useful for audit retention.

---

## References

### HIPAA reference text

- US Department of Health and Human Services. [*HIPAA Privacy Rule, 45 CFR §164.514 — De-identification of protected health information.*](https://www.ecfr.gov/current/title-45/section-164.514) The "Safe Harbor" method enumerates 18 identifier categories that must be removed for a dataset to be considered de-identified.
- US Department of Health and Human Services. [*Guidance Regarding Methods for De-identification of Protected Health Information in Accordance with the HIPAA Privacy Rule.*](https://www.hhs.gov/hipaa/for-professionals/privacy/special-topics/de-identification/index.html) The official guidance document covering both Safe Harbor and Expert Determination paths.

### NER and PII detection research

- Mansfield, C., Paullada, A., & Howell, K. (2022). [*Behind the Mask: Demographic bias in name detection for PII masking.*](https://aclanthology.org/2022.ltedi-1.10/) *Proceedings of the Second Workshop on Language Technology for Equality, Diversity and Inclusion*. Demonstrates that off-the-shelf NER models systematically under-recognize names from underrepresented demographics, leading to PII leakage gaps that the LLM-judge tier helps close.
- Nakayama, H., Kubo, T., Kamura, J., Taniguchi, Y., & Liang, X. (2018). [*doccano: Text Annotation Tool for Human.*](https://github.com/doccano/doccano) Tooling reference used for the NER training corpora that the bundled model derives from.
