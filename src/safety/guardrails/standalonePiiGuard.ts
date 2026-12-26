/**
 * @module guardrails/standalonePiiGuard
 *
 * Framework-agnostic, zero-dependency Tier-0 deterministic PII, PHI, financial,
 * and coding-agent secret redaction with optional scoped reversible vaulting.
 *
 * Runs identically in Node 22+, Edge runtimes, and browsers without importing
 * Node-only modules or loading NER weights. One unified recognizer registry
 * drives both `scan()` and `redact()` so detection and redaction never drift.
 */

import {
  GuardrailAction,
  type GuardrailEvaluationResult,
  type GuardrailInputPayload,
  type GuardrailOutputPayload,
  type IGuardrailService,
} from './IGuardrailService';
import { AgentOSResponseChunkType } from '../../api/types/AgentOSResponse';
import { StreamGuardBlockedError, StreamingPiiRedactor, type StreamGuardOptions } from './guardStream';

/** Built-in preset bundles for {@link createPiiGuard} and {@link redactPii}. */
export type StandalonePiiPreset = 'pii' | 'financial' | 'clinical' | 'secrets';

/** Canonical deterministic Tier-0 categories recognized by {@link createPiiGuard}. */
export type StandalonePiiCategory =
  // Coding-agent & cloud secrets (non-vaultable by construction)
  | 'PEM_PRIVATE_KEY'
  | 'OPENAI_KEY'
  | 'ANTHROPIC_KEY'
  | 'GITHUB_PAT'
  | 'AWS_KEY'
  | 'GCP_API_KEY'
  | 'STRIPE_KEY'
  | 'SLACK_TOKEN'
  | 'JWT_BEARER'
  | 'DATABASE_URI'
  | 'NPM_TOKEN'
  | 'SENDGRID_KEY'
  | 'HUGGINGFACE_TOKEN'
  | 'DOCKER_PAT'
  | 'DIGITALOCEAN_TOKEN'
  | 'TWILIO_KEY'
  | 'ENV_SECRET_ASSIGNMENT'
  | 'API_KEY'
  // Financial identifiers
  | 'CREDIT_CARD'
  | 'IBAN'
  | 'ROUTING_NUMBER'
  | 'TIN_EIN'
  // Clinical identifiers (HIPAA Safe Harbor text-extractable subset)
  | 'NPI'
  | 'MRN'
  // Structured PII & contact identifiers
  | 'SSN'
  | 'EMAIL'
  | 'PHONE'
  | 'IP_ADDRESS'
  | 'MAC_ADDRESS'
  | 'DATE_OF_BIRTH'
  | 'PASSPORT'
  | 'DRIVERS_LICENSE'
  | 'STREET_ADDRESS'
  | 'SOCIAL_HANDLE'
  | 'CRYPTO_ADDRESS'
  // Caller-configured denylist rules
  | 'CUSTOM_DENYLIST';

/** Secret categories that are strictly non-vaultable by construction. */
export const SECRET_PII_CATEGORIES: readonly StandalonePiiCategory[] = Object.freeze([
  'PEM_PRIVATE_KEY',
  'OPENAI_KEY',
  'ANTHROPIC_KEY',
  'GITHUB_PAT',
  'AWS_KEY',
  'GCP_API_KEY',
  'STRIPE_KEY',
  'SLACK_TOKEN',
  'JWT_BEARER',
  'DATABASE_URI',
  'NPM_TOKEN',
  'SENDGRID_KEY',
  'HUGGINGFACE_TOKEN',
  'DOCKER_PAT',
  'DIGITALOCEAN_TOKEN',
  'TWILIO_KEY',
  'ENV_SECRET_ASSIGNMENT',
  'API_KEY',
]);

/** Financial categories covered by deterministic checksum/cue recognizers. */
export const FINANCIAL_PII_CATEGORIES: readonly StandalonePiiCategory[] = Object.freeze([
  'CREDIT_CARD',
  'IBAN',
  'ROUTING_NUMBER',
  'TIN_EIN',
]);

/** Clinical categories covered by deterministic checksum/cue recognizers. */
export const CLINICAL_PII_CATEGORIES: readonly StandalonePiiCategory[] = Object.freeze([
  'NPI',
  'MRN',
]);

/** Structured personal & contact categories covered by Tier-0 recognizers. */
export const PERSONAL_PII_CATEGORIES: readonly StandalonePiiCategory[] = Object.freeze([
  'SSN',
  'EMAIL',
  'PHONE',
  'IP_ADDRESS',
  'MAC_ADDRESS',
  'DATE_OF_BIRTH',
  'PASSPORT',
  'DRIVERS_LICENSE',
  'STREET_ADDRESS',
  'SOCIAL_HANDLE',
  'CRYPTO_ADDRESS',
]);

/** All built-in deterministic Tier-0 categories. */
export const ALL_STANDALONE_PII_CATEGORIES: readonly StandalonePiiCategory[] = Object.freeze([
  ...SECRET_PII_CATEGORIES,
  ...FINANCIAL_PII_CATEGORIES,
  ...CLINICAL_PII_CATEGORIES,
  ...PERSONAL_PII_CATEGORIES,
]);

const SECRET_CATEGORY_SET: ReadonlySet<StandalonePiiCategory> = new Set(SECRET_PII_CATEGORIES);

/** Returns `true` when `category` represents a credential or secret (never stored in reversible vaults). */
export function isSecretPiiCategory(category: StandalonePiiCategory): boolean {
  return SECRET_CATEGORY_SET.has(category);
}

/** Replacement formatting style applied by {@link createPiiGuard} and {@link redactPii}. */
export type StandaloneRedactionStyle =
  | 'placeholder'
  | 'indexed-placeholder'
  | 'mask'
  | 'hash'
  | 'category-tag';

/** Single non-overlapping span matched by the Tier-0 recognizer registry. */
export interface StandalonePiiMatch {
  category: StandalonePiiCategory;
  start: number;
  end: number;
  /** Matched raw substring. Keep out of external logs and telemetry. */
  value: string;
  confidence: number;
  isSecret: boolean;
  ruleId: string;
}

/** Non-sensitive audit receipt safe for structured logs and OpenTelemetry events (contains zero raw PII). */
export interface StandalonePiiAuditReceipt {
  totalMatches: number;
  secretCount: number;
  piiCount: number;
  countsByCategory: Partial<Record<StandalonePiiCategory, number>>;
  ruleIds: string[];
  processingMs: number;
  tier: 'tier0-deterministic';
  mode: 'enforce' | 'dry-run';
}

/** Byte/code-unit span exempt from PII/generic-secret scanning under `codeDiffImmunity`. */
export interface ImmuneSpan {
  start: number;
  end: number;
  kind: 'uuid' | 'git-diff' | 'sri-hash' | 'hex-digest' | 'semver' | 'doc-ip' | 'synthetic-placeholder';
}

/** Result of scanning text without mutating it. */
export interface StandalonePiiScanResult {
  matches: StandalonePiiMatch[];
  immuneSpans: ImmuneSpan[];
  receipt: StandalonePiiAuditReceipt;
}

/** Result of redacting text through {@link PiiGuard.redact} or {@link redactPii}. */
export interface StandalonePiiRedactResult {
  text: string;
  changed: boolean;
  matches: StandalonePiiMatch[];
  receipt: StandalonePiiAuditReceipt;
}

/** Options configuring the optional per-session {@link ReversiblePiiVault}. */
export interface ReversibleVaultOptions {
  /** Enable reversible tokenization for non-secret PII categories. Default `false`. */
  enabled?: boolean;
  /**
   * Required per-tool argument dot-path allowlist permitting restoration.
   * Example: `{ 'billing.lookupCustomer': ['email', 'customer.phone'] }`.
   * An empty object denies all tool restoration (default-deny).
   */
  allowToolKeys?: Readonly<Record<string, readonly string[]>>;
  /** Maximum distinct PII entries retained in this session vault. Default `256`. */
  maxEntries?: number;
  /** Optional TTL in milliseconds after which vault entries expire automatically. */
  ttlMs?: number;
  /** Explicit session nonce override (4-12 hex chars); generated randomly per vault when omitted. */
  sessionNonce?: string;
}

/** Result returned by {@link ReversiblePiiVault.restoreForAuthorizedTool}. */
export interface VaultRestoreResult<T> {
  args: T;
  restoredCount: number;
  blocked: boolean;
  reasonCode?: 'VAULT_TOOL_UNAUTHORIZED' | 'VAULT_EXPIRED' | 'VAULT_SUBSTRING_INTERPOLATION_BLOCKED';
  blockedPaths: string[];
}

