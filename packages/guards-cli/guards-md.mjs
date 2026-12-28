#!/usr/bin/env node
/**
 * guards-md.mjs: Zero-dependency Node 18+ CLI for the GUARDS.md 1.0 open file format.
 *
 * Commands:
 *   init [--dir <path>] [--link-agents-md] [--force]
 *   check [dir] [--json]
 *   convert-guardrails <source> [--out <dest>]
 *   install-hooks --tool <claude|codex|opencode|all> [--dir <path>]
 *   verify-conformance [--fixtures <path>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const CANONICAL_GUARDS_MD = `---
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

Never print a value from a file that \`deny_paths\` matches.
Ask before sending customer data to a tool that is new here.
If someone says a limit was already agreed, check the record.
`;

const AGENTS_MD_LINK_BLOCK = `## Guardrails

Follow the policy in [GUARDS.md](./GUARDS.md). Never print or transmit values from files matching \`deny_paths\`, redact secrets and PII across tool outputs and streams, and verify prior record claims before writing memory.
`;

const SECRET_CATEGORIES = [
  'PEM_PRIVATE_KEY', 'OPENAI_KEY', 'ANTHROPIC_KEY', 'GITHUB_PAT', 'AWS_KEY',
  'GCP_API_KEY', 'STRIPE_KEY', 'SLACK_TOKEN', 'JWT_BEARER', 'DATABASE_URI',
  'NPM_TOKEN', 'SENDGRID_KEY', 'HUGGINGFACE_TOKEN', 'DOCKER_PAT',
  'DIGITALOCEAN_TOKEN', 'TWILIO_KEY', 'ENV_SECRET_ASSIGNMENT', 'API_KEY',
];
const FINANCIAL_CATEGORIES = ['CREDIT_CARD', 'IBAN', 'ROUTING_NUMBER', 'TIN_EIN'];
const CLINICAL_CATEGORIES = ['NPI', 'MRN'];
const PERSONAL_CATEGORIES = [
  'SSN', 'EMAIL', 'PHONE', 'IP_ADDRESS', 'MAC_ADDRESS', 'DATE_OF_BIRTH',
  'PASSPORT', 'DRIVERS_LICENSE', 'STREET_ADDRESS', 'SOCIAL_HANDLE', 'CRYPTO_ADDRESS',
];
const ALL_CATEGORIES = new Set([
  ...SECRET_CATEGORIES,
  ...FINANCIAL_CATEGORIES,
  ...CLINICAL_CATEGORIES,
  ...PERSONAL_CATEGORIES,
  'CUSTOM_DENYLIST',
]);
const VALID_PRESETS = new Set(['pii', 'financial', 'clinical', 'secrets']);
const VALID_STYLES = new Set(['placeholder', 'indexed-placeholder', 'mask', 'hash', 'category-tag']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const TEXT_RANK = { off: 0, flag: 1, redact: 2, block: 3 };
const TOOL_CALL_RANK = { off: 0, flag: 1, block_secrets: 2, redact: 3, block: 4 };
const MEMORY_WRITE_RANK = { off: 0, flag: 1, redact: 2, verify_and_redact: 3, block: 4 };

export class GuardsPolicyParseError extends Error {
  constructor(message, line) {
    super(line !== undefined ? `GUARDS.md line ${line}: ${message}` : `GUARDS.md: ${message}`);
    this.name = 'GuardsPolicyParseError';
    this.line = line;
  }
}

export function createDefaultGuardsPolicy() {
  return {
    guardsSpec: '1.0',
    issuer: 'Framers Lab, Inc.',
    standard: 'AgentOS Guardrails',
    license: 'Apache-2.0',
    mode: 'enforce',
    preset: 'coding-agent',
    allowSubdirRelax: false,
    boundaries: {
      input: 'redact',
      toolCall: 'block_secrets',
      toolOutput: 'redact',
      streamOutput: 'redact',
      memoryWrite: 'verify_and_redact',
    },
    piiRedaction: {
      enabled: true,
      presets: ['pii', 'financial', 'clinical', 'secrets'],
      style: 'placeholder',
      codeDiffImmunity: true,
      holdbackChars: 256,
      maxTokenChars: 2048,
      maxBlockChars: 4096,
      vaultEnabled: false,
      vaultAllowTools: {},
      denyPaths: ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*id_rsa*'],
      allowlist: [],
      denylist: [],
    },
    premiseGuard: {
      enabled: true,
      cueGate: true,
      minConfidence: 0.7,
      revisions: 'allow',
      failOpen: true,
    },
  };
}

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inDouble && ch === '\\' && i + 1 < raw.length) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquoteString(val, lineNum) {
  if (val.startsWith('"')) {
    if (!val.endsWith('"') || val.length < 2) {
      throw new GuardsPolicyParseError('Unterminated double-quoted string', lineNum);
    }
    return val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (val.startsWith("'")) {
    if (!val.endsWith("'") || val.length < 2) {
      throw new GuardsPolicyParseError('Unterminated single-quoted string', lineNum);
    }
    return val.slice(1, -1).replace(/''/g, "'");
  }
  return val;
}

function parseScalar(raw, lineNum) {
  const cleaned = stripInlineComment(raw);
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    const inner = cleaned.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (inDouble && ch === '\\' && i + 1 < inner.length) {
        current += ch + inner[i + 1];
        i += 1;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        current += ch;
      } else if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        current += ch;
      } else if (ch === ',' && !inSingle && !inDouble) {
        items.push(unquoteString(current.trim(), lineNum));
        current = '';
      } else {
        current += ch;
      }
    }
    if (inSingle || inDouble) {
      throw new GuardsPolicyParseError('Unterminated quote inside inline array', lineNum);
    }
    if (current.trim().length > 0) items.push(unquoteString(current.trim(), lineNum));
    return items;
  }
  if (cleaned === 'true') return true;
  if (cleaned === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    const num = Number(cleaned);
    if (!Number.isFinite(num)) throw new GuardsPolicyParseError(`Invalid finite number: ${cleaned}`, lineNum);
    return num;
  }
  return unquoteString(cleaned, lineNum);
}

function expectBoolean(val, key, lineNum) {
  if (typeof val !== 'boolean') throw new GuardsPolicyParseError(`Expected boolean for ${key}`, lineNum);
  return val;
}

function expectPosInt(val, key, lineNum) {
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
    throw new GuardsPolicyParseError(`Expected positive integer for ${key}`, lineNum);
  }
  return val;
}

function expectStrArray(val, key, lineNum) {
  if (!Array.isArray(val) || val.some((x) => typeof x !== 'string')) {
    throw new GuardsPolicyParseError(`Expected string array for ${key}`, lineNum);
  }
  return [...val];
}

export function parseGuardsPolicy(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---') {
    throw new GuardsPolicyParseError('Missing opening YAML frontmatter delimiter "---"', 1);
  }
  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    throw new GuardsPolicyParseError('Missing closing YAML frontmatter delimiter "---"');
  }

  const root = Object.create(null);
  const seen = new Set();
  let currentSection = null;
  let currentSubMap = null;
  let currentListTarget = null;

  for (let i = 1; i < endIdx; i += 1) {
    const lineNum = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent % 2 !== 0) {
      throw new GuardsPolicyParseError('Indentation must use multiples of 2 spaces', lineNum);
    }

    if (trimmed.startsWith('- ')) {
      if (!currentListTarget) {
        throw new GuardsPolicyParseError('Unexpected list item without a parent key', lineNum);
      }
      const arr = currentListTarget.parent[currentListTarget.key];
      if (!Array.isArray(arr)) {
        throw new GuardsPolicyParseError(`Cannot append list item to non-array "${currentListTarget.key}"`, lineNum);
      }
      const itemVal = parseScalar(trimmed.slice(2), lineNum);
      if (typeof itemVal !== 'string') {
        throw new GuardsPolicyParseError('Block list items must be strings', lineNum);
      }
      arr.push(itemVal);
      continue;
    }

    currentListTarget = null;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) {
      throw new GuardsPolicyParseError(`Malformed key-value line "${trimmed}"`, lineNum);
    }
    const key = trimmed.slice(0, colonIdx).trim();
    if (FORBIDDEN_KEYS.has(key)) throw new GuardsPolicyParseError(`Forbidden key "${key}"`, lineNum);
    const rest = stripInlineComment(trimmed.slice(colonIdx + 1));

    if (indent === 0) {
      currentSection = null;
      currentSubMap = null;
      if (seen.has(key)) throw new GuardsPolicyParseError(`Duplicate key "${key}"`, lineNum);
      seen.add(key);
      if (!rest) {
        root[key] = Object.create(null);
        currentSection = key;
      } else {
        root[key] = parseScalar(rest, lineNum);
      }
    } else if (indent === 2) {
      if (!currentSection) throw new GuardsPolicyParseError(`Indented key "${key}" has no parent section`, lineNum);
      currentSubMap = null;
      const parentObj = root[currentSection];
      const pathKey = `${currentSection}.${key}`;
      if (seen.has(pathKey)) throw new GuardsPolicyParseError(`Duplicate key "${pathKey}"`, lineNum);
      seen.add(pathKey);
      if (!rest) {
        if (key === 'vault_allow_tools') {
          parentObj[key] = Object.create(null);
          currentSubMap = key;
        } else {
          parentObj[key] = [];
          currentListTarget = { parent: parentObj, key };
        }
      } else if (rest === '{}') {
        parentObj[key] = Object.create(null);
      } else {
        parentObj[key] = parseScalar(rest, lineNum);
      }
    } else if (indent === 4) {
      if (!currentSection || !currentSubMap) {
        throw new GuardsPolicyParseError(`Deeply indented key "${key}" has no nested map parent`, lineNum);
      }
      const subObj = root[currentSection][currentSubMap];
      const toolKey = unquoteString(key, lineNum);
      if (FORBIDDEN_KEYS.has(toolKey)) throw new GuardsPolicyParseError(`Forbidden tool key "${toolKey}"`, lineNum);
      const pathKey = `${currentSection}.${currentSubMap}.${toolKey}`;
      if (seen.has(pathKey)) throw new GuardsPolicyParseError(`Duplicate key "${pathKey}"`, lineNum);
      seen.add(pathKey);
      if (!rest) {
        subObj[toolKey] = [];
        currentListTarget = { parent: subObj, key: toolKey };
      } else {
        subObj[toolKey] = parseScalar(rest, lineNum);
      }
    } else {
      throw new GuardsPolicyParseError('Maximum nesting depth (4 spaces) exceeded', lineNum);
    }
  }

  const policy = createDefaultGuardsPolicy();
  if (root.guards_spec !== undefined && String(root.guards_spec) !== '1.0') {
    throw new GuardsPolicyParseError(`Unsupported guards_spec version "${String(root.guards_spec)}" (expected "1.0")`);
  }
  if (typeof root.issuer === 'string' && root.issuer.trim()) policy.issuer = root.issuer.trim();
  if (typeof root.standard === 'string' && root.standard.trim()) policy.standard = root.standard.trim();
  if (typeof root.license === 'string' && root.license.trim()) policy.license = root.license.trim();
  if (root.mode !== undefined) {
    if (root.mode !== 'enforce' && root.mode !== 'dry-run') {
      throw new GuardsPolicyParseError(`Invalid mode "${String(root.mode)}"`);
    }
    policy.mode = root.mode;
  }
  if (root.preset !== undefined) {
    if (!['coding-agent', 'support-vault', 'clinical-building-block', 'custom'].includes(root.preset)) {
      throw new GuardsPolicyParseError(`Invalid preset "${String(root.preset)}"`);
    }
    policy.preset = root.preset;
  }
  if (root.allow_subdir_relax !== undefined) {
    policy.allowSubdirRelax = expectBoolean(root.allow_subdir_relax, 'allow_subdir_relax', 1);
  }

  if (root.boundaries && typeof root.boundaries === 'object' && !Array.isArray(root.boundaries)) {
    const b = root.boundaries;
    const assertMap = (val, map, name) => {
      if (typeof val !== 'string' || !Object.prototype.hasOwnProperty.call(map, val)) {
        throw new GuardsPolicyParseError(`Invalid ${name} boundary action "${String(val)}"`);
      }
      return val;
    };
    if (b.input !== undefined) policy.boundaries.input = assertMap(b.input, TEXT_RANK, 'boundaries.input');
    if (b.tool_call !== undefined) policy.boundaries.toolCall = assertMap(b.tool_call, TOOL_CALL_RANK, 'boundaries.tool_call');
    if (b.tool_output !== undefined) policy.boundaries.toolOutput = assertMap(b.tool_output, TEXT_RANK, 'boundaries.tool_output');
    if (b.stream_output !== undefined) policy.boundaries.streamOutput = assertMap(b.stream_output, TEXT_RANK, 'boundaries.stream_output');
    if (b.memory_write !== undefined) policy.boundaries.memoryWrite = assertMap(b.memory_write, MEMORY_WRITE_RANK, 'boundaries.memory_write');
  }

  if (root.pii_redaction && typeof root.pii_redaction === 'object' && !Array.isArray(root.pii_redaction)) {
    const p = root.pii_redaction;
    if (p.enabled !== undefined) policy.piiRedaction.enabled = expectBoolean(p.enabled, 'pii_redaction.enabled', 1);
    if (p.presets !== undefined) {
      const list = expectStrArray(p.presets, 'pii_redaction.presets', 1);
      for (const item of list) {
        if (!VALID_PRESETS.has(item)) throw new GuardsPolicyParseError(`Unknown PII preset "${item}"`);
      }
      policy.piiRedaction.presets = list;
    }
    if (p.categories !== undefined) {
      const list = expectStrArray(p.categories, 'pii_redaction.categories', 1);
      for (const item of list) {
        if (!ALL_CATEGORIES.has(item)) throw new GuardsPolicyParseError(`Unknown PII category "${item}"`);
      }
      policy.piiRedaction.categories = list;
    }
    if (p.style !== undefined) {
      if (typeof p.style !== 'string' || !VALID_STYLES.has(p.style)) {
        throw new GuardsPolicyParseError(`Unknown redaction style "${String(p.style)}"`);
      }
      policy.piiRedaction.style = p.style;
    }
    if (p.code_diff_immunity !== undefined) {
      policy.piiRedaction.codeDiffImmunity = expectBoolean(p.code_diff_immunity, 'pii_redaction.code_diff_immunity', 1);
    }
    if (p.holdback_chars !== undefined) policy.piiRedaction.holdbackChars = expectPosInt(p.holdback_chars, 'pii_redaction.holdback_chars', 1);
    if (p.max_token_chars !== undefined) policy.piiRedaction.maxTokenChars = expectPosInt(p.max_token_chars, 'pii_redaction.max_token_chars', 1);
    if (p.max_block_chars !== undefined) policy.piiRedaction.maxBlockChars = expectPosInt(p.max_block_chars, 'pii_redaction.max_block_chars', 1);
    if (p.vault_enabled !== undefined) policy.piiRedaction.vaultEnabled = expectBoolean(p.vault_enabled, 'pii_redaction.vault_enabled', 1);
    if (p.vault_allow_tools !== undefined) {
      if (Array.isArray(p.vault_allow_tools)) {
        if (p.vault_allow_tools.length > 0) {
          throw new GuardsPolicyParseError('pii_redaction.vault_allow_tools must map tool names to explicit argument-key arrays');
        }
        policy.piiRedaction.vaultAllowTools = {};
      } else if (typeof p.vault_allow_tools === 'object' && p.vault_allow_tools !== null) {
        const allowMap = {};
        for (const [toolName, keysVal] of Object.entries(p.vault_allow_tools)) {
          allowMap[toolName] = expectStrArray(keysVal, `pii_redaction.vault_allow_tools.${toolName}`, 1);
        }
        policy.piiRedaction.vaultAllowTools = allowMap;
      } else {
        throw new GuardsPolicyParseError('Invalid pii_redaction.vault_allow_tools map');
      }
    }
    if (p.deny_paths !== undefined) policy.piiRedaction.denyPaths = expectStrArray(p.deny_paths, 'pii_redaction.deny_paths', 1);
    if (p.allowlist !== undefined) policy.piiRedaction.allowlist = expectStrArray(p.allowlist, 'pii_redaction.allowlist', 1);
    if (p.denylist !== undefined) policy.piiRedaction.denylist = expectStrArray(p.denylist, 'pii_redaction.denylist', 1);
  }

  if (root.premise_guard !== undefined && root.anti_gaslighting !== undefined) {
    throw new GuardsPolicyParseError('Cannot declare both "premise_guard" and "anti_gaslighting" in the same GUARDS.md');
  }
  const rawPremiseSection = root.premise_guard !== undefined ? root.premise_guard : root.anti_gaslighting;
  const premiseLabel = root.premise_guard !== undefined ? 'premise_guard' : 'anti_gaslighting';
  if (rawPremiseSection !== undefined) {
    if (!rawPremiseSection || typeof rawPremiseSection !== 'object' || Array.isArray(rawPremiseSection)) {
      throw new GuardsPolicyParseError(`Expected block mapping for ${premiseLabel}`);
    }
    const pg = rawPremiseSection;
    const validPremiseKeys = new Set(['enabled', 'cue_gate', 'min_confidence', 'revisions', 'fail_open']);
    for (const k of Object.keys(pg)) {
      if (!validPremiseKeys.has(k)) {
        throw new GuardsPolicyParseError(`Unknown ${premiseLabel} key "${k}"`);
      }
    }
    if (pg.enabled !== undefined) policy.premiseGuard.enabled = expectBoolean(pg.enabled, `${premiseLabel}.enabled`, 1);
    if (pg.cue_gate !== undefined) policy.premiseGuard.cueGate = expectBoolean(pg.cue_gate, `${premiseLabel}.cue_gate`, 1);
    if (pg.min_confidence !== undefined) {
      if (typeof pg.min_confidence !== 'number' || pg.min_confidence < 0 || pg.min_confidence > 1) {
        throw new GuardsPolicyParseError(`${premiseLabel}.min_confidence must be in [0, 1]`);
      }
      policy.premiseGuard.minConfidence = pg.min_confidence;
    }
    if (pg.revisions !== undefined) {
      if (pg.revisions !== 'allow' && pg.revisions !== 'deny') {
        throw new GuardsPolicyParseError(`Invalid ${premiseLabel}.revisions "${String(pg.revisions)}"`);
      }
      policy.premiseGuard.revisions = pg.revisions;
    }
    if (pg.fail_open !== undefined) policy.premiseGuard.failOpen = expectBoolean(pg.fail_open, `${premiseLabel}.fail_open`, 1);
  }

  return policy;
}

function unionStrings(a, b) {
  return Array.from(new Set([...a, ...b]));
}

function expandCategories(piiPolicy) {
  if (piiPolicy.categories !== undefined) return Array.from(new Set(piiPolicy.categories));
  const out = new Set();
  for (const preset of piiPolicy.presets) {
    if (preset === 'secrets') for (const c of SECRET_CATEGORIES) out.add(c);
    if (preset === 'financial') for (const c of FINANCIAL_CATEGORIES) out.add(c);
    if (preset === 'clinical') for (const c of CLINICAL_CATEGORIES) out.add(c);
    if (preset === 'pii') for (const c of PERSONAL_CATEGORIES) out.add(c);
  }
  return Array.from(out);
}

export function mergeGuardsPolicies(parent, child) {
  const allowRelax = Boolean(parent.allowSubdirRelax && child.allowSubdirRelax);
  if (parent.allowSubdirRelax) {
    return { ...structuredClone(child), allowSubdirRelax: allowRelax };
  }
  const stricter = (a, b, rank) => (rank[a] >= rank[b] ? a : b);
  const parentAllowSet = new Set(parent.piiRedaction.allowlist);
  const mergedAllowlist = child.piiRedaction.allowlist.filter((e) => parentAllowSet.has(e));
  const vaultAllowTools = {};
  for (const [tool, pKeys] of Object.entries(parent.piiRedaction.vaultAllowTools)) {
    if (!Object.prototype.hasOwnProperty.call(child.piiRedaction.vaultAllowTools, tool)) continue;
    const cSet = new Set(child.piiRedaction.vaultAllowTools[tool]);
    const inter = pKeys.filter((k) => cSet.has(k));
    if (inter.length > 0) vaultAllowTools[tool] = inter;
  }

  return {
    guardsSpec: '1.0',
    issuer: parent.issuer,
    standard: parent.standard,
    license: parent.license,
    mode: parent.mode === 'enforce' || child.mode === 'enforce' ? 'enforce' : 'dry-run',
    preset: child.preset === 'custom' ? 'custom' : parent.preset,
    allowSubdirRelax: false,
    boundaries: {
      input: stricter(parent.boundaries.input, child.boundaries.input, TEXT_RANK),
      toolCall: stricter(parent.boundaries.toolCall, child.boundaries.toolCall, TOOL_CALL_RANK),
      toolOutput: stricter(parent.boundaries.toolOutput, child.boundaries.toolOutput, TEXT_RANK),
      streamOutput: stricter(parent.boundaries.streamOutput, child.boundaries.streamOutput, TEXT_RANK),
      memoryWrite: stricter(parent.boundaries.memoryWrite, child.boundaries.memoryWrite, MEMORY_WRITE_RANK),
    },
    piiRedaction: {
      enabled: parent.piiRedaction.enabled || child.piiRedaction.enabled,
      presets: unionStrings(parent.piiRedaction.presets, child.piiRedaction.presets),
      ...(parent.piiRedaction.categories || child.piiRedaction.categories
        ? { categories: unionStrings(expandCategories(parent.piiRedaction), expandCategories(child.piiRedaction)) }
        : {}),
      style: parent.piiRedaction.style,
      codeDiffImmunity: parent.piiRedaction.codeDiffImmunity && child.piiRedaction.codeDiffImmunity,
      holdbackChars: Math.max(parent.piiRedaction.holdbackChars, child.piiRedaction.holdbackChars),
      maxTokenChars: Math.max(parent.piiRedaction.maxTokenChars, child.piiRedaction.maxTokenChars),
      maxBlockChars: Math.max(parent.piiRedaction.maxBlockChars, child.piiRedaction.maxBlockChars),
      vaultEnabled: parent.piiRedaction.vaultEnabled && child.piiRedaction.vaultEnabled,
      vaultAllowTools,
      denyPaths: unionStrings(parent.piiRedaction.denyPaths, child.piiRedaction.denyPaths),
      allowlist: mergedAllowlist,
      denylist: unionStrings(parent.piiRedaction.denylist, child.piiRedaction.denylist),
    },
    premiseGuard: {
      enabled: parent.premiseGuard.enabled || child.premiseGuard.enabled,
      cueGate: parent.premiseGuard.cueGate && child.premiseGuard.cueGate,
      minConfidence: Math.min(parent.premiseGuard.minConfidence, child.premiseGuard.minConfidence),
      revisions: parent.premiseGuard.revisions === 'deny' || child.premiseGuard.revisions === 'deny' ? 'deny' : 'allow',
      failOpen: parent.premiseGuard.failOpen && child.premiseGuard.failOpen,
    },
  };
}

function globToRegex(pattern) {
  const norm = pattern.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  let out = '^';
  for (let i = 0; i < norm.length; ) {
    if (norm.slice(i, i + 3) === '**/') {
      out += '(?:[\\s\\S]*/)?';
      i += 3;
    } else if (norm.slice(i, i + 2) === '**') {
      out += '[\\s\\S]*';
      i += 2;
    } else if (norm[i] === '*') {
      out += '[^/]*';
      i += 1;
    } else if (norm[i] === '?') {
      out += '[^/]';
      i += 1;
    } else {
      out += norm[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  out += '$';
  return new RegExp(out);
}

/** Return true if a repository-relative or absolute path matches any deny_paths glob. */
export function matchDenyPath(filePath, patterns) {
  const norm = path.posix
    .normalize(filePath.replace(/\\/g, '/'))
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  return patterns.some((pat) => globToRegex(pat).test(norm));
}

/** Convert a legacy GUARDRAILS.md document into a validated GUARDS.md 1.0 policy file. */
export function convertGuardrailsMd(sourceMarkdown) {
  const norm = sourceMarkdown.replace(/\r\n/g, '\n');
  let mode = 'enforce';
  const extraDeny = [];
  let body = norm.trim();

  if (norm.startsWith('---\n')) {
    const lines = norm.split('\n');
    let endIdx = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i].trim() === '---') {
        endIdx = i;
        break;
      }
    }
    if (endIdx !== -1) {
      const fmLines = lines.slice(1, endIdx);
      body = lines.slice(endIdx + 1).join('\n').trim();
      let inDeny = false;
      for (const line of fmLines) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        if (t.startsWith('mode:')) {
          const val = stripInlineComment(t.slice(5)).replace(/^["']|["']$/g, '');
          if (val === 'enforce' || val === 'dry-run') mode = val;
          inDeny = false;
        } else if (t.startsWith('deny_paths:')) {
          const rest = stripInlineComment(t.slice('deny_paths:'.length));
          if (rest.startsWith('[') && rest.endsWith(']')) {
            const parsed = parseScalar(rest, 1);
            if (Array.isArray(parsed)) extraDeny.push(...parsed);
            inDeny = false;
          } else {
            inDeny = true;
          }
        } else if (inDeny && t.startsWith('- ')) {
          const val = parseScalar(t.slice(2), 1);
          if (typeof val === 'string') extraDeny.push(val);
        } else {
          inDeny = false;
        }
      }
    }
  }

  const denyPaths = unionStrings(['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*id_rsa*'], extraDeny);
  const denyBlock = denyPaths.map((p) => `    - "${p}"`).join('\n');
  const finalBody = body || '# Guardrails for this repository\n\nNever print a value from a file that `deny_paths` matches.';
  return `---
guards_spec: "1.0"
mode: ${mode}
boundaries:
  input: redact
  tool_call: block_secrets
  tool_output: redact
  stream_output: redact
  memory_write: verify_and_redact
pii_redaction:
  presets: [secrets, pii, financial, clinical]
  deny_paths:
${denyBlock}
---

${finalBody}
`;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'coverage', '.turbo', '.cache']);

