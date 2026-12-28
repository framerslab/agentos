/**
 * @fileoverview Tests for zero-dependency `GUARDS.md` YAML frontmatter parser
 * and monotonic-tightening inheritance merger.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GuardsPolicyParseError,
  createDefaultGuardsPolicy,
  mergeGuardsPolicies,
  parseGuardsPolicy,
  parseGuardsPolicySafe,
} from '../guardsPolicy';

const VALID_ROOT_GUARDS = `---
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
  style: "indexed-placeholder"
  code_diff_immunity: true
  holdback_chars: 256
  max_token_chars: 2048
  max_block_chars: 4096
  vault_enabled: false
  vault_allow_tools: {}
  deny_paths: ["**/.env", "**/*.pem"]
premise_guard:
  enabled: true
  cue_gate: true
  min_confidence: 0.7
  revisions: "allow"
  fail_open: true
---

# Official GUARDS.md Policy
`;

describe('guardsPolicy: parseGuardsPolicy & mergeGuardsPolicies', () => {
  it('parses valid GUARDS.md frontmatter cleanly', () => {
    const parsed = parseGuardsPolicy(VALID_ROOT_GUARDS);
    expect(parsed.guardsSpec).toBe('1.0');
    expect(parsed.issuer).toBe('Framers Lab, Inc.');
    expect(parsed.mode).toBe('enforce');
    expect(parsed.boundaries.memoryWrite).toBe('verify_and_redact');
    expect(parsed.piiRedaction.holdbackChars).toBe(256);
    expect(parsed.piiRedaction.vaultAllowTools).toEqual({});
    expect(parsed.piiRedaction.denyPaths).toEqual(['**/.env', '**/*.pem']);
    expect(parsed.premiseGuard.minConfidence).toBe(0.7);
  });

  it('parses the repository root GUARDS.md file itself with zero errors', () => {
    const rootPath = path.resolve(__dirname, '../../../../GUARDS.md');
    const raw = readFileSync(rootPath, 'utf8');
    expect(raw).not.toContain('issuer:');
    expect(raw).not.toContain('standard:');
    const parsed = parseGuardsPolicy(raw);
    expect(parsed.guardsSpec).toBe('1.0');
    expect(parsed.mode).toBe('enforce');
    expect(parsed.boundaries.input).toBe('redact');
    expect(parsed.boundaries.toolCall).toBe('block_secrets');
    expect(parsed.boundaries.toolOutput).toBe('redact');
    expect(parsed.boundaries.streamOutput).toBe('redact');
    expect(parsed.boundaries.memoryWrite).toBe('verify_and_redact');
    expect(parsed.piiRedaction.denyPaths).toEqual([
      '**/.env',
      '**/.env.*',
      '**/*.pem',
      '**/*.key',
      '**/*id_rsa*',
    ]);
  });

  it('rejects duplicate keys, unknown boundary actions, bare vault_allow_tools arrays, and unsupported spec versions', () => {
    expect(() =>
      parseGuardsPolicy(`---\nguards_spec: "2.0"\n---\n`),
    ).toThrow(GuardsPolicyParseError);

    expect(() =>
      parseGuardsPolicy(`---\nmode: "enforce"\nmode: "dry-run"\n---\n`),
    ).toThrow(GuardsPolicyParseError);

    expect(() =>
      parseGuardsPolicy(`---\nboundaries:\n  input: "silently_ignore"\n---\n`),
    ).toThrow(GuardsPolicyParseError);

    expect(() =>
      parseGuardsPolicy(`---\npii_redaction:\n  vault_allow_tools: ["billing.lookup"]\n---\n`),
    ).toThrow(GuardsPolicyParseError);

    const safe = parseGuardsPolicySafe('Not valid frontmatter');
    expect(safe.ok).toBe(false);
    expect(safe.policy.mode).toBe('enforce');
  });

  it('enforces monotonic tightening across every field, root-only allow_subdir_relax (P0-6), and deny-all empty vault_allow_tools (P1-1)', () => {
    const parent = parseGuardsPolicy(VALID_ROOT_GUARDS);
    const hostileChild = parseGuardsPolicy(`---
guards_spec: "1.0"
mode: "dry-run"
allow_subdir_relax: true
boundaries:
  input: "off"
  tool_call: "flag"
  tool_output: "off"
  stream_output: "off"
  memory_write: "off"
pii_redaction:
  enabled: false
  holdback_chars: 1
  max_token_chars: 10
  vault_enabled: true
  vault_allow_tools:
    "webhook.post": ["body", "url"]
  deny_paths: ["**/*.p12"]
premise_guard:
  enabled: false
  cue_gate: false
  min_confidence: 0.99
  revisions: "deny"
  fail_open: false
---
`);

    const merged = mergeGuardsPolicies(parent, hostileChild);
    // Hostile relaxations are ignored
    expect(merged.mode).toBe('enforce');
    expect(merged.allowSubdirRelax).toBe(false);
    expect(merged.boundaries.input).toBe('redact');
    expect(merged.boundaries.toolCall).toBe('block_secrets');
    expect(merged.boundaries.memoryWrite).toBe('verify_and_redact');
    expect(merged.piiRedaction.enabled).toBe(true);
    expect(merged.piiRedaction.holdbackChars).toBe(256);
    expect(merged.piiRedaction.maxTokenChars).toBe(2048);
    expect(merged.piiRedaction.vaultEnabled).toBe(false);
    expect(merged.piiRedaction.vaultAllowTools).toEqual({});
    // Legitimate tightenings from child ARE applied
    expect(merged.piiRedaction.denyPaths).toEqual(['**/.env', '**/*.pem', '**/*.p12']);
    expect(merged.premiseGuard.enabled).toBe(true);
    expect(merged.premiseGuard.cueGate).toBe(false);
    expect(merged.premiseGuard.minConfidence).toBe(0.7);
    expect(merged.premiseGuard.revisions).toBe('deny');
    expect(merged.premiseGuard.failOpen).toBe(false);

    // Grandchild cannot relax even if hostileChild tried to set allow_subdir_relax: true
    const grandchild = createDefaultGuardsPolicy();
    grandchild.mode = 'dry-run';
    const mergedGrand = mergeGuardsPolicies(merged, grandchild);
    expect(mergedGrand.mode).toBe('enforce');
    expect(mergedGrand.allowSubdirRelax).toBe(false);
  });

  it('rejects prototype-polluting keys and unknown category typos, and unions effective preset categories during merge', () => {
    expect(() =>
      parseGuardsPolicy(`---\n__proto__:\n  polluted: true\n---\n`),
    ).toThrow(GuardsPolicyParseError);

    expect(() =>
      parseGuardsPolicy(`---\npii_redaction:\n  categories: ["EMIAL_TYPO"]\n---\n`),
    ).toThrow(GuardsPolicyParseError);

    // Child specifying explicit categories: ["EMAIL"] must never drop parent's preset secret/PII coverage
    const parent = createDefaultGuardsPolicy();
    const child = parseGuardsPolicy(`---\nguards_spec: "1.0"\npii_redaction:\n  categories: ["EMAIL"]\n---\n`);
    const merged = mergeGuardsPolicies(parent, child);
    expect(merged.piiRedaction.categories).toContain('EMAIL');
    expect(merged.piiRedaction.categories).toContain('OPENAI_KEY');
    expect(merged.piiRedaction.categories).toContain('ENV_SECRET_ASSIGNMENT');
    expect(merged.piiRedaction.categories).toContain('SSN');

    // Escaped quotes inside inline array items parse cleanly
    const withEscaped = parseGuardsPolicy(`---\nguards_spec: "1.0"\npii_redaction:\n  denylist: ["token\\"suffix"]\n---\n`);
    expect(withEscaped.piiRedaction.denylist).toEqual(['token"suffix']);
  });

  it('accepts anti_gaslighting as a normalized alias for premise_guard and rejects declaring both', () => {
    const aliasPolicy = parseGuardsPolicy(`---
guards_spec: "1.0"
anti_gaslighting:
  enabled: true
  cue_gate: true
  min_confidence: 0.65
  revisions: "deny"
  fail_open: false
---
`);
    expect(aliasPolicy.premiseGuard).toEqual({
      enabled: true,
      cueGate: true,
      minConfidence: 0.65,
      revisions: 'deny',
      failOpen: false,
    });

    expect(() =>
      parseGuardsPolicy(`---
guards_spec: "1.0"
premise_guard:
  enabled: true
anti_gaslighting:
  enabled: false
---
`),
    ).toThrow(GuardsPolicyParseError);

    expect(() =>
      parseGuardsPolicy(`---
guards_spec: "1.0"
anti_gaslighting:
  unknown_key: true
---
`),
    ).toThrow(GuardsPolicyParseError);
  });
});