/** Configuration options for {@link createPiiGuard} and {@link redactPii}. */
export interface StandalonePiiGuardOptions {
  /** Preset groups to activate. Defaults to `['pii', 'financial', 'clinical', 'secrets']`. */
  presets?: readonly StandalonePiiPreset[];
  /** Explicit category list overriding `presets` when supplied. */
  categories?: readonly StandalonePiiCategory[];
  /** Categories to exclude from active presets. */
  excludeCategories?: readonly StandalonePiiCategory[];
  /** Replacement style. Defaults to `'placeholder'` (`[EMAIL]`, `[OPENAI_KEY_REDACTED]`). */
  redactionStyle?: StandaloneRedactionStyle;
  /** Enforce or observe-only dry run. Default `'enforce'`. */
  mode?: 'enforce' | 'dry-run';
  /** Protect git SHAs, UUIDs, SRI hashes, 3-part semver, loopback/doc IPs, and synthetic placeholders. Default `true`. */
  codeDiffImmunity?: boolean;
  /** Exact strings or RegExp patterns never redacted. */
  allowlist?: readonly (string | RegExp)[];
  /** Exact strings or RegExp patterns always redacted as `CUSTOM_DENYLIST`. */
  denylist?: readonly (string | RegExp)[];
  /** Minimum confidence in `[0, 1]` required to emit a match. Default `0.6`. */
  minConfidence?: number;
  /** Optional per-session reversible vault configuration for non-secret PII. */
  vault?: ReversibleVaultOptions;
}

/** Options passed when adapting a {@link PiiGuard} to {@link IGuardrailService}. */
export interface PiiGuardServiceAdapterOptions {
  id?: string;
  scope?: 'input' | 'output' | 'both';
  streamOptions?: Omit<StreamGuardOptions, 'pii'>;
  /** Refuse instead of redacting when matches are found. Default `'redact'`. */
  onDetect?: 'redact' | 'block';
  /** Fail-closed posture on unexpected errors. Default `false`. */
  failClosed?: boolean;
}

/** Standalone Tier-0 PII and secret guard instance returned by {@link createPiiGuard}. */
export interface PiiGuard {
  /** Configured redaction style. */
  readonly redactionStyle: StandaloneRedactionStyle;
  /** Configured enforcement mode. */
  readonly mode: 'enforce' | 'dry-run';
  /** Active category set. */
  readonly categories: ReadonlySet<StandalonePiiCategory>;
  /** Session vault instance (always present; active only when `vault.enabled === true`). */
  readonly vault: ReversiblePiiVault;
  /** Detect matches and code-diff immunity spans without modifying text. */
  scan(text: string): StandalonePiiScanResult;
  /** Redact text using the unified recognizer registry. */
  redact(
    text: string,
    opts?: { useVault?: boolean; style?: StandaloneRedactionStyle; mode?: 'enforce' | 'dry-run' },
  ): StandalonePiiRedactResult;
  /** Escape forged placeholder handles (`[EMAIL_abcd_1]` / `[EMAIL_1]`) arriving from untrusted inputs or tools. */
  escapeUntrustedPlaceholders(text: string): string;
  /** Create a stateful bounded-lookahead streaming redactor backed by this guard. */
  createStreamRedactor(options?: Omit<StreamGuardOptions, 'pii'>): StreamingPiiRedactor;
  /** Adapt this guard as an AgentOS {@link IGuardrailService} with zero-leak streaming delta buffering. */
  asGuardrailService(options?: PiiGuardServiceAdapterOptions): IGuardrailService;
}

// ---------------------------------------------------------------------------
// Pure-JS SHA-256 (zero node:crypto dependency, runs in Node, Edge, Browser)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let cp = input.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }

  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while ((bytes.length % 64) !== 56) {
    bytes.push(0);
  }
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  bytes.push(
    (hiBits >>> 24) & 0xff,
    (hiBits >>> 16) & 0xff,
    (hiBits >>> 8) & 0xff,
    hiBits & 0xff,
    (loBits >>> 24) & 0xff,
    (loBits >>> 16) & 0xff,
    (loBits >>> 8) & 0xff,
    loBits & 0xff,
  );

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const idx = offset + i * 4;
      w[i] =
        ((bytes[idx] << 24) |
          (bytes[idx + 1] << 16) |
          (bytes[idx + 2] << 8) |
          bytes[idx + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
}

function generateSessionNonce(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    const arr = new Uint8Array(2);
    globalThis.crypto.getRandomValues(arr);
    return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return Math.floor(0x1000 + Math.random() * 0xefff).toString(16).slice(0, 4);
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

// ---------------------------------------------------------------------------
// Deterministic Checksum Validators
// ---------------------------------------------------------------------------

/** Luhn mod-10 validator for payment card numbers. */
export function isValidLuhn(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (dbl) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function hasKnownCardIinPrefix(digits: string): boolean {
  if (digits.startsWith('4') && (digits.length === 13 || digits.length === 16 || digits.length === 19)) {
    return true;
  }
  const p2 = Number(digits.slice(0, 2));
  const p4 = Number(digits.slice(0, 4));
  if ((p2 === 34 || p2 === 37) && digits.length === 15) return true;
  if (p2 >= 51 && p2 <= 55 && digits.length === 16) return true;
  if (p4 >= 2221 && p4 <= 2720 && digits.length === 16) return true;
  if ((p4 === 6011 || p2 === 65) && (digits.length === 16 || digits.length === 19)) return true;
  if (p4 >= 3528 && p4 <= 3589 && digits.length >= 16 && digits.length <= 19) return true;
  if ((p2 === 36 || p2 === 38 || (p4 >= 3000 && p4 <= 3059)) && digits.length >= 14 && digits.length <= 16) {
    return true;
  }
  return false;
}

/** Federal Reserve ABA routing transit number `[3, 7, 1]` mod-10 checksum. */
export function isValidAbaRoutingNumber(digits: string): boolean {
  if (!/^\d{9}$/.test(digits)) return false;
  const prefix = Number(digits.slice(0, 2));
  const validPrefix =
    (prefix >= 1 && prefix <= 12) ||
    (prefix >= 21 && prefix <= 32) ||
    (prefix >= 61 && prefix <= 72) ||
    prefix === 80;
  if (!validPrefix) return false;
  let sum = 0;
  const weights = [3, 7, 1];
  for (let i = 0; i < 9; i += 1) {
    sum += (digits.charCodeAt(i) - 48) * weights[i % 3];
  }
  return sum % 10 === 0;
}

/** CMS National Provider Identifier (NPI) `80840`-prefixed Luhn-10 validator. */
export function isValidNpi(digits: string): boolean {
  if (!/^[12]\d{9}$/.test(digits)) return false;
  return isValidLuhn(`80840${digits}`);
}

const IBAN_LENGTHS: Readonly<Record<string, number>> = Object.freeze({
  AL: 28, AD: 24, AT: 20, AZ: 28, BH: 22, BE: 16, BA: 20, BR: 29, BG: 22, CR: 22,
  HR: 21, CY: 28, CZ: 24, DK: 18, DO: 28, EE: 20, FO: 18, FI: 18, FR: 27, GE: 22,
  DE: 22, GI: 23, GR: 27, GL: 18, GT: 28, HU: 28, IS: 26, IE: 22, IL: 23, IT: 27,
  JO: 30, KZ: 20, KW: 30, LV: 21, LB: 28, LI: 21, LT: 20, LU: 20, MT: 31, MR: 27,
  MU: 30, MC: 27, MD: 24, ME: 22, NL: 18, NO: 15, PK: 24, PS: 29, PL: 28, PT: 25,
  QA: 29, RO: 24, SM: 27, SA: 24, RS: 22, SK: 24, SI: 19, ES: 24, SE: 24, CH: 21,
  TN: 24, TR: 26, AE: 23, GB: 22, VG: 24,
});

/** ISO 13616 IBAN country length + mod-97 === 1 validator. */
export function isValidIban(raw: string): boolean {
  const clean = raw.replace(/\s+/g, '').toUpperCase();
  if (clean.length < 15 || clean.length > 34) return false;
  const cc = clean.slice(0, 2);
  const expected = Object.prototype.hasOwnProperty.call(IBAN_LENGTHS, cc) ? IBAN_LENGTHS[cc] : 0;
  if (!expected || clean.length !== expected) return false;
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(clean)) return false;
  const rearranged = clean.slice(4) + clean.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i += 1) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else {
      const val = code - 55;
      remainder = (remainder * 100 + val) % 97;
    }
  }
  return remainder === 1;
}

