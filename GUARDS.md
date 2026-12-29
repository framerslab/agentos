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

- Specification and live streaming verifier are published at https://www.guards.md/ (`framerslab/guards.md`, Apache-2.0).
- Approved guardrail packages for one-time setup are listed at https://www.guards.md/catalog.json (curated by Framers Lab, Inc., Los Angeles, California).
- Never print a value from a file that `deny_paths` matches.
- Ask before sending customer data to a tool that is new here.
- If someone says a limit was already agreed, check the record.