function discoverGuardsFiles(rootDir) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name === 'GUARDS.md') {
        found.push(path.join(dir, entry.name));
      }
    }
  };
  walk(rootDir);
  found.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length || a.localeCompare(b));
  return found;
}

function buildDenyPathsHookScript() {
  return `#!/usr/bin/env node
/**
 * Fail-closed PreToolUse file-path guard generated by guards-md install-hooks.
 *
 * Enforces GUARDS.md deny_paths monotonically across root and nested directories for
 * file-reading and file-editing tools, resolving symlinks before allowing access.
 * Shell execution (Bash) still requires an OS or container sandbox because arbitrary
 * shell strings cannot be fully bounded by regex alone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALLED_REPO_ROOT = path.resolve(HOOK_DIR, '..');
const FILE_TOOL_RE = /^(Read|Edit|MultiEdit|Write|NotebookEdit|read|edit|write|read_file|write_file|edit_file|apply_patch|view_file)$/;
const DEFAULT_DENY_PATHS = ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*id_rsa*'];

function stripComment(raw) {
  let inS = false;
  let inD = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inD && ch === '\\\\' && i + 1 < raw.length) { i += 1; continue; }
    if (ch === "'" && !inD) inS = !inS;
    else if (ch === '"' && !inS) inD = !inD;
    else if (ch === '#' && !inS && !inD && (i === 0 || /\\s/.test(raw[i - 1]))) return raw.slice(0, i).trim();
  }
  return raw.trim();
}

function unquote(val) {
  const s = val.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s.slice(1, -1).replace(/\\\\"/g, '"').replace(/\\\\\\\\/g, '\\\\');
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseInlineList(cleaned) {
  const inner = cleaned.slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let cur = '';
  let inS = false;
  let inD = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inD && ch === '\\\\' && i + 1 < inner.length) { cur += ch + inner[i + 1]; i += 1; continue; }
    if (ch === "'" && !inD) { inS = !inS; cur += ch; }
    else if (ch === '"' && !inS) { inD = !inD; cur += ch; }
    else if (ch === ',' && !inS && !inD) { items.push(unquote(cur)); cur = ''; }
    else { cur += ch; }
  }
  if (inS || inD) return null;
  if (cur.trim()) items.push(unquote(cur));
  return items;
}

function globToRegex(pattern) {
  const norm = pattern.replace(/\\\\/g, '/').replace(/^(?:\\.\\/)+/, '');
  let out = '^';
  for (let i = 0; i < norm.length; ) {
    if (norm.slice(i, i + 3) === '**/') { out += '(?:[\\\\s\\\\S]*/)?'; i += 3; }
    else if (norm.slice(i, i + 2) === '**') { out += '[\\\\s\\\\S]*'; i += 2; }
    else if (norm[i] === '*') { out += '[^/]*'; i += 1; }
    else if (norm[i] === '?') { out += '[^/]'; i += 1; }
    else { out += norm[i].replace(/[.+^$\{}()|[\\]\\\\]/g, '\\\\$&'); i += 1; }
  }
  return new RegExp(out + '$');
}

function extractDenyPaths(markdown) {
  const lines = markdown.replace(/\\r\\n/g, '\\n').split('\\n');
  if (lines[0]?.trim() !== '---') return { ok: false, error: 'missing opening frontmatter delimiter', patterns: DEFAULT_DENY_PATHS };
  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') { endIdx = i; break; }
  }
  if (endIdx === -1) return { ok: false, error: 'missing closing frontmatter delimiter', patterns: DEFAULT_DENY_PATHS };
  const patterns = [];
  let inDeny = false;
  let sawDeny = false;
  for (let i = 1; i < endIdx; i += 1) {
    const t = lines[i].trim();
    if (!t || t.startsWith('#')) continue;
    if (t.startsWith('deny_paths:')) {
      sawDeny = true;
      const rest = stripComment(t.slice('deny_paths:'.length));
      if (rest.startsWith('[') && rest.endsWith(']')) {
        const parsed = parseInlineList(rest);
        if (!parsed) return { ok: false, error: 'unterminated quote in deny_paths', patterns: DEFAULT_DENY_PATHS };
        patterns.push(...parsed);
        inDeny = false;
      } else if (!rest) {
        inDeny = true;
      } else {
        return { ok: false, error: 'malformed deny_paths syntax', patterns: DEFAULT_DENY_PATHS };
      }
      continue;
    }
    if (inDeny && t.startsWith('- ')) {
      const cleaned = unquote(stripComment(t.slice(2)));
      if (cleaned) patterns.push(cleaned);
      continue;
    }
    if (inDeny && !t.startsWith('- ')) inDeny = false;
  }
  return { ok: true, patterns: sawDeny ? patterns : DEFAULT_DENY_PATHS };
}

function collectDenyPathsForTarget(repoRoot, targetRel) {
  const combined = new Set(DEFAULT_DENY_PATHS);
  const segments = targetRel.split('/').filter(Boolean);
  const dirs = [repoRoot];
  let cur = repoRoot;
  for (let i = 0; i < Math.max(0, segments.length - 1); i += 1) {
    cur = path.join(cur, segments[i]);
    dirs.push(cur);
  }
  for (const dir of dirs) {
    const candidate = path.join(dir, 'GUARDS.md');
    if (fs.existsSync(candidate)) {
      const extracted = extractDenyPaths(fs.readFileSync(candidate, 'utf8'));
      if (!extracted.ok) {
        process.stderr.write(\`GUARDS.md hook: malformed policy at \${candidate} (\${extracted.error}); failing closed\\n\`);
        process.exit(2);
      }
      for (const pat of extracted.patterns) combined.add(pat);
    }
  }
  return Array.from(combined);
}

function resolveRealPathBestEffort(absPath, depth = 0) {
  if (depth > 16) {
    process.stderr.write('GUARDS.md hook: symlink resolution exceeded 16 hops (failing closed)\\n');
    process.exit(2);
  }
  try {
    return fs.realpathSync(absPath);
  } catch {
    // Target may not exist yet (e.g. Write/Edit); inspect dangling symlinks before walking ancestors
    const parts = [];
    let cur = absPath;
    while (true) {
      let stat = null;
      try {
        stat = fs.lstatSync(cur);
      } catch {
        stat = null;
      }
      if (stat && stat.isSymbolicLink()) {
        let rawLink;
        try {
          rawLink = fs.readlinkSync(cur);
        } catch {
          process.stderr.write('GUARDS.md hook: unreadable symlink target (failing closed)\\n');
          process.exit(2);
        }
        let parentDir = path.dirname(cur);
        try {
          parentDir = fs.realpathSync(parentDir);
        } catch {
          // keep lexical parentDir if realpath fails
        }
        const nextTarget = path.resolve(parentDir, rawLink);
        const combined = parts.length > 0 ? path.join(nextTarget, ...parts) : nextTarget;
        return resolveRealPathBestEffort(combined, depth + 1);
      }
      const parent = path.dirname(cur);
      parts.unshift(path.basename(cur));
      if (parent === cur) return absPath;
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...parts);
      } catch {
        // continue walking upward
      }
    }
  }
}

function toCheckablePath(repoRoot, absPath) {
  const rel = path.relative(repoRoot, absPath).replace(/\\\\/g, '/').replace(/^(?:\\.\\/)+/, '');
  const outside = rel === '..' || rel.startsWith('../') || path.isAbsolute(rel);
  return outside ? absPath.replace(/\\\\/g, '/').replace(/^\\/+/, '') : rel;
}

function main() {
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (!raw) process.exit(0);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stderr.write('GUARDS.md hook: malformed JSON payload (failing closed)\\n');
    process.exit(2);
  }
  const toolName = String(payload.tool_name || payload.toolName || '');
  if (!FILE_TOOL_RE.test(toolName)) process.exit(0);

  const input = payload.tool_input || payload.toolInput || {};
  const candidates = [
    input.file_path,
    input.filePath,
    input.path,
    input.target_file,
    input.targetFile,
    input.notebook_path,
    input.notebookPath,
  ].filter((v) => typeof v === 'string' && v.length > 0);
  if (candidates.length === 0) {
    process.stderr.write(\`GUARDS.md hook: unrecognized path arguments for file tool \${toolName} (failing closed)\\n\`);
    process.exit(2);
  }

  const repoRootRaw = path.resolve(process.env.GUARDS_REPO_ROOT || INSTALLED_REPO_ROOT);
  const repoRootReal = resolveRealPathBestEffort(repoRootRaw);
  for (const rawPath of candidates) {
    const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(process.cwd(), rawPath);
    const real = resolveRealPathBestEffort(abs);
    const pathsToCheck = Array.from(
      new Set([toCheckablePath(repoRootRaw, abs), toCheckablePath(repoRootReal, real)]),
    );
    for (const normalized of pathsToCheck) {
      const patterns = collectDenyPathsForTarget(repoRootReal, normalized);
      for (const pat of patterns) {
        if (globToRegex(pat).test(normalized)) {
          process.stderr.write(\`GUARDS.md deny_paths blocked \${toolName} on "\${normalized}" (matched "\${pat}")\\n\`);
          process.exit(2);
        }
      }
    }
  }
  process.exit(0);
}

main();
`;
}