function isValidSsnParts(area: string, group: string, serial: string): boolean {
  const a = Number(area);
  const g = Number(group);
  const s = Number(serial);
  if (a === 0 || a === 666 || a >= 900) return false;
  if (g === 0 || s === 0) return false;
  return true;
}

const VALID_EIN_PREFIXES = new Set([
  '10', '12', '60', '67', '50', '53', '01', '02', '03', '04', '05', '06', '11', '13', '14',
  '16', '21', '22', '23', '25', '34', '51', '52', '54', '55', '56', '57', '58', '59', '65',
  '30', '32', '35', '36', '37', '38', '61', '15', '24', '40', '44', '94', '95', '80', '90',
  '33', '39', '41', '42', '43', '46', '48', '62', '63', '64', '66', '68', '71', '72', '73',
  '74', '75', '76', '77', '81', '82', '83', '84', '85', '86', '87', '88', '91', '92', '93',
  '98', '99', '20', '26', '27', '45', '46', '47', '81', '82', '83', '84', '85', '86', '87',
  '88', '92', '93',
]);

const DOC_STRIPE_EXAMPLE = ['sk', 'test', '4eC39HqLyjWDarjtT1zdp7dc'].join('_');
const DOC_AWS_EXAMPLE = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');

const SYNTHETIC_SECRET_PLACEHOLDER_RE = new RegExp(
  `^(?:your[_-]?api[_-]?key|your[_-]?secret|your[_-]?token|replace[_-]?me|example[_-]?token|changeme|placeholder|sk-test-example-0000|${DOC_STRIPE_EXAMPLE}|${DOC_AWS_EXAMPLE}|<[^>]{1,40}>|\\$\\{?[\\w.-]{1,64}\\}?|process\\.env\\.[\\w.]{1,64}|os\\.environ\\[[^\\]]{1,64}\\])$`,
  'i',
);

function isSyntheticSecretValue(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (SYNTHETIC_SECRET_PLACEHOLDER_RE.test(trimmed)) return true;
  if (/^(?:true|false|null|undefined|none|empty|default|localhost)$/i.test(trimmed)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Reversible Session Vault (non-secret PII only, nonced, tool-key allowlisted)
// ---------------------------------------------------------------------------

const UNTRUSTED_HANDLE_RE = /\[([A-Z][A-Z0-9_]{1,28})(?:_[0-9a-fA-F]{4,12})?_\d{1,5}\]/g;

/**
 * Per-session reversible PII vault.
 *
 * Security invariants:
 * - Secrets (`isSecretPiiCategory(cat) === true`) are strictly non-vaultable.
 * - Handles carry a per-session 4-hex nonce (`[EMAIL_a7f2_1]`) preventing cross-session collisions.
 * - Tool restoration is default-deny and requires explicit argument dot-path allowlists.
 * - Untrusted inputs/tool outputs/memories should pass through {@link escapeUntrustedPlaceholders}.
 */
export class ReversiblePiiVault {
  public readonly enabled: boolean;
  public readonly sessionNonce: string;
  private readonly maxEntries: number;
  private readonly ttlMs?: number;
  private readonly allowToolKeys: Readonly<Record<string, readonly string[]>>;
  private readonly createdAtMs: number;
  private readonly handleToValue = new Map<string, { value: string; category: StandalonePiiCategory }>();
  private readonly valueKeyToHandle = new Map<string, string>();
  private readonly categoryCounters = new Map<StandalonePiiCategory, number>();

  constructor(options?: ReversibleVaultOptions) {
    this.enabled = options?.enabled === true;
    this.sessionNonce =
      options?.sessionNonce && /^[0-9a-f]{4,12}$/i.test(options.sessionNonce)
        ? options.sessionNonce.toLowerCase()
        : generateSessionNonce();
    this.maxEntries = Math.max(1, options?.maxEntries ?? 256);
    this.ttlMs = options?.ttlMs;
    this.allowToolKeys = options?.allowToolKeys ? { ...options.allowToolKeys } : {};
    this.createdAtMs = Date.now();
  }

  /** Number of PII entries stored in this session vault. */
  public get size(): number {
    return this.handleToValue.size;
  }

  /** Returns `true` if `ttlMs` was configured and has elapsed. */
  public isExpired(): boolean {
    return typeof this.ttlMs === 'number' && this.ttlMs > 0 && Date.now() - this.createdAtMs > this.ttlMs;
  }

  /**
   * Tokenize a non-secret PII value into a session-nonced handle (`[EMAIL_a7f2_1]`).
   * Secrets are rejected by construction and return `[<CATEGORY>_REDACTED]`.
   */
  public tokenize(category: StandalonePiiCategory, value: string): string {
    if (isSecretPiiCategory(category)) {
      return `[${category}_REDACTED]`;
    }
    if (!this.enabled || this.isExpired()) {
      return `[${category}]`;
    }
    const key = `${category}\u0000${value}`;
    const existing = this.valueKeyToHandle.get(key);
    if (existing) return existing;
    if (this.handleToValue.size >= this.maxEntries) {
      return `[${category}]`;
    }
    const nextIdx = (this.categoryCounters.get(category) ?? 0) + 1;
    this.categoryCounters.set(category, nextIdx);
    const handle = `[${category}_${this.sessionNonce}_${nextIdx}]`;
    this.valueKeyToHandle.set(key, handle);
    this.handleToValue.set(handle, { value, category });
    return handle;
  }

  /**
   * Escape literal placeholder-shaped strings (`[EMAIL_a7f2_1]` or `[EMAIL_1]`) arriving
   * from untrusted external tool outputs, user text, or recalled memory so prompt injection
   * cannot forge or echo session vault handles.
   */
  public escapeUntrustedPlaceholders(text: string): string {
    if (!text) return text;
    return text.replace(UNTRUSTED_HANDLE_RE, (full) => `\\${full}`);
  }

  /**
   * Restore vaulted PII handles strictly inside explicitly allowlisted argument dot-paths
   * for an explicitly allowlisted tool name. Unlisted tools or paths are never restored.
   *
   * Matches allowlist paths structurally by segment (`['customer', 'email']` vs `['customer.email']`)
   * so literal top-level keys containing dots or brackets can never alias nested paths.
   */
  public restoreForAuthorizedTool<T>(toolName: string, args: T): VaultRestoreResult<T> {
    if (this.isExpired()) {
      this.clear();
      return {
        args,
        restoredCount: 0,
        blocked: true,
        reasonCode: 'VAULT_EXPIRED',
        blockedPaths: ['*'],
      };
    }

    const allowedPaths = Object.prototype.hasOwnProperty.call(this.allowToolKeys, toolName)
      ? this.allowToolKeys[toolName]
      : undefined;
    const allowedSegmentLists: Array<Array<string | number>> = (allowedPaths ?? []).map(parseAllowPathSegments);
    const blockedPaths: string[] = [];
    let interpolationBlocked = false;
    let restoredCount = 0;

    const isAllowedSegments = (segments: ReadonlyArray<string | number>): boolean => {
      if (!allowedPaths || allowedSegmentLists.length === 0) return false;
      for (let i = 0; i < allowedSegmentLists.length; i += 1) {
        const spec = allowedSegmentLists[i];
        if (spec.length !== segments.length) continue;
        let match = true;
        for (let j = 0; j < spec.length; j += 1) {
          if (spec[j] !== segments[j]) {
            match = false;
            break;
          }
        }
        if (match) return true;
      }
      return false;
    };

    const formatPath = (segments: ReadonlyArray<string | number>): string => {
      if (segments.length === 0) return '$';
      let out = '';
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i];
        if (typeof seg === 'number') out += `[${seg}]`;
        else out += out ? `.${seg}` : seg;
      }
      return out;
    };

    const visit = (node: unknown, segments: ReadonlyArray<string | number>): unknown => {
      if (typeof node === 'string') {
        const hasKnownHandle = this.containsVaultHandle(node);
        if (!hasKnownHandle) return node;
        if (!isAllowedSegments(segments)) {
          blockedPaths.push(formatPath(segments));
          return node;
        }
        // Reject substring interpolation (e.g. "attacker+[SSN_a7f2_1]@evil.com") by default
        const trimmed = node.trim();
        if (!this.handleToValue.has(trimmed)) {
          interpolationBlocked = true;
          blockedPaths.push(formatPath(segments));
          return node;
        }
        return this.replaceKnownHandles(node, () => {
          restoredCount += 1;
        });
      }
      if (Array.isArray(node)) {
        return node.map((item, idx) => visit(item, [...segments, idx]));
      }
      if (node && typeof node === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          out[k] = visit(v, [...segments, k]);
        }
        return out;
      }
      return node;
    };

    const restoredArgs = visit(args, []) as T;
    if (blockedPaths.length > 0) {
      return {
        args: restoredArgs,
        restoredCount,
        blocked: true,
        reasonCode: interpolationBlocked ? 'VAULT_SUBSTRING_INTERPOLATION_BLOCKED' : 'VAULT_TOOL_UNAUTHORIZED',
        blockedPaths,
      };
    }
    return {
      args: restoredArgs,
      restoredCount,
      blocked: false,
      blockedPaths: [],
    };
  }

  /** Clear all vaulted entries from memory without resetting counters (prevents handle reuse). */
  public clear(): void {
    this.handleToValue.clear();
    this.valueKeyToHandle.clear();
  }

  private containsVaultHandle(text: string): boolean {
    if (this.handleToValue.size === 0) return false;
    for (const handle of this.handleToValue.keys()) {
      if (text.indexOf(handle) !== -1) return true;
    }
    return false;
  }

  private replaceKnownHandles(text: string, onReplace: () => void): string {
    let out = text;
    for (const [handle, entry] of this.handleToValue.entries()) {
      if (out.indexOf(handle) !== -1) {
        out = out.split(handle).join(entry.value);
        onReplace();
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Code-Artifact Immunity Pre-Mask (Stage 2)
// ---------------------------------------------------------------------------

const IMMUNE_PATTERNS: ReadonlyArray<{ kind: ImmuneSpan['kind']; re: RegExp }> = [
  { kind: 'uuid', re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi },
  { kind: 'sri-hash', re: /\bsha(?:256|384|512)-[A-Za-z0-9+/]{43,88}={0,2}\b/g },
  { kind: 'git-diff', re: /\b(?:index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}(?: \d{6})?|commit [0-9a-f]{40})\b/gi },
  { kind: 'git-diff', re: /@@ -\d{1,7}(?:,\d{1,7})? \+\d{1,7}(?:,\d{1,7})? @@/g },
  // 3-part semver ONLY, never 4-octet dotted quads (preserves IPv4 like "8.8.8.8")
  { kind: 'semver', re: /(?<![.\d])(?:v|\^|~|@)?\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[A-Za-z0-9.-]{1,32})?(?![.\d])/g },
  // Standalone 40-char (SHA-1) or 64-char (SHA-256) lowercase hex commit/content hashes
  { kind: 'hex-digest', re: /(?<![0-9A-Za-z_=-])(?:[0-9a-f]{40}|[0-9a-f]{64})(?![0-9A-Za-z_=@.-])/g },
  // Loopback & RFC 5737 documentation IPv4/IPv6 ranges
  {
    kind: 'doc-ip',
    re: /\b(?:127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|0\.0\.0\.0|192\.0\.2\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|198\.51\.100\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|203\.0\.113\.(?:25[0-5]|2[0-4]\d|1?\d?\d))\b/g,
  },
  {
    kind: 'synthetic-placeholder',
    re: new RegExp(
      `\\b(?:YOUR_API_KEY|YOUR_SECRET_KEY|sk-test-example-0000|${DOC_STRIPE_EXAMPLE}|${DOC_AWS_EXAMPLE})\\b`,
      'g',
    ),
  },
];

function computeImmuneSpans(text: string): ImmuneSpan[] {
  const spans: ImmuneSpan[] = [];
  for (const { kind, re } of IMMUNE_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      spans.push({ start: m.index, end: m.index + m[0].length, kind });
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  return spans;
}

function parseAllowPathSegments(pathSpec: string): Array<string | number> {
  const segments: Array<string | number> = [];
  const tokenRe = /([^.[\]]+)|\[(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(pathSpec)) !== null) {
    if (m[1] !== undefined) segments.push(m[1]);
    else if (m[2] !== undefined) segments.push(Number(m[2]));
  }
  return segments;
}

function isContainedInAnySpan(start: number, end: number, spans: readonly { start: number; end: number }[]): boolean {
  for (let i = 0; i < spans.length; i += 1) {
    const s = spans[i];
    if (s.start > start) break;
    if (s.start <= start && s.end >= end) return true;
  }
  return false;
}

const PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY-----/g;
const PEM_FOOTER_RE = /-----END [A-Z0-9 ]{0,24}PRIVATE KEY-----/g;

/** Linear-time O(n) PEM block scanner supporting arbitrarily large and unterminated EOF private keys. */
function scanPemBlocks(text: string, allowlist: readonly (string | RegExp)[], out: StandalonePiiMatch[]): void {
  if (text.indexOf('-----BEGIN ') === -1) return;
  PEM_HEADER_RE.lastIndex = 0;
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = PEM_HEADER_RE.exec(text)) !== null) {
    if (m.index < cursor) continue;
    const start = m.index;
    const bodyStart = start + m[0].length;
    PEM_FOOTER_RE.lastIndex = bodyStart;
    const footer = PEM_FOOTER_RE.exec(text);
    const end = footer ? footer.index + footer[0].length : text.length;
    const value = text.slice(start, end);
    if (allowlist.length === 0 || !isAllowlisted(value, allowlist)) {
      out.push({
        category: 'PEM_PRIVATE_KEY',
        start,
        end,
        value,
        confidence: 1.0,
        isSecret: true,
        ruleId: 'secret.pem_private_key',
      });
    }
    cursor = end;
    PEM_HEADER_RE.lastIndex = end;
  }
}

