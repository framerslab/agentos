/**
 * @module guardrails/guardsPolicy
 *
 * Zero-dependency deterministic YAML frontmatter parser and monotonic-tightening
 * policy merger for the official Framers Lab, Inc. `GUARDS.md` standard (`guards_spec: "1.0"`).
 *
 * Runs identically in Node 22+, Edge Workers, and browsers without importing `gray-matter`
 * or `js-yaml`.
 */

import {
  ALL_STANDALONE_PII_CATEGORIES,
  CLINICAL_PII_CATEGORIES,
  FINANCIAL_PII_CATEGORIES,
  PERSONAL_PII_CATEGORIES,
  SECRET_PII_CATEGORIES,
  type StandalonePiiCategory,
  type StandalonePiiPreset,
  type StandaloneRedactionStyle,
} from './standalonePiiGuard';

/** Allowed enforcement modes in `GUARDS.md`. */
export type GuardsPolicyMode = 'enforce' | 'dry-run';

/** Built-in profile presets in `GUARDS.md`. */
export type GuardsPolicyPreset =
  | 'coding-agent'
  | 'support-vault'
  | 'clinical-building-block'
  | 'custom';

/** Action order for `input`, `tool_output`, and `stream_output` boundaries. */
export type TextBoundaryAction = 'off' | 'flag' | 'redact' | 'block';

/** Action order for `tool_call` boundaries. */
export type ToolCallBoundaryAction = 'off' | 'flag' | 'block_secrets' | 'redact' | 'block';

/** Action order for `memory_write` boundaries. */
export type MemoryWriteBoundaryAction = 'off' | 'flag' | 'redact' | 'verify_and_redact' | 'block';

/** Parsed `boundaries` section from `GUARDS.md`. */
export interface GuardsBoundariesPolicy {
  input: TextBoundaryAction;
  toolCall: ToolCallBoundaryAction;
  toolOutput: TextBoundaryAction;
  streamOutput: TextBoundaryAction;
  memoryWrite: MemoryWriteBoundaryAction;
}

/** Parsed `pii_redaction` section from `GUARDS.md`. */
export interface GuardsPiiPolicy {
  enabled: boolean;
  presets: StandalonePiiPreset[];
  categories?: StandalonePiiCategory[];
  style: StandaloneRedactionStyle;
  codeDiffImmunity: boolean;
  holdbackChars: number;
  maxTokenChars: number;
  maxBlockChars: number;
  vaultEnabled: boolean;
  /** Per-tool argument key allowlist (`{ 'billing.lookup': ['email'] }`); empty `{}` denies all. */
  vaultAllowTools: Record<string, string[]>;
  denyPaths: string[];
  allowlist: string[];
  denylist: string[];
}

/** Parsed `premise_guard` section from `GUARDS.md`. */
export interface GuardsPremisePolicy {
  enabled: boolean;
  cueGate: boolean;
  minConfidence: number;
  revisions: 'allow' | 'deny';
  failOpen: boolean;
}

/** Complete normalized `GUARDS.md` policy object. */
export interface GuardsPolicy {
  guardsSpec: '1.0';
  issuer: string;
  standard: string;
  license: string;
  mode: GuardsPolicyMode;
  preset: GuardsPolicyPreset;
  allowSubdirRelax: boolean;
  boundaries: GuardsBoundariesPolicy;
  piiRedaction: GuardsPiiPolicy;
  premiseGuard: GuardsPremisePolicy;
}

/** Error thrown by {@link parseGuardsPolicy} on malformed frontmatter, duplicate keys, or unknown actions. */
export class GuardsPolicyParseError extends Error {
  public readonly line?: number;

  constructor(message: string, line?: number) {
    super(line !== undefined ? `GUARDS.md line ${line}: ${message}` : `GUARDS.md: ${message}`);
    this.name = 'GuardsPolicyParseError';
    this.line = line;
  }
}

const TEXT_BOUNDARY_RANK: Readonly<Record<TextBoundaryAction, number>> = Object.freeze({
  off: 0,
  flag: 1,
  redact: 2,
  block: 3,
});

const TOOL_CALL_BOUNDARY_RANK: Readonly<Record<ToolCallBoundaryAction, number>> = Object.freeze({
  off: 0,
  flag: 1,
  block_secrets: 2,
  redact: 3,
  block: 4,
});

const MEMORY_WRITE_BOUNDARY_RANK: Readonly<Record<MemoryWriteBoundaryAction, number>> = Object.freeze({
  off: 0,
  flag: 1,
  redact: 2,
  verify_and_redact: 3,
  block: 4,
});