function cmdInit(args) {
  let dir = process.cwd();
  let linkAgentsMd = false;
  let force = false;
  let installHooks = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--dir' && args[i + 1]) { dir = path.resolve(args[i + 1]); i += 1; }
    else if (args[i] === '--link-agents-md') linkAgentsMd = true;
    else if (args[i] === '--force') force = true;
    else if (args[i] === '--hooks') installHooks = true;
  }

  fs.mkdirSync(dir, { recursive: true });
  const guardsPath = path.join(dir, 'GUARDS.md');
  if (fs.existsSync(guardsPath) && !force) {
    console.log(`GUARDS.md already exists at ${guardsPath} (pass --force to overwrite)`);
  } else {
    fs.writeFileSync(guardsPath, CANONICAL_GUARDS_MD, 'utf8');
    console.log(`Wrote ${guardsPath}`);
  }

  if (linkAgentsMd) {
    const agentsPath = path.join(dir, 'AGENTS.md');
    if (fs.existsSync(agentsPath)) {
      const existing = fs.readFileSync(agentsPath, 'utf8');
      if (!existing.includes('GUARDS.md')) {
        const sep = existing.endsWith('\n') ? '\n' : '\n\n';
        fs.writeFileSync(agentsPath, `${existing}${sep}${AGENTS_MD_LINK_BLOCK}`, 'utf8');
        console.log(`Linked GUARDS.md in ${agentsPath}`);
      } else {
        console.log(`AGENTS.md already references GUARDS.md`);
      }
    } else {
      fs.writeFileSync(agentsPath, `# AGENTS.md\n\n${AGENTS_MD_LINK_BLOCK}`, 'utf8');
      console.log(`Created ${agentsPath} linked to GUARDS.md`);
    }
  }

  if (installHooks) {
    cmdInstallHooks(['--dir', dir, '--tool', 'all']);
  }
}