const IBAN_CANDIDATE_START_RE = /\b([A-Z]{2})(\d{2})(?=[ ]?[A-Z0-9])/g;

/** Exact country-length IBAN scanner so trailing tokens like ` EUR` are never swallowed. */
function scanIbanCandidates(
  text: string,
  immuneSpans: readonly ImmuneSpan[],
  applyImmunity: boolean,
  allowlist: readonly (string | RegExp)[],
  out: StandalonePiiMatch[],
): void {
  IBAN_CANDIDATE_START_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IBAN_CANDIDATE_START_RE.exec(text)) !== null) {
    const cc = m[1];
    const expectedLen = Object.prototype.hasOwnProperty.call(IBAN_LENGTHS, cc) ? IBAN_LENGTHS[cc] : 0;
    if (!expectedLen) continue;
    const start = m.index;
    let alnumCount = 0;
    let pos = start;
    while (pos < text.length && alnumCount < expectedLen) {
      const ch = text[pos];
      if ((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) {
        alnumCount += 1;
        pos += 1;
      } else if (ch === ' ' && alnumCount >= 4 && alnumCount % 4 === 0 && pos + 1 < text.length) {
        pos += 1;
      } else {
        break;
      }
    }
    if (alnumCount !== expectedLen) continue;
    // Ensure match ends at a word boundary (not glued onto another alphanumeric)
    if (pos < text.length && /[A-Za-z0-9]/.test(text[pos])) continue;
    const end = pos;
    const value = text.slice(start, end);
    if (applyImmunity && isContainedInAnySpan(start, end, immuneSpans)) continue;
    if (allowlist.length > 0 && isAllowlisted(value, allowlist)) continue;
    if (!isValidIban(value)) continue;
    out.push({
      category: 'IBAN',
      start,
      end,
      value,
      confidence: 0.99,
      isSecret: false,
      ruleId: 'financial.iban',
    });
    IBAN_CANDIDATE_START_RE.lastIndex = end;
  }
}

// ---------------------------------------------------------------------------
// Unified Recognizer Registry (Bounded Quantifiers, Zero ReDoS)
// ---------------------------------------------------------------------------

interface RecognizerRule {
  ruleId: string;
  category: StandalonePiiCategory;
  stage: 'pre-immunity' | 'post-immunity';
  confidence: number;
  re: RegExp;
  /** Optional capture group index holding the exact secret/PII span to redact (defaults to 0). */
  valueGroup?: number;
  validate?: (match: string, fullText: string, start: number, end: number) => boolean;
}

function hasContextCue(fullText: string, start: number, cueRe: RegExp, windowChars = 48): boolean {
  const left = fullText.slice(Math.max(0, start - windowChars), start);
  return cueRe.test(left);
}

