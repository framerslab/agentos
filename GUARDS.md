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