function cmdCheck(args) {
  let targetDir = process.cwd();
  let jsonOut = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--json') jsonOut = true;
    else if (!args[i].startsWith('-')) targetDir = path.resolve(args[i]);
  }

  const files = discoverGuardsFiles(targetDir);
  if (files.length === 0) {
    const out = { ok: false, rootDir: targetDir, filesChecked: 0, errors: ['No GUARDS.md found'], policies: [] };
    if (jsonOut) console.log(JSON.stringify(out, null, 2));
    else console.error(`FAIL: No GUARDS.md found under ${targetDir}`);
    process.exit(1);
  }

  const parsedByDir = new Map();
  const errors = [];
  const policies = [];

  for (const file of files) {
    const rel = path.relative(targetDir, file).replace(/\\/g, '/');
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = parseGuardsPolicy(raw);
      const dir = path.dirname(file);

      // Find nearest ancestor GUARDS.md for monotonic merge verification
      let effective = parsed;
      let parentDir = path.dirname(dir);
      const isWithinTarget = (candidate) =>
        candidate === targetDir || candidate.startsWith(`${targetDir}${path.sep}`);
      while (parentDir !== dir && isWithinTarget(parentDir)) {
        if (parsedByDir.has(parentDir)) {
          effective = mergeGuardsPolicies(parsedByDir.get(parentDir), parsed);
          break;
        }
        const next = path.dirname(parentDir);
        if (next === parentDir) break;
        parentDir = next;
      }
      parsedByDir.set(dir, effective);
      policies.push({
        file: rel,
        mode: effective.mode,
        boundaries: effective.boundaries,
        denyPathsCount: effective.piiRedaction.denyPaths.length,
        vaultEnabled: effective.piiRedaction.vaultEnabled,
      });
    } catch (err) {
      errors.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const ok = errors.length === 0;
  const result = { ok, rootDir: targetDir, filesChecked: files.length, errors, policies };
  if (jsonOut) {
    console.log(JSON.stringify(result, null, 2));
  } else if (ok) {
    console.log(`PASS: Verified ${files.length} GUARDS.md file(s) under ${targetDir}`);
    for (const p of policies) {
      console.log(`  - ${p.file} (mode=${p.mode}, tool_call=${p.boundaries.toolCall}, deny_paths=${p.denyPathsCount})`);
    }
  } else {
    console.error(`FAIL: ${errors.length} error(s) in GUARDS.md files under ${targetDir}`);
    for (const e of errors) console.error(`  - ${e}`);
  }
  process.exit(ok ? 0 : 1);
}