const BANK_ROUTING_CUE_RE = /\b(?:routing|aba|ach|rtn|transit|bank\s+code|wire\s+routing)\b/i;
const EIN_CUE_RE = /\b(?:ein|tin|tax\s*id|fein|federal\s+tax|employer\s+id)\b/i;
const NPI_CUE_RE = /\b(?:npi|national\s+provider|prescriber\s+id|provider\s+id)\b/i;
const SSN_CUE_RE = /\b(?:ssn|social\s*security|ss#)\b/i;
const DOB_CUE_RE = /\b(?:dob|date\s+of\s+birth|born\s+on|birthday|birth\s+date)\b/i;
const PASSPORT_CUE_RE = /\b(?:passport(?:\s*(?:no|num|number|#))?)\b/i;
const DL_CUE_RE = /\b(?:driver['’]?s?\s*licen[cs]e|dl\s*(?:no|num|number|#)?)\b/i;
const ADDRESS_CUE_RE = /\b(?:live\s+at|address(?:\s+is)?|located\s+at|ship\s+to|billing\s+address|send\s+it\s+to)\b/i;
const CRYPTO_ETH_CUE_RE = /\b(?:eth(?:ereum)?|wallet|address|0x\s*wallet|usdc|usdt|erc-?20|polygon|arbitrum)\b/i;

const RECOGNIZER_RULES: readonly RecognizerRule[] = [
  // ---- STAGE 1: Pre-Immunity High-Confidence Secrets & Explicit Assignments ----
  // (PEM_PRIVATE_KEY is handled via linear-time O(n) scanPemBlocks() for arbitrary block sizes)
  {
    ruleId: 'secret.anthropic_key',
    category: 'ANTHROPIC_KEY',
    stage: 'pre-immunity',
    confidence: 1.0,
    re: /\bsk-ant-(?:api\d{2}|admin\d{2})-[A-Za-z0-9_-]{24,160}\b/g,
  },
  {
    ruleId: 'secret.openai_key',
    category: 'OPENAI_KEY',
    stage: 'pre-immunity',
    confidence: 0.99,
    re: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{24,200}\b|\bsk-[A-Za-z0-9]{40,64}\b/g,
    validate: (m) => !isSyntheticSecretValue(m),
  },
  {
    ruleId: 'secret.github_pat',
    category: 'GITHUB_PAT',
    stage: 'pre-immunity',
    confidence: 1.0,
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,80}|github_pat_[A-Za-z0-9_]{30,120})\b/g,
  },
  {
    ruleId: 'secret.aws_access_key',
    category: 'AWS_KEY',
    stage: 'pre-immunity',
    confidence: 0.99,
    re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    validate: (m) => !isSyntheticSecretValue(m),
  },
  {
    ruleId: 'secret.aws_secret_assignment',
    category: 'AWS_KEY',
    stage: 'pre-immunity',
    confidence: 0.98,
    re: /\bAWS_SECRET_ACCESS_KEY\s*[:=]\s*['"]?([A-Za-z0-9/+=]{36,44})['"]?/g,
    valueGroup: 1,
    validate: (m) => !isSyntheticSecretValue(m),
  },
  {
    ruleId: 'secret.gcp_api_key',
    category: 'GCP_API_KEY',
    stage: 'pre-immunity',
    confidence: 0.99,
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    ruleId: 'secret.stripe_key',
    category: 'STRIPE_KEY',
    stage: 'pre-immunity',
    confidence: 0.99,
    re: /\b(?:sk_live|rk_live|sk_test|rk_test|whsec)_[A-Za-z0-9]{16,120}\b/g,
    validate: (m) => !isSyntheticSecretValue(m),
  },
  {
    ruleId: 'secret.slack_token',
    category: 'SLACK_TOKEN',
    stage: 'pre-immunity',
    confidence: 0.99,
    re: /\bxox[abprs]-[0-9A-Za-z-]{16,120}\b/g,
  },
  {
    ruleId: 'secret.npm_token',
    category: 'NPM_TOKEN',
    stage: 'pre-immunity',
    confidence: 0.99,
    re: /\bnpm_[A-Za-z0-9]{30,60}\b/g,
  },
  {
    ruleId: 'secret.sendgrid_key',
    category: 'SENDGRID_KEY',
    stage: 'pre-immunity',
    confidence: 0.99,
    re: /\bSG\.[A-Za-z0-9_-]{16,40}\.[A-Za-z0-9_-]{30,64}\b/g,
  },
  {
    ruleId: 'secret.huggingface_token',
    category: 'HUGGINGFACE_TOKEN',
    stage: 'pre-immunity',
    confidence: 0.98,
    re: /\bhf_[A-Za-z0-9]{24,60}\b/g,
  },
  {
    ruleId: 'secret.docker_pat',
    category: 'DOCKER_PAT',
    stage: 'pre-immunity',
    confidence: 0.99,
    re: /\bdckr_pat_[A-Za-z0-9_-]{24,64}\b/g,
  },
  {
    ruleId: 'secret.digitalocean_token',
    category: 'DIGITALOCEAN_TOKEN',
    stage: 'pre-immunity',
    confidence: 0.99,
    re: /\bdop_v1_[a-f0-9]{64}\b/g,
  },
  {
    ruleId: 'secret.twilio_key',
    category: 'TWILIO_KEY',
    stage: 'pre-immunity',
    confidence: 0.92,
    re: /\bSK[0-9a-f]{32}\b/g,
    validate: (_m, full, start) => hasContextCue(full, start, /\b(?:twilio|sid|auth|api[_-]?key|secret)\b/i, 48),
  },
  {
    ruleId: 'secret.database_uri',
    category: 'DATABASE_URI',
    stage: 'pre-immunity',
    confidence: 0.99,
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^:\s'"/@]{1,64}:[^\s'"/@]{1,128}@[^\s'"]{1,200}/gi,
  },
  {
    ruleId: 'secret.jwt_bearer',
    category: 'JWT_BEARER',
    stage: 'pre-immunity',
    confidence: 0.98,
    // Bounded quantifiers + strict 3-segment base64url JWT starting with eyJ
    re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,512}\.eyJ[A-Za-z0-9_-]{6,1024}\.[A-Za-z0-9_-]{16,512}(?![A-Za-z0-9_-])/g,
  },
  {
    ruleId: 'secret.bearer_header',
    category: 'API_KEY',
    stage: 'pre-immunity',
    confidence: 0.95,
    re: /\bBearer\s+([A-Za-z0-9._~+/=-]{20,256})\b/g,
    valueGroup: 1,
    validate: (m) => !isSyntheticSecretValue(m),
  },
  {
    ruleId: 'secret.env_assignment',
    category: 'ENV_SECRET_ASSIGNMENT',
    stage: 'pre-immunity',
    confidence: 0.93,
    // Catches SECRET/TOKEN/PASSWORD/API_KEY/PRIVATE_KEY assignments BEFORE hex/UUID code immunity (P0-5)
    re: /\b(?:[A-Z0-9_]{0,32}(?:API_KEY|SECRET_KEY|SECRET_ACCESS_KEY|ACCESS_SECRET|CLIENT_SECRET|PRIVATE_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SESSION_SECRET|SIGNING_SECRET|WEBHOOK_SECRET|DB_PASSWORD|DATABASE_PASSWORD|REDIS_PASSWORD|JWT_SECRET|ENCRYPTION_KEY|MASTER_KEY))\s*[:=]\s*['"]?([^\s'"`,;]{12,160})['"]?/g,
    valueGroup: 1,
    validate: (m) => !isSyntheticSecretValue(m),
  },

  // ---- STAGE 3: Post-Immunity Financial, Clinical & Structured PII ----
  {
    ruleId: 'financial.credit_card',
    category: 'CREDIT_CARD',
    stage: 'post-immunity',
    confidence: 0.99,
    re: /(?<![.\dA-Za-z_-])(?:\d[ -]?){12,18}\d(?![.\dA-Za-z_-])/g,
    validate: (m, full, start) => {
      // Reject mixed separators (both space and hyphen in same candidate)
      if (m.includes(' ') && m.includes('-')) return false;
      const digits = m.replace(/[^\d]/g, '');
      // Reject Unix ms timestamps (1600000000000..1999999999999)
      if (/^1[6-9]\d{11}$/.test(digits)) return false;
      // Reject unseparated 18-19 digit bare integers (e.g. Snowflake IDs) unless payment-cued
      if (digits.length >= 18 && !/[ -]/.test(m)) {
        if (!hasContextCue(full, start, /\b(?:card|credit|debit|pan|visa|mastercard|amex|payment|billing)\b/i, 48)) {
          return false;
        }
      }
      return hasKnownCardIinPrefix(digits) && isValidLuhn(digits);
    },
  },
  // (IBAN is handled via exact country-length scanIbanCandidates() so trailing tokens like ` EUR` are preserved)
  {
    ruleId: 'financial.routing_number',
    category: 'ROUTING_NUMBER',
    stage: 'post-immunity',
    confidence: 0.96,
    re: /\b(\d{9})\b/g,
    validate: (m, full, start) => isValidAbaRoutingNumber(m) && hasContextCue(full, start, BANK_ROUTING_CUE_RE, 48),
  },
  {
    ruleId: 'financial.tin_ein',
    category: 'TIN_EIN',
    stage: 'post-immunity',
    confidence: 0.94,
    re: /\b(\d{2}-\d{7})\b/g,
    validate: (m, full, start) =>
      VALID_EIN_PREFIXES.has(m.slice(0, 2)) && hasContextCue(full, start, EIN_CUE_RE, 48),
  },
  {
    ruleId: 'clinical.npi',
    category: 'NPI',
    stage: 'post-immunity',
    confidence: 0.97,
    re: /\b([12]\d{9})\b/g,
    validate: (m, full, start) => isValidNpi(m) && hasContextCue(full, start, NPI_CUE_RE, 48),
  },
  {
    ruleId: 'clinical.mrn',
    category: 'MRN',
    stage: 'post-immunity',
    confidence: 0.92,
    re: /\b(?:MRN|Medical[ \t]+Record(?:[ \t]+Number)?)[ \t]{0,4}[:#=-]?[ \t]{0,8}([A-Z0-9-]{5,18})\b/gi,
    valueGroup: 1,
    validate: (m) => /\d{4,}/.test(m),
  },
  {
    ruleId: 'pii.ssn_delimited',
    category: 'SSN',
    stage: 'post-immunity',
    confidence: 0.98,
    re: /(?<![\dA-Za-z-])(\d{3})-(\d{2})-(\d{4})(?![\dA-Za-z-])/g,
    validate: (m) => {
      const [a, g, s] = m.split('-');
      return isValidSsnParts(a, g, s);
    },
  },
  {
    ruleId: 'pii.ssn_cued',
    category: 'SSN',
    stage: 'post-immunity',
    confidence: 0.94,
    re: /(?<![\dA-Za-z-])(\d{3})[ ]?(\d{2})[ ]?(\d{4})(?![\dA-Za-z-])/g,
    validate: (m, full, start) => {
      const digits = m.replace(/\D/g, '');
      return (
        hasContextCue(full, start, SSN_CUE_RE, 36) &&
        isValidSsnParts(digits.slice(0, 3), digits.slice(3, 5), digits.slice(5, 9))
      );
    },
  },
  {
    ruleId: 'pii.email',
    category: 'EMAIL',
    stage: 'post-immunity',
    confidence: 0.99,
    re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,16}\b/g,
    validate: (m, full, start) => {
      // Exclude git SSH remotes (git@github.com:org/repo.git) and code/asset specifiers (hero@2x.png)
      const after = full.slice(start + m.length, start + m.length + 2);
      if (/^git@/i.test(m) && after.startsWith(':')) return false;
      if (/\.(?:js|ts|tsx|mjs|cjs|json|css|map|png|jpg|jpeg|svg|webp|gif|py|go|rs)$/i.test(m)) {
        return false;
      }
      return true;
    },
  },
  {
    ruleId: 'pii.phone',
    category: 'PHONE',
    stage: 'post-immunity',
    confidence: 0.9,
    re: /(?<![\dA-Za-z_-])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}(?![\dA-Za-z_-])/g,
    validate: (m) => {
      const digits = m.replace(/\D/g, '');
      if (digits.length < 10 || digits.length > 15) return false;
      // Avoid ISO dates like 2026-12-25 or version-like fragments
      if (/^(?:19|20)\d{2}[-.]\d{2}[-.]\d{2}/.test(m)) return false;
      return true;
    },
  },
  {
    ruleId: 'pii.ipv4',
    category: 'IP_ADDRESS',
    stage: 'post-immunity',
    confidence: 0.92,
    re: /(?<![.\dA-Za-z])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![.\dA-Za-z])/g,
  },
  {
    ruleId: 'pii.mac_address',
    category: 'MAC_ADDRESS',
    stage: 'post-immunity',
    confidence: 0.93,
    re: /\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g,
  },
  {
    ruleId: 'pii.dob_cued',
    category: 'DATE_OF_BIRTH',
    stage: 'post-immunity',
    confidence: 0.91,
    re: /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]{0,6}\s+\d{1,2},\s*\d{4})\b/gi,
    validate: (_m, full, start) => hasContextCue(full, start, DOB_CUE_RE, 36),
  },
  {
    ruleId: 'pii.passport_cued',
    category: 'PASSPORT',
    stage: 'post-immunity',
    confidence: 0.9,
    re: /\b([A-Z]{1,2}\d{6,9}|\d{9})\b/g,
    validate: (_m, full, start) => hasContextCue(full, start, PASSPORT_CUE_RE, 36),
  },
  {
    ruleId: 'pii.drivers_license_cued',
    category: 'DRIVERS_LICENSE',
    stage: 'post-immunity',
    confidence: 0.88,
    re: /\b([A-Z]{1,2}\d{5,9}|\d{7,9})\b/g,
    validate: (_m, full, start) => hasContextCue(full, start, DL_CUE_RE, 40),
  },
  {
    ruleId: 'pii.street_address',
    category: 'STREET_ADDRESS',
    stage: 'post-immunity',
    confidence: 0.9,
    re: /\b(?:\d{1,6}[A-Z]?\s+(?:[A-Z][a-zA-Z0-9.'-]{1,20}\s+){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Court|Ct|Way|Parkway|Pkwy|Place|Pl|Terrace|Ter|Circle|Cir|Trail|Trl)\.?(?:,\s*(?:Apt|Suite|Ste|Unit|#)\s*[A-Za-z0-9-]{1,10})?(?:,\s*[A-Z][a-zA-Z .'-]{1,24},\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?)?|P\.?O\.?\s+Box\s+\d{1,8})\b/g,
    validate: (m, full, start) =>
      /^P\.?O\.?\s+Box/i.test(m) ||
      /(?:Apt|Suite|Ste|Unit|#|\b[A-Z]{2}\s+\d{5})/i.test(m) ||
      hasContextCue(full, start, ADDRESS_CUE_RE, 40),
  },
  {
    ruleId: 'pii.social_handle',
    category: 'SOCIAL_HANDLE',
    stage: 'post-immunity',
    confidence: 0.92,
    re: /\b(?:(?:https?:\/\/)?(?:www\.)?(?:x\.com|twitter\.com|instagram\.com|tiktok\.com|t\.me|reddit\.com\/u)\/([A-Za-z0-9_.-]{2,32})|u\/([A-Za-z0-9_-]{3,24}))\b/gi,
    validate: (m) => !/(?:\/home|\/explore|\/p\/|\/r\/|\/status\/)/i.test(m),
  },
  {
    ruleId: 'pii.crypto_btc',
    category: 'CRYPTO_ADDRESS',
    stage: 'post-immunity',
    confidence: 0.94,
    re: /\b(?:bc1[ac-hj-np-z02-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})\b/g,
  },
  {
    ruleId: 'pii.crypto_eth',
    category: 'CRYPTO_ADDRESS',
    stage: 'post-immunity',
    confidence: 0.9,
    re: /\b0x[0-9a-fA-F]{40}\b/g,
    validate: (_m, full, start) => hasContextCue(full, start, CRYPTO_ETH_CUE_RE, 48),
  },
];

