# guards-cli

Zero-dependency Node 18+ CLI for initializing, validating, migrating, and installing local coding-agent hooks for `GUARDS.md` 1.0 policies.

## Commands

```bash
# Write the canonical 24-line GUARDS.md and link it from AGENTS.md
node packages/guards-cli/guards-md.mjs init --link-agents-md

# Validate root and nested GUARDS.md files and monotonic inheritance
node packages/guards-cli/guards-md.mjs check . --json

# Migrate a legacy GUARDRAILS.md file into GUARDS.md 1.0
node packages/guards-cli/guards-md.mjs convert-guardrails GUARDRAILS.md

# Install fail-closed PreToolUse deny_paths hooks for Claude Code, Codex, and OpenCode
node packages/guards-cli/guards-md.mjs install-hooks --tool all

# Run the shared GUARDS.md 1.0 conformance fixtures
node packages/guards-cli/guards-md.mjs verify-conformance
```

File-tool hooks exit with code `2` before reading or writing paths matching `deny_paths`. Always pair file-tool hooks with an OS or container sandbox for shell execution (`Bash`).