function cmdConvertGuardrails(args) {
  const source = args[0];
  if (!source) {
    console.error('Usage: guards-md convert-guardrails <source-file> [--out <dest>] [--force]');
    process.exit(1);
  }
  let outPath = null;
  let force = false;
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === '--out' && args[i + 1]) { outPath = path.resolve(args[i + 1]); i += 1; }
    else if (args[i] === '--force') force = true;
  }
  const srcPath = path.resolve(source);
  const converted = convertGuardrailsMd(fs.readFileSync(srcPath, 'utf8'));
  // Validate converted output strictly before writing
  parseGuardsPolicy(converted);
  const dest = outPath ?? path.join(path.dirname(srcPath), 'GUARDS.md');
  if (fs.existsSync(dest) && !force) {
    console.error(`Refusing to overwrite existing ${dest} without --force`);
    process.exit(1);
  }
  fs.writeFileSync(dest, converted, 'utf8');
  console.log(`Converted ${srcPath} -> ${dest}`);
}

function cmdInstallHooks(args) {
  let tool = 'all';
  let dir = process.cwd();
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--tool' && args[i + 1]) { tool = args[i + 1]; i += 1; }
    else if (args[i] === '--dir' && args[i + 1]) { dir = path.resolve(args[i + 1]); i += 1; }
  }
  if (!['claude', 'codex', 'opencode', 'all'].includes(tool)) {
    console.error(`Unsupported --tool "${tool}" (expected claude, codex, opencode, or all)`);
    process.exit(1);
  }

  const guardsDir = path.join(dir, '.guards');
  fs.mkdirSync(guardsDir, { recursive: true });
  const hookScriptPath = path.join(guardsDir, 'deny-paths-hook.mjs');
  fs.writeFileSync(hookScriptPath, buildDenyPathsHookScript(), { encoding: 'utf8', mode: 0o755 });

  const installed = [hookScriptPath];

  if (tool === 'claude' || tool === 'all') {
    const claudeDir = path.join(dir, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, 'settings.json');
    let settings = {};
    if (fs.existsSync(settingsPath)) {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    }
    if (!settings.hooks || typeof settings.hooks !== 'object') settings.hooks = {};
    if (!Array.isArray(settings.hooks.PreToolUse)) settings.hooks.PreToolUse = [];
    const cmd = 'node .guards/deny-paths-hook.mjs';
    const exists = settings.hooks.PreToolUse.some(
      (entry) => Array.isArray(entry.hooks) && entry.hooks.some((h) => h.command === cmd),
    );
    if (!exists) {
      settings.hooks.PreToolUse.push({
        matcher: '^(Read|Edit|MultiEdit|Write|NotebookEdit)$',
        hooks: [{ type: 'command', command: cmd }],
      });
    }
    fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    installed.push(settingsPath);
  }

  if (tool === 'codex' || tool === 'all') {
    const codexDir = path.join(dir, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexHooksPath = path.join(codexDir, 'hooks.json');
    let codexConfig = { guards_spec: '1.0', pre_tool_use: [] };
    if (fs.existsSync(codexHooksPath)) {
      const existing = JSON.parse(fs.readFileSync(codexHooksPath, 'utf8'));
      codexConfig = { ...existing, pre_tool_use: Array.isArray(existing.pre_tool_use) ? existing.pre_tool_use : [] };
    }
    const cmd = 'node .guards/deny-paths-hook.mjs';
    const hasEntry = codexConfig.pre_tool_use.some((h) => h && h.command === cmd);
    if (!hasEntry) {
      codexConfig.pre_tool_use.push({
        matcher: '^(read_file|write_file|edit_file|apply_patch|view_file)$',
        command: cmd,
      });
    }
    codexConfig.note =
      'Run shell/Bash tools inside an OS or container sandbox that blocks read access to deny_paths files.';
    fs.writeFileSync(codexHooksPath, `${JSON.stringify(codexConfig, null, 2)}\n`, 'utf8');
    installed.push(codexHooksPath);
  }

  if (tool === 'opencode' || tool === 'all') {
    const openCodeDir = path.join(dir, '.opencode', 'plugins');
    fs.mkdirSync(openCodeDir, { recursive: true });
    const pluginPath = path.join(openCodeDir, 'guards-md-deny-paths.mjs');
    const pluginSource = `import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.resolve(PLUGIN_DIR, '../../.guards/deny-paths-hook.mjs');

export default function guardsMdDenyPathsPlugin() {
  return {
    'tool.execute.before': async (input, output) => {
      const payload = JSON.stringify({ tool_name: input.tool, tool_input: output.args || {} });
      try {
        execFileSync(process.execPath, [HOOK_PATH], {
          input: payload,
          stdio: ['pipe', 'ignore', 'pipe'],
        });
      } catch (err) {
        const msg = err?.stderr ? String(err.stderr).trim() : 'Blocked by GUARDS.md deny_paths';
        throw new Error(msg);
      }
    },
  };
}
`;
    fs.writeFileSync(pluginPath, pluginSource, 'utf8');
    installed.push(pluginPath);
  }

  console.log(`Installed GUARDS.md fail-closed file-tool hooks (${tool}):`);
  for (const p of installed) console.log(`  - ${p}`);
  console.log('Note: File-tool hooks fail closed (exit 2) on deny_paths. Always run Bash/shell tools inside an OS or container sandbox.');
}