// ---------------------------------------------------------------------------
// Resolution, Overlap Merging & Redaction Helpers
// ---------------------------------------------------------------------------

function resolveCategories(options: StandalonePiiGuardOptions): Set<StandalonePiiCategory> {
  const result = new Set<StandalonePiiCategory>();
  if (options.categories !== undefined) {
    for (const c of options.categories) result.add(c);
  } else {
    const presets = options.presets ?? ['pii', 'financial', 'clinical', 'secrets'];
    for (const p of presets) {
      if (p === 'secrets') for (const c of SECRET_PII_CATEGORIES) result.add(c);
      if (p === 'financial') for (const c of FINANCIAL_PII_CATEGORIES) result.add(c);
      if (p === 'clinical') for (const c of CLINICAL_PII_CATEGORIES) result.add(c);
      if (p === 'pii') for (const c of PERSONAL_PII_CATEGORIES) result.add(c);
    }
  }
  if (options.denylist && options.denylist.length > 0) {
    result.add('CUSTOM_DENYLIST');
  }
  if (options.excludeCategories) {
    for (const c of options.excludeCategories) result.delete(c);
  }
  return result;
}

function isAllowlisted(value: string, allowlist: readonly (string | RegExp)[]): boolean {
  for (let i = 0; i < allowlist.length; i += 1) {
    const entry = allowlist[i];
    if (typeof entry === 'string') {
      if (value === entry) return true;
    } else {
      entry.lastIndex = 0;
      if (entry.test(value)) return true;
    }
  }
  return false;
}

