# guards-cli

> This is the first copy of the program, from 27 December 2026. AgentOS's own tests still run it. The program to install is in [framerslab/guards.md](https://github.com/framerslab/guards.md): `npx guards-md init --hooks`.

Zero-dependency Node 18+ CLI used by AgentOS's internal `GUARDS.md` 1.0 conformance tests.

## Commands

```bash
# Write the canonical GUARDS.md and link it from AGENTS.md
node packages/guards-cli/guards-md.mjs init --link-agents-md

# Validate root and nested GUARDS.md files and monotonic inheritance
node packages/guards-cli/guards-md.mjs check . --json

# Migrate a legacy GUARDRAILS.md file into GUARDS.md 1.0
node packages/guards-cli/guards-md.mjs convert-guardrails GUARDRAILS.md

# Run the shared GUARDS.md 1.0 conformance fixtures
node packages/guards-cli/guards-md.mjs verify-conformance
```