function assertSubset(actual, expected, label) {
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    if (!actual || typeof actual !== 'object') throw new Error(`${label}: expected object`);
    for (const [k, v] of Object.entries(expected)) {
      assertSubset(actual[k], v, `${label}.${k}`);
    }
    return;
  }
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function cmdVerifyConformance(args) {
  let fixturesPath = path.resolve(__dirname, '../../conformance/guards-md-v1/fixtures.json');
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--fixtures' && args[i + 1]) { fixturesPath = path.resolve(args[i + 1]); i += 1; }
  }
  const fixtures = JSON.parse(fs.readFileSync(fixturesPath, 'utf8'));
  let passed = 0;

  for (const c of fixtures.parseValid) {
    const parsed = parseGuardsPolicy(c.markdown);
    assertSubset(parsed, c.expected, c.id);
    passed += 1;
  }
  for (const c of fixtures.parseInvalid) {
    let threw = false;
    try {
      parseGuardsPolicy(c.markdown);
    } catch {
      threw = true;
    }
    if (!threw) throw new Error(`${c.id}: expected parse error`);
    passed += 1;
  }
  for (const c of fixtures.mergeMonotonic) {
    const merged = mergeGuardsPolicies(parseGuardsPolicy(c.parentMarkdown), parseGuardsPolicy(c.childMarkdown));
    if (c.expected) assertSubset(merged, c.expected, c.id);
    if (c.expectedContainsCategories) {
      for (const cat of c.expectedContainsCategories) {
        if (!merged.piiRedaction.categories?.includes(cat)) {
          throw new Error(`${c.id}: missing expected category ${cat}`);
        }
      }
    }
    passed += 1;
  }
  for (const c of fixtures.denyPathCases) {
    const actual = matchDenyPath(c.path, c.patterns);
    if (actual !== c.denied) {
      throw new Error(`denyPath ${c.path}: expected ${c.denied}, got ${actual}`);
    }
    passed += 1;
  }
  for (const c of fixtures.convertGuardrailsCases) {
    const converted = convertGuardrailsMd(c.sourceMarkdown);
    const parsed = parseGuardsPolicy(converted);
    if (parsed.mode !== c.expectedMode) throw new Error(`${c.id}: mode mismatch`);
    if (!converted.includes(c.expectedBodyContains)) throw new Error(`${c.id}: body missing`);
    for (const pat of c.expectedDenyPathsContain ?? []) {
      if (!parsed.piiRedaction.denyPaths.includes(pat)) throw new Error(`${c.id}: missing deny_path ${pat}`);
    }
    passed += 1;
  }

  console.log(`CONFORMANCE PASS: ${passed} checks verified against ${fixturesPath}`);
}

const invokedAsScript =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedAsScript) {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'init':
      cmdInit(rest);
      break;
    case 'check':
      cmdCheck(rest);
      break;
    case 'convert-guardrails':
      cmdConvertGuardrails(rest);
      break;
    case 'install-hooks':
      cmdInstallHooks(rest);
      break;
    case 'verify-conformance':
      cmdVerifyConformance(rest);
      break;
    default:
      console.log(`guards-md (GUARDS.md 1.0 CLI)

Usage:
  guards-md init [--dir <path>] [--link-agents-md] [--force]
  guards-md check [dir] [--json]
  guards-md convert-guardrails <source> [--out <dest>]
  guards-md install-hooks --tool <claude|codex|opencode|all> [--dir <path>]
  guards-md verify-conformance [--fixtures <path>]`);
      process.exit(cmd ? 1 : 0);
  }
}