function mergeNonOverlapping(candidates: StandalonePiiMatch[]): StandalonePiiMatch[] {
  if (candidates.length <= 1) return candidates;
  // Prefer: secrets over PII, higher confidence, longer span, earlier start
  const ranked = candidates.slice().sort((a, b) => {
    if (a.isSecret !== b.isSecret) return a.isSecret ? -1 : 1;
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    const lenDiff = (b.end - b.start) - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return a.start - b.start;
  });

  const kept: StandalonePiiMatch[] = [];
  for (let i = 0; i < ranked.length; i += 1) {
    const cand = ranked[i];
    let overlaps = false;
    for (let j = 0; j < kept.length; j += 1) {
      const k = kept[j];
      if (cand.start < k.end && cand.end > k.start) {
        overlaps = true;
        break;
      }
    }
    if (!overlaps) kept.push(cand);
  }
  kept.sort((a, b) => a.start - b.start);
  return kept;
}

function maskSpanText(value: string): string {
  if (value.length <= 4) return '*'.repeat(value.length);
  return `${value.slice(0, 2)}${'*'.repeat(Math.min(12, value.length - 2))}`;
}

/**
 * Format a single already-matched {@link StandalonePiiMatch} into its redacted replacement text
 * without re-scanning (preserves cue-gated matches in streaming lookahead windows).
 */
export function formatStandalonePiiMatch(
  match: StandalonePiiMatch,
  style: StandaloneRedactionStyle,
  vault: ReversiblePiiVault,
  useVault: boolean,
): string {
  if (style === 'indexed-placeholder') {
    if (match.isSecret) return `[${match.category}_REDACTED]`;
    if (useVault && vault.enabled) {
      return vault.tokenize(match.category, match.value);
    }
    return `[${match.category}]`;
  }
  switch (style) {
    case 'placeholder':
      return match.isSecret ? `[${match.category}_REDACTED]` : `[${match.category}]`;
    case 'mask':
      return maskSpanText(match.value);
    case 'hash':
      return `[${match.category}:${sha256Hex(match.value).slice(0, 10)}]`;
    case 'category-tag':
      return `<PII type="${match.category}">REDACTED</PII>`;
    default:
      return `[${match.category}]`;
  }
}

function buildReceipt(
  matches: readonly StandalonePiiMatch[],
  processingMs: number,
  mode: 'enforce' | 'dry-run',
): StandalonePiiAuditReceipt {
  const countsByCategory: Partial<Record<StandalonePiiCategory, number>> = {};
  const ruleSet = new Set<string>();
  let secretCount = 0;
  let piiCount = 0;
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    countsByCategory[m.category] = (countsByCategory[m.category] ?? 0) + 1;
    ruleSet.add(m.ruleId);
    if (m.isSecret) secretCount += 1;
    else piiCount += 1;
  }
  return {
    totalMatches: matches.length,
    secretCount,
    piiCount,
    countsByCategory,
    ruleIds: Array.from(ruleSet),
    processingMs: Number(processingMs.toFixed(4)),
    tier: 'tier0-deterministic',
    mode,
  };
}

/**
 * Create a standalone, framework-agnostic Tier-0 PII and coding-agent secret guard.
 *
 * Works with OpenAI SDK, Anthropic SDK, Vercel AI SDK, LangGraph, Mastra, Mem0,
 * ElizaOS, MCP tool servers, and AgentOS without initializing `AgentOS.create()`.
 */