const VALID_PRESETS: ReadonlySet<string> = new Set(['pii', 'financial', 'clinical', 'secrets']);
const VALID_CATEGORIES: ReadonlySet<string> = new Set([
  ...ALL_STANDALONE_PII_CATEGORIES,
  'CUSTOM_DENYLIST',
]);
const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor']);
const VALID_STYLES: ReadonlySet<string> = new Set([
  'placeholder',
  'indexed-placeholder',
  'mask',
  'hash',
  'category-tag',
]);
const VALID_PREMISE_KEYS: ReadonlySet<string> = new Set([
  'enabled',
  'cue_gate',
  'min_confidence',
  'revisions',
  'fail_open',
]);

/** Default strict `GUARDS.md` policy (`coding-agent` profile, `enforce` mode, deny-all vault). */
export function createDefaultGuardsPolicy(): GuardsPolicy {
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

function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inDouble && ch === '\\' && i + 1 < raw.length) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function parseScalar(raw: string, lineNum: number): string | number | boolean | string[] {
  const cleaned = stripInlineComment(raw);
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    const inner = cleaned.slice(1, -1).trim();
    if (!inner) return [];
    const items: string[] = [];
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
    if (current.trim().length > 0) {
      items.push(unquoteString(current.trim(), lineNum));
    }
    return items;
  }
  if (cleaned === 'true') return true;
  if (cleaned === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    const num = Number(cleaned);
    if (!Number.isFinite(num)) {
      throw new GuardsPolicyParseError(`Invalid finite number: ${cleaned}`, lineNum);
    }
    return num;
  }
  return unquoteString(cleaned, lineNum);
}

function unquoteString(val: string, lineNum: number): string {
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

function assertTextBoundary(val: unknown, key: string, lineNum: number): TextBoundaryAction {
  if (typeof val === 'string' && Object.prototype.hasOwnProperty.call(TEXT_BOUNDARY_RANK, val)) {
    return val as TextBoundaryAction;
  }
  throw new GuardsPolicyParseError(`Invalid ${key} boundary action "${String(val)}"`, lineNum);
}

function assertToolCallBoundary(val: unknown, lineNum: number): ToolCallBoundaryAction {
  if (typeof val === 'string' && Object.prototype.hasOwnProperty.call(TOOL_CALL_BOUNDARY_RANK, val)) {
    return val as ToolCallBoundaryAction;
  }
  throw new GuardsPolicyParseError(`Invalid tool_call boundary action "${String(val)}"`, lineNum);
}

function assertMemoryWriteBoundary(val: unknown, lineNum: number): MemoryWriteBoundaryAction {
  if (typeof val === 'string' && Object.prototype.hasOwnProperty.call(MEMORY_WRITE_BOUNDARY_RANK, val)) {
    return val as MemoryWriteBoundaryAction;
  }
  throw new GuardsPolicyParseError(`Invalid memory_write boundary action "${String(val)}"`, lineNum);
}

function expectBoolean(val: unknown, key: string, lineNum: number): boolean {
  if (typeof val !== 'boolean') {
    throw new GuardsPolicyParseError(`Expected boolean for ${key}`, lineNum);
  }
  return val;
}

function expectPositiveInt(val: unknown, key: string, lineNum: number): number {
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
    throw new GuardsPolicyParseError(`Expected positive integer for ${key}`, lineNum);
  }
  return val;
}

function expectStringArray(val: unknown, key: string, lineNum: number): string[] {
  if (!Array.isArray(val) || val.some((x) => typeof x !== 'string')) {
    throw new GuardsPolicyParseError(`Expected string array for ${key}`, lineNum);
  }
  return val as string[];
}

/**
 * Parse a `GUARDS.md` document's YAML frontmatter into a validated {@link GuardsPolicy}.
 *
 * Supported subset: top-level `---` delimiters, 2-space nested maps (up to 3 levels for
 * `vault_allow_tools`), scalars (`string`, `boolean`, `number`), inline arrays (`["a", "b"]`),
 * block string lists (`- item`), and `#` comments. Rejects duplicate keys, unknown actions,
 * and unsupported `guards_spec` versions.
 */
export function parseGuardsPolicy(markdown: string): GuardsPolicy {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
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

  const root: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const seenAtPath = new Set<string>();
  let currentSection: string | null = null;
  let currentSubMap: string | null = null;
  let currentListTarget: { parent: Record<string, unknown>; key: string } | null = null;

  for (let i = 1; i < endIdx; i += 1) {
    const lineNum = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent % 2 !== 0) {
      throw new GuardsPolicyParseError('Indentation must use multiples of 2 spaces', lineNum);
    }

    // Block list item (`- value`)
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
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new GuardsPolicyParseError(`Forbidden key "${key}"`, lineNum);
    }
    const rest = stripInlineComment(trimmed.slice(colonIdx + 1));

    if (indent === 0) {
      currentSection = null;
      currentSubMap = null;
      if (seenAtPath.has(key)) {
        throw new GuardsPolicyParseError(`Duplicate key "${key}"`, lineNum);
      }
      seenAtPath.add(key);
      if (!rest) {
        const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        root[key] = obj;
        currentSection = key;
      } else {
        root[key] = parseScalar(rest, lineNum);
      }
    } else if (indent === 2) {
      if (!currentSection) {
        throw new GuardsPolicyParseError(`Indented key "${key}" has no parent section`, lineNum);
      }
      currentSubMap = null;
      const parentObj = root[currentSection] as Record<string, unknown>;
      const pathKey = `${currentSection}.${key}`;
      if (seenAtPath.has(pathKey)) {
        throw new GuardsPolicyParseError(`Duplicate key "${pathKey}"`, lineNum);
      }
      seenAtPath.add(pathKey);
      if (!rest) {
        if (key === 'vault_allow_tools') {
          const mapObj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
          parentObj[key] = mapObj;
          currentSubMap = key;
        } else {
          const list: string[] = [];
          parentObj[key] = list;
          currentListTarget = { parent: parentObj, key };
        }
      } else if (rest === '{}') {
        parentObj[key] = Object.create(null) as Record<string, unknown>;
      } else {
        parentObj[key] = parseScalar(rest, lineNum);
      }
    } else if (indent === 4) {
      if (!currentSection || !currentSubMap) {
        throw new GuardsPolicyParseError(`Deeply indented key "${key}" has no nested map parent`, lineNum);
      }
      const sectionObj = root[currentSection] as Record<string, unknown>;
      const subObj = sectionObj[currentSubMap] as Record<string, unknown>;
      const toolKey = unquoteString(key, lineNum);
      if (FORBIDDEN_PROTO_KEYS.has(toolKey)) {
        throw new GuardsPolicyParseError(`Forbidden tool key "${toolKey}"`, lineNum);
      }
      const pathKey = `${currentSection}.${currentSubMap}.${toolKey}`;
      if (seenAtPath.has(pathKey)) {
        throw new GuardsPolicyParseError(`Duplicate key "${pathKey}"`, lineNum);
      }
      seenAtPath.add(pathKey);
      if (!rest) {
        const list: string[] = [];
        subObj[toolKey] = list;
        currentListTarget = { parent: subObj, key: toolKey };
      } else {
        subObj[toolKey] = parseScalar(rest, lineNum);
      }
    } else {
      throw new GuardsPolicyParseError('Maximum nesting depth (4 spaces) exceeded', lineNum);
    }
  }

  const policy = createDefaultGuardsPolicy();

  if (root.guards_spec !== undefined) {
    if (String(root.guards_spec) !== '1.0') {
      throw new GuardsPolicyParseError(`Unsupported guards_spec version "${String(root.guards_spec)}" (expected "1.0")`);
    }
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
    if (
      root.preset !== 'coding-agent' &&
      root.preset !== 'support-vault' &&
      root.preset !== 'clinical-building-block' &&
      root.preset !== 'custom'
    ) {
      throw new GuardsPolicyParseError(`Invalid preset "${String(root.preset)}"`);
    }
    policy.preset = root.preset;
  }
  if (root.allow_subdir_relax !== undefined) {
    policy.allowSubdirRelax = expectBoolean(root.allow_subdir_relax, 'allow_subdir_relax', 1);
  }

  if (root.boundaries && typeof root.boundaries === 'object' && !Array.isArray(root.boundaries)) {
    const b = root.boundaries as Record<string, unknown>;
    if (b.input !== undefined) policy.boundaries.input = assertTextBoundary(b.input, 'boundaries.input', 1);
    if (b.tool_call !== undefined) policy.boundaries.toolCall = assertToolCallBoundary(b.tool_call, 1);
    if (b.tool_output !== undefined) policy.boundaries.toolOutput = assertTextBoundary(b.tool_output, 'boundaries.tool_output', 1);
    if (b.stream_output !== undefined) policy.boundaries.streamOutput = assertTextBoundary(b.stream_output, 'boundaries.stream_output', 1);
    if (b.memory_write !== undefined) policy.boundaries.memoryWrite = assertMemoryWriteBoundary(b.memory_write, 1);
  }

  if (root.pii_redaction && typeof root.pii_redaction === 'object' && !Array.isArray(root.pii_redaction)) {
    const p = root.pii_redaction as Record<string, unknown>;
    if (p.enabled !== undefined) policy.piiRedaction.enabled = expectBoolean(p.enabled, 'pii_redaction.enabled', 1);
    if (p.presets !== undefined) {
      const list = expectStringArray(p.presets, 'pii_redaction.presets', 1);
      for (const item of list) {
        if (!VALID_PRESETS.has(item)) {
          throw new GuardsPolicyParseError(`Unknown PII preset "${item}"`);
        }
      }
      policy.piiRedaction.presets = list as StandalonePiiPreset[];
    }
    if (p.categories !== undefined) {
      const list = expectStringArray(p.categories, 'pii_redaction.categories', 1);
      for (const item of list) {
        if (!VALID_CATEGORIES.has(item)) {
          throw new GuardsPolicyParseError(`Unknown PII category "${item}"`);
        }
      }
      policy.piiRedaction.categories = list as StandalonePiiCategory[];
    }
    if (p.style !== undefined) {
      if (typeof p.style !== 'string' || !VALID_STYLES.has(p.style)) {
        throw new GuardsPolicyParseError(`Unknown redaction style "${String(p.style)}"`);
      }
      policy.piiRedaction.style = p.style as StandaloneRedactionStyle;
    }
    if (p.code_diff_immunity !== undefined) {
      policy.piiRedaction.codeDiffImmunity = expectBoolean(p.code_diff_immunity, 'pii_redaction.code_diff_immunity', 1);
    }
    if (p.holdback_chars !== undefined) {
      policy.piiRedaction.holdbackChars = expectPositiveInt(p.holdback_chars, 'pii_redaction.holdback_chars', 1);
    }
    if (p.max_token_chars !== undefined) {
      policy.piiRedaction.maxTokenChars = expectPositiveInt(p.max_token_chars, 'pii_redaction.max_token_chars', 1);
    }
    if (p.max_block_chars !== undefined) {
      policy.piiRedaction.maxBlockChars = expectPositiveInt(p.max_block_chars, 'pii_redaction.max_block_chars', 1);
    }
    if (p.vault_enabled !== undefined) {
      policy.piiRedaction.vaultEnabled = expectBoolean(p.vault_enabled, 'pii_redaction.vault_enabled', 1);
    }
    if (p.vault_allow_tools !== undefined) {
      if (Array.isArray(p.vault_allow_tools)) {
        if (p.vault_allow_tools.length > 0) {
          throw new GuardsPolicyParseError(
            'pii_redaction.vault_allow_tools must map tool names to explicit argument-key arrays (not a bare string list)',
          );
        }
        policy.piiRedaction.vaultAllowTools = {};
      } else if (typeof p.vault_allow_tools === 'object' && p.vault_allow_tools !== null) {
        const allowMap: Record<string, string[]> = {};
        for (const [toolName, keysVal] of Object.entries(p.vault_allow_tools as Record<string, unknown>)) {
          allowMap[toolName] = expectStringArray(keysVal, `pii_redaction.vault_allow_tools.${toolName}`, 1);
        }
        policy.piiRedaction.vaultAllowTools = allowMap;
      } else {
        throw new GuardsPolicyParseError('Invalid pii_redaction.vault_allow_tools map');
      }
    }
    if (p.deny_paths !== undefined) {
      policy.piiRedaction.denyPaths = expectStringArray(p.deny_paths, 'pii_redaction.deny_paths', 1);
    }
    if (p.allowlist !== undefined) {
      policy.piiRedaction.allowlist = expectStringArray(p.allowlist, 'pii_redaction.allowlist', 1);
    }
    if (p.denylist !== undefined) {
      policy.piiRedaction.denylist = expectStringArray(p.denylist, 'pii_redaction.denylist', 1);
    }
  }

  if (root.premise_guard !== undefined && root.anti_gaslighting !== undefined) {
    throw new GuardsPolicyParseError(
      'Cannot declare both "premise_guard" and "anti_gaslighting" in the same GUARDS.md',
    );
  }

  const rawPremise = root.premise_guard !== undefined ? root.premise_guard : root.anti_gaslighting;
  const premiseSectionName = root.anti_gaslighting !== undefined ? 'anti_gaslighting' : 'premise_guard';
  if (rawPremise !== undefined) {
    if (!rawPremise || typeof rawPremise !== 'object' || Array.isArray(rawPremise)) {
      throw new GuardsPolicyParseError(`Invalid ${premiseSectionName} block`);
    }
    const pg = rawPremise as Record<string, unknown>;
    for (const key of Object.keys(pg)) {
      if (!VALID_PREMISE_KEYS.has(key)) {
        throw new GuardsPolicyParseError(`Unknown ${premiseSectionName} key "${key}"`);
      }
    }
    if (pg.enabled !== undefined) {
      policy.premiseGuard.enabled = expectBoolean(pg.enabled, `${premiseSectionName}.enabled`, 1);
    }
    if (pg.cue_gate !== undefined) {
      policy.premiseGuard.cueGate = expectBoolean(pg.cue_gate, `${premiseSectionName}.cue_gate`, 1);
    }
    if (pg.min_confidence !== undefined) {
      if (typeof pg.min_confidence !== 'number' || pg.min_confidence < 0 || pg.min_confidence > 1) {
        throw new GuardsPolicyParseError(`${premiseSectionName}.min_confidence must be in [0, 1]`);
      }
      policy.premiseGuard.minConfidence = pg.min_confidence;
    }
    if (pg.revisions !== undefined) {
      if (pg.revisions !== 'allow' && pg.revisions !== 'deny') {
        throw new GuardsPolicyParseError(`Invalid ${premiseSectionName}.revisions "${String(pg.revisions)}"`);
      }
      policy.premiseGuard.revisions = pg.revisions;
    }
    if (pg.fail_open !== undefined) {
      policy.premiseGuard.failOpen = expectBoolean(pg.fail_open, `${premiseSectionName}.fail_open`, 1);
    }
  }

  return policy;
}