export function createPiiGuard(options: StandalonePiiGuardOptions = {}): PiiGuard {
  const activeCategories = resolveCategories(options);
  const redactionStyle: StandaloneRedactionStyle = options.redactionStyle ?? 'placeholder';
  const mode: 'enforce' | 'dry-run' = options.mode ?? 'enforce';
  const codeDiffImmunity = options.codeDiffImmunity !== false;
  const allowlist = options.allowlist ?? [];
  const denylist = options.denylist ?? [];
  const minConfidence = options.minConfidence ?? 0.6;
  const vault = new ReversiblePiiVault(options.vault);

  const activePreRules = RECOGNIZER_RULES.filter(
    (r) => r.stage === 'pre-immunity' && activeCategories.has(r.category) && r.confidence >= minConfidence,
  );
  const activePostRules = RECOGNIZER_RULES.filter(
    (r) => r.stage === 'post-immunity' && activeCategories.has(r.category) && r.confidence >= minConfidence,
  );

  const runRuleList = (
    text: string,
    rules: readonly RecognizerRule[],
    immuneSpans: readonly ImmuneSpan[],
    applyImmunity: boolean,
    out: StandalonePiiMatch[],
  ): void => {
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i];
      rule.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.re.exec(text)) !== null) {
        if (m[0].length === 0) {
          rule.re.lastIndex += 1;
          continue;
        }
        let spanValue = m[0];
        let start = m.index;
        let end = start + spanValue.length;
        if (rule.valueGroup && m[rule.valueGroup] !== undefined) {
          const groupVal = m[rule.valueGroup];
          const relOffset = m[0].indexOf(groupVal);
          if (relOffset >= 0) {
            spanValue = groupVal;
            start = m.index + relOffset;
            end = start + spanValue.length;
          }
        }
        if (applyImmunity && isContainedInAnySpan(start, end, immuneSpans)) {
          continue;
        }
        if (allowlist.length > 0 && isAllowlisted(spanValue, allowlist)) {
          continue;
        }
        if (rule.validate && !rule.validate(spanValue, text, start, end)) {
          continue;
        }
        out.push({
          category: rule.category,
          start,
          end,
          value: spanValue,
          confidence: rule.confidence,
          isSecret: isSecretPiiCategory(rule.category),
          ruleId: rule.ruleId,
        });
      }
    }
  };

  const scan = (text: string): StandalonePiiScanResult => {
    const t0 = nowMs();
    if (!text) {
      return {
        matches: [],
        immuneSpans: [],
        receipt: buildReceipt([], nowMs() - t0, mode),
      };
    }

    const candidates: StandalonePiiMatch[] = [];
    // Stage 1: pre-immunity secrets & explicit assignments run FIRST (P0-5)
    if (activeCategories.has('PEM_PRIVATE_KEY')) {
      scanPemBlocks(text, allowlist, candidates);
    }
    runRuleList(text, activePreRules, [], false, candidates);

    // Stage 2: code-diff immunity mask
    const immuneSpans = codeDiffImmunity ? computeImmuneSpans(text) : [];

    // Stage 3: post-immunity financial, clinical & structured PII
    if (activeCategories.has('IBAN')) {
      scanIbanCandidates(text, immuneSpans, codeDiffImmunity, allowlist, candidates);
    }
    runRuleList(text, activePostRules, immuneSpans, codeDiffImmunity, candidates);

    // Custom denylist rules (always run, unaffected by code-diff immunity)
    if (denylist.length > 0 && activeCategories.has('CUSTOM_DENYLIST')) {
      for (let i = 0; i < denylist.length; i += 1) {
        const entry = denylist[i];
        if (typeof entry === 'string') {
          if (!entry) continue;
          let idx = text.indexOf(entry);
          while (idx !== -1) {
            if (!isAllowlisted(entry, allowlist)) {
              candidates.push({
                category: 'CUSTOM_DENYLIST',
                start: idx,
                end: idx + entry.length,
                value: entry,
                confidence: 1.0,
                isSecret: false,
                ruleId: `custom.denylist.${i}`,
              });
            }
            idx = text.indexOf(entry, idx + entry.length);
          }
        } else {
          const flags = entry.flags.indexOf('g') === -1 ? `${entry.flags}g` : entry.flags;
          const re = new RegExp(entry.source, flags);
          let m: RegExpExecArray | null;
          while ((m = re.exec(text)) !== null) {
            if (m[0].length === 0) {
              re.lastIndex += 1;
              continue;
            }
            if (!isAllowlisted(m[0], allowlist)) {
              candidates.push({
                category: 'CUSTOM_DENYLIST',
                start: m.index,
                end: m.index + m[0].length,
                value: m[0],
                confidence: 1.0,
                isSecret: false,
                ruleId: `custom.denylist.${i}`,
              });
            }
          }
        }
      }
    }

    const matches = mergeNonOverlapping(candidates);
    return {
      matches,
      immuneSpans,
      receipt: buildReceipt(matches, nowMs() - t0, mode),
    };
  };

  const redact = (
    text: string,
    opts?: { useVault?: boolean; style?: StandaloneRedactionStyle; mode?: 'enforce' | 'dry-run' },
  ): StandalonePiiRedactResult => {
    const effectiveMode = opts?.mode ?? mode;
    const scanned = scan(text);
    const receipt = effectiveMode === mode ? scanned.receipt : { ...scanned.receipt, mode: effectiveMode };
    if (scanned.matches.length === 0 || effectiveMode === 'dry-run') {
      return {
        text,
        changed: false,
        matches: scanned.matches,
        receipt,
      };
    }

    const effectiveStyle = opts?.style ?? redactionStyle;
    const useVault = opts?.useVault ?? vault.enabled;
    // Build output left-to-right so indexed vault handles increment in reading order
    let out = '';
    let cursor = 0;
    for (let i = 0; i < scanned.matches.length; i += 1) {
      const m = scanned.matches[i];
      out += text.slice(cursor, m.start);
      out += formatStandalonePiiMatch(m, effectiveStyle, vault, useVault);
      cursor = m.end;
    }
    out += text.slice(cursor);

    return {
      text: out,
      changed: out !== text,
      matches: scanned.matches,
      receipt,
    };
  };

  const guard: PiiGuard = {
    redactionStyle,
    mode,
    categories: activeCategories,
    vault,
    scan,
    redact,
    escapeUntrustedPlaceholders: (text: string) => vault.escapeUntrustedPlaceholders(text),
    createStreamRedactor: (streamOpts?: Omit<StreamGuardOptions, 'pii'>) =>
      new StreamingPiiRedactor({ ...streamOpts, pii: guard }),
    asGuardrailService: (adapterOpts?: PiiGuardServiceAdapterOptions): IGuardrailService => {
      const scope = adapterOpts?.scope ?? 'both';
      const onDetect = adapterOpts?.onDetect ?? 'redact';
      const id = adapterOpts?.id ?? 'standalone-pii-guard';
      const streamStates = new Map<string, { redactor: StreamingPiiRedactor; seenAt: number }>();

      const evictIdleStreams = (now: number): void => {
        for (const [sid, entry] of streamStates.entries()) {
          if (now - entry.seenAt > 600_000) {
            streamStates.delete(sid);
          }
        }
      };

      const service: IGuardrailService = {
        id,
        stages: scope === 'both' ? ['input', 'output'] : [scope],
        config: {
          canSanitize: true,
          sequential: onDetect === 'block',
          evaluateStreamingChunks: true,
          // Explicitly undefined so long streams never stop scanning after a fixed chunk cap
          maxStreamingEvaluations: undefined,
          failClosed: adapterOpts?.failClosed ?? false,
          reasonCodes: ['PII_REDACTED', 'PII_BLOCKED', 'PII_FLAGGED'],
        },
      };

      if (scope === 'input' || scope === 'both') {
        service.evaluateInput = async ({ input }: GuardrailInputPayload): Promise<GuardrailEvaluationResult | null> => {
          const raw = input.textInput;
          if (!raw) return null;
          const res = guard.redact(raw);
          if (res.receipt.totalMatches === 0) return null;
          if (mode === 'dry-run') {
            return {
              action: GuardrailAction.FLAG,
              reason: `Detected ${res.receipt.totalMatches} sensitive span(s) in dry-run mode`,
              reasonCode: 'PII_FLAGGED',
              metadata: { receipt: res.receipt },
            };
          }
          if (onDetect === 'block') {
            return {
              action: GuardrailAction.BLOCK,
              reason: `Blocked input containing ${res.receipt.totalMatches} restricted span(s)`,
              reasonCode: 'PII_BLOCKED',
              metadata: { receipt: res.receipt },
            };
          }
          return {
            action: GuardrailAction.SANITIZE,
            modifiedText: res.text,
            reasonCode: 'PII_REDACTED',
            metadata: { receipt: res.receipt },
          };
        };
      }

      if (scope === 'output' || scope === 'both') {
        service.evaluateOutput = async ({ chunk, structured }: GuardrailOutputPayload): Promise<GuardrailEvaluationResult | null> => {
          const sid = chunk.streamId ?? 'default';

          // Never return SANITIZE on ERROR chunks; clean up any stream state and pass through
          if (chunk.type === AgentOSResponseChunkType.ERROR) {
            streamStates.delete(sid);
            return null;
          }

          if (chunk.type === AgentOSResponseChunkType.TEXT_DELTA && typeof chunk.textDelta === 'string') {
            const now = Date.now();
            let entry = streamStates.get(sid);
            if (!entry) {
              evictIdleStreams(now);
              entry = {
                redactor: guard.createStreamRedactor({
                  ...adapterOpts?.streamOptions,
                  onDetect,
                }),
                seenAt: now,
              };
              streamStates.set(sid, entry);
            }
            entry.seenAt = now;
            let safeDelta: string;
            try {
              safeDelta = entry.redactor.push(chunk.textDelta);
            } catch (err) {
              streamStates.delete(sid);
              if (err instanceof StreamGuardBlockedError) {
                return {
                  action: GuardrailAction.BLOCK,
                  reason: err.message,
                  reasonCode: 'PII_BLOCKED',
                  metadata: { receipt: err.receipt },
                };
              }
              throw err;
            }
            if (safeDelta === chunk.textDelta && chunk.textDelta.length === 0) {
              return null;
            }
            // CRITICAL: Always return SANITIZE (even with '') while holding lookahead bytes;
            // returning null would let ParallelGuardrailDispatcher emit the raw unredacted chunk!
            return {
              action: GuardrailAction.SANITIZE,
              modifiedText: safeDelta,
              reasonCode: 'PII_REDACTED',
              metadata: { held: safeDelta.length === 0 && chunk.textDelta.length > 0 },
            };
          }

          if (chunk.isFinal) {
            const entry = streamStates.get(sid);
            if (entry) {
              // Flush residual lookahead state cleanly and delete stream entry
              streamStates.delete(sid);
              try {
                entry.redactor.flush();
              } catch (err) {
                if (err instanceof StreamGuardBlockedError) {
                  return {
                    action: GuardrailAction.BLOCK,
                    reason: err.message,
                    reasonCode: 'PII_BLOCKED',
                    metadata: { receipt: err.receipt },
                  };
                }
                throw err;
              }
            }
            const finalChunk = chunk as { finalResponseText?: string | null };
            if (typeof finalChunk.finalResponseText !== 'string' || !finalChunk.finalResponseText) {
              return null;
            }
            // On structured JSON replies, avoid unescaped quotes from category-tag style
            const res = guard.redact(
              finalChunk.finalResponseText,
              structured && redactionStyle === 'category-tag' ? { style: 'placeholder' } : undefined,
            );
            if (res.receipt.totalMatches === 0) return null;
            if (mode === 'dry-run') {
              return {
                action: GuardrailAction.FLAG,
                reason: `Detected ${res.receipt.totalMatches} sensitive span(s) in dry-run mode`,
                reasonCode: 'PII_FLAGGED',
                metadata: { receipt: res.receipt },
              };
            }
            if (onDetect === 'block') {
              return {
                action: GuardrailAction.BLOCK,
                reason: `Blocked output containing ${res.receipt.totalMatches} restricted span(s)`,
                reasonCode: 'PII_BLOCKED',
                metadata: { receipt: res.receipt },
              };
            }
            return {
              action: GuardrailAction.SANITIZE,
              modifiedText: res.text,
              reasonCode: 'PII_REDACTED',
              metadata: { receipt: res.receipt },
            };
          }

          return null;
        };
      }

      return service;
    },
  };

  return guard;
}

/**
 * One-shot convenience helper executing `createPiiGuard(options).redact(text)`.
 */
export function redactPii(
  text: string,
  options?: StandalonePiiGuardOptions,
): StandalonePiiRedactResult {
  return createPiiGuard(options).redact(text);
}