/**
 * Fail-closed wrapper around {@link parseGuardsPolicy}: returns the strict default (or `fallback`)
 * policy alongside the error message when frontmatter is malformed.
 */
export function parseGuardsPolicySafe(
  markdown: string,
  fallback?: GuardsPolicy,
): { ok: true; policy: GuardsPolicy } | { ok: false; policy: GuardsPolicy; error: string } {
  try {
    return { ok: true, policy: parseGuardsPolicy(markdown) };
  } catch (err) {
    return {
      ok: false,
      policy: fallback ?? createDefaultGuardsPolicy(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function stricterTextBoundary(a: TextBoundaryAction, b: TextBoundaryAction): TextBoundaryAction {
  return TEXT_BOUNDARY_RANK[a] >= TEXT_BOUNDARY_RANK[b] ? a : b;
}

function stricterToolCallBoundary(a: ToolCallBoundaryAction, b: ToolCallBoundaryAction): ToolCallBoundaryAction {
  return TOOL_CALL_BOUNDARY_RANK[a] >= TOOL_CALL_BOUNDARY_RANK[b] ? a : b;
}

function stricterMemoryWriteBoundary(a: MemoryWriteBoundaryAction, b: MemoryWriteBoundaryAction): MemoryWriteBoundaryAction {
  return MEMORY_WRITE_BOUNDARY_RANK[a] >= MEMORY_WRITE_BOUNDARY_RANK[b] ? a : b;
}

function unionStrings<T extends string>(a: readonly T[], b: readonly T[]): T[] {
  return Array.from(new Set([...a, ...b]));
}

function expandEffectiveCategories(piiPolicy: GuardsPiiPolicy): StandalonePiiCategory[] {
  if (piiPolicy.categories !== undefined) {
    return Array.from(new Set(piiPolicy.categories));
  }
  const out = new Set<StandalonePiiCategory>();
  for (const preset of piiPolicy.presets) {
    if (preset === 'secrets') for (const c of SECRET_PII_CATEGORIES) out.add(c);
    if (preset === 'financial') for (const c of FINANCIAL_PII_CATEGORIES) out.add(c);
    if (preset === 'clinical') for (const c of CLINICAL_PII_CATEGORIES) out.add(c);
    if (preset === 'pii') for (const c of PERSONAL_PII_CATEGORIES) out.add(c);
  }
  return Array.from(out);
}

function intersectVaultAllowTools(
  parentMap: Readonly<Record<string, readonly string[]>>,
  childMap: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
  // Empty parent map means deny-all and stays deny-all (P1-1)
  const out: Record<string, string[]> = {};
  for (const [toolName, parentKeys] of Object.entries(parentMap)) {
    if (!Object.prototype.hasOwnProperty.call(childMap, toolName)) continue;
    const childKeySet = new Set(childMap[toolName]);
    const intersected = parentKeys.filter((k) => childKeySet.has(k));
    if (intersected.length > 0) {
      out[toolName] = intersected;
    }
  }
  return out;
}

/**
 * Merge a root/parent `GUARDS.md` policy with a subdirectory child policy.
 *
 * Enforces monotonic tightening across every field unless `parent.allowSubdirRelax === true`.
 * `allowSubdirRelax` itself is merged as `parent.allowSubdirRelax && child.allowSubdirRelax`
 * so a child can never grant relaxation privileges to grandchildren (P0-6).
 */
export function mergeGuardsPolicies(parent: GuardsPolicy, child: GuardsPolicy): GuardsPolicy {
  const allowRelax = Boolean(parent.allowSubdirRelax && child.allowSubdirRelax);
  if (parent.allowSubdirRelax) {
    return {
      ...child,
      allowSubdirRelax: allowRelax,
    };
  }

  const parentAllowSet = new Set(parent.piiRedaction.allowlist);
  const mergedAllowlist = child.piiRedaction.allowlist.filter((entry) => parentAllowSet.has(entry));

  return {
    guardsSpec: '1.0',
    issuer: parent.issuer,
    standard: parent.standard,
    license: parent.license,
    mode: parent.mode === 'enforce' || child.mode === 'enforce' ? 'enforce' : 'dry-run',
    preset: child.preset === 'custom' ? 'custom' : parent.preset,
    allowSubdirRelax: false,
    boundaries: {
      input: stricterTextBoundary(parent.boundaries.input, child.boundaries.input),
      toolCall: stricterToolCallBoundary(parent.boundaries.toolCall, child.boundaries.toolCall),
      toolOutput: stricterTextBoundary(parent.boundaries.toolOutput, child.boundaries.toolOutput),
      streamOutput: stricterTextBoundary(parent.boundaries.streamOutput, child.boundaries.streamOutput),
      memoryWrite: stricterMemoryWriteBoundary(parent.boundaries.memoryWrite, child.boundaries.memoryWrite),
    },
    piiRedaction: {
      enabled: parent.piiRedaction.enabled || child.piiRedaction.enabled,
      presets: unionStrings(parent.piiRedaction.presets, child.piiRedaction.presets),
      ...(parent.piiRedaction.categories || child.piiRedaction.categories
        ? {
            categories: unionStrings(
              expandEffectiveCategories(parent.piiRedaction),
              expandEffectiveCategories(child.piiRedaction),
            ),
          }
        : {}),
      style: parent.piiRedaction.style,
      codeDiffImmunity: parent.piiRedaction.codeDiffImmunity && child.piiRedaction.codeDiffImmunity,
      holdbackChars: Math.max(parent.piiRedaction.holdbackChars, child.piiRedaction.holdbackChars),
      maxTokenChars: Math.max(parent.piiRedaction.maxTokenChars, child.piiRedaction.maxTokenChars),
      maxBlockChars: Math.max(parent.piiRedaction.maxBlockChars, child.piiRedaction.maxBlockChars),
      vaultEnabled: parent.piiRedaction.vaultEnabled && child.piiRedaction.vaultEnabled,
      vaultAllowTools: intersectVaultAllowTools(
        parent.piiRedaction.vaultAllowTools,
        child.piiRedaction.vaultAllowTools,
      ),
      denyPaths: unionStrings(parent.piiRedaction.denyPaths, child.piiRedaction.denyPaths),
      allowlist: mergedAllowlist,
      denylist: unionStrings(parent.piiRedaction.denylist, child.piiRedaction.denylist),
    },
    premiseGuard: {
      enabled: parent.premiseGuard.enabled || child.premiseGuard.enabled,
      cueGate: parent.premiseGuard.cueGate && child.premiseGuard.cueGate,
      minConfidence: Math.min(parent.premiseGuard.minConfidence, child.premiseGuard.minConfidence),
      revisions: parent.premiseGuard.revisions === 'deny' || child.premiseGuard.revisions === 'deny'
        ? 'deny'
        : 'allow',
      failOpen: parent.premiseGuard.failOpen && child.premiseGuard.failOpen,
    },
  };
}
