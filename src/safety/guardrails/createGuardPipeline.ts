/**
 * @module guardrails/createGuardPipeline
 *
 * Framework-agnostic 5-boundary guardrails pipeline composing Tier-0 PII/secret
 * redaction (`createPiiGuard`), bounded-lookahead streaming (`guardStream`),
 * `GUARDS.md` policy enforcement (`parseGuardsPolicy`), tool path/vault gating,
 * and pre-save false-premise verification (`createPremiseGuard`).
 *
 * Works with OpenAI SDK, Anthropic SDK, Vercel AI SDK, LangGraph, Mastra, Mem0,
 * ElizaOS, MCP tool servers, and AgentOS without migrating your orchestration loop.
 */

import {
  createPiiGuard,
  formatStandalonePiiMatch,
  isSecretPiiCategory,
  type PiiGuard,
  type ReversiblePiiVault,
  type StandalonePiiAuditReceipt,
  type StandalonePiiGuardOptions,
  type StandalonePiiMatch,
} from './standalonePiiGuard';
import {
  createGuardTransformStream,
  guardStream,
  type StreamGuardOptions,
  type StreamGuardReceipt,
} from './guardStream';
import {
  createDefaultGuardsPolicy,
  parseGuardsPolicy,
  type GuardsPolicy,
} from './guardsPolicy';
import {
  createPremiseGuard,
  type PremiseCheckResult,
  type PremiseCheckTurnInput,
  type PremiseGuard,
  type PremiseGuardOptions,
  type PremiseHistoryMessage,
  type PremiseMemoryMessage,
  type PremiseRecordItem,
  type PremiseRecordSource,
} from './standalonePremiseGuard';

/** Trust boundary identifier emitted on structured {@link GuardAuditEvent} records. */
export type GuardBoundaryName =
  | 'input'
  | 'tool_call'
  | 'tool_output'
  | 'stream_output'
  | 'memory_write';

/** Non-sensitive structured audit record safe for Pino / OpenTelemetry / SIEM sinks (zero raw PII). */
export interface GuardAuditEvent {
  boundary: GuardBoundaryName;
  timestamp: string;
  mode: 'enforce' | 'dry-run';
  action: 'allow' | 'flag' | 'redact' | 'block';
  reasonCode?: string;
  toolName?: string;
  receipt?: StandalonePiiAuditReceipt | StreamGuardReceipt;
  allowMemoryWrite?: boolean;
}

/** Configuration options for {@link createGuardPipeline}. */
export interface GuardPipelineOptions {
  /** Parsed {@link GuardsPolicy} or raw `GUARDS.md` markdown string. */
  policy?: GuardsPolicy | string;
  /** Existing {@link PiiGuard}, inline options, or `false` to disable Tier-0 PII/secret scanning. */
  pii?: PiiGuard | StandalonePiiGuardOptions | false;
  /** Existing {@link PremiseGuard}, inline options, or `false` to disable pre-save false-premise verification. */
  premise?: PremiseGuard | PremiseGuardOptions | false;
  /** Additional file path globs blocked on tool calls (for example .env files and PEM keys). */
  denyPaths?: readonly string[];
  /** Override enforcement mode (`'enforce'` or `'dry-run'`). */
  mode?: 'enforce' | 'dry-run';
  /** Optional structured audit sink (receives zero raw PII/secrets). */
  onAudit?: (event: GuardAuditEvent) => void;
}

/** Result of evaluating inbound user text at the `input` boundary. */
export interface GuardInputResult {
  text: string;
  action: 'allow' | 'flag' | 'redact' | 'block';
  blocked: boolean;
  reasonCode?: string;
  receipt: StandalonePiiAuditReceipt;
}

/** Result of evaluating an outbound tool invocation at the `tool_call` boundary. */
export interface GuardToolCallResult<T> {
  args: T;
  action: 'allow' | 'flag' | 'redact' | 'block';
  blocked: boolean;
  reasonCode?: string;
  blockedPaths: string[];
  restoredCount: number;
  receipt: StandalonePiiAuditReceipt;
}

/** Result of evaluating an untrusted tool response at the `tool_output` boundary. */
export interface GuardToolOutputResult {
  output: string;
  action: 'allow' | 'flag' | 'redact' | 'block';
  blocked: boolean;
  reasonCode?: string;
  receipt: StandalonePiiAuditReceipt;
}

/** Result of verifying and scrubbing a turn prior to memory persistence (`memory_write` boundary). */
export interface GuardMemoryWriteResult {
  reply: string;
  allowMemoryWrite: boolean;
  messagesToPersist: PremiseMemoryMessage[];
  premise?: PremiseCheckResult;
  piiReceipt: StandalonePiiAuditReceipt;
  action: 'allow' | 'flag' | 'redact' | 'block';
}

/** Framework-agnostic 5-boundary guardrails pipeline returned by {@link createGuardPipeline}. */
export interface GuardPipeline {
  readonly policy: GuardsPolicy;
  readonly mode: 'enforce' | 'dry-run';
  readonly pii: PiiGuard | null;
  readonly premise: PremiseGuard | null;
  /** Scrub or block sensitive input before sending to any external LLM API. */
  guardInput(text: string): GuardInputResult;
  /** Enforce `denyPaths`, secret blocking, and explicit tool-key vault restoration on tool calls. */
  guardToolCall<T>(input: { toolName: string; args: T }): GuardToolCallResult<T>;
  /** Escape forged placeholder handles and scrub secrets/PII from untrusted tool output before LLM ingestion. */
  guardToolOutput(input: { toolName: string; output: string }): GuardToolOutputResult;
  /** Wrap any `AsyncIterable<string>` or Web `ReadableStream<string>` with zero-leak bounded-lookahead redaction. */
  guardStream(
    source: AsyncIterable<string> | ReadableStream<string>,
    options?: Omit<StreamGuardOptions, 'pii'>,
  ): AsyncGenerator<string, StreamGuardReceipt, void>;
  /** Create a standard Web `TransformStream<string, string>` for `pipeThrough(...)`. */
  toTransformStream(options?: Omit<StreamGuardOptions, 'pii'>): TransformStream<string, string>;
  /**
   * Run secret scrubbing + value-stable PII pseudonymization BEFORE any remote `PremiseGuard`
   * call, verify false-premise contradictions, and emit unindexed placeholders for safe storage.
   */
  guardMemoryWrite(input: PremiseCheckTurnInput): Promise<GuardMemoryWriteResult>;
  /** Access the per-session reversible PII vault (if PII guard is enabled). */
  getVault(): ReversiblePiiVault | null;
  /** Clear session vault state at end of conversation. */
  clearSession(): void;
}

function isPiiGuard(val: unknown): val is PiiGuard {
  return Boolean(val) && typeof val === 'object' && typeof (val as PiiGuard).scan === 'function';
}

function isPremiseGuard(val: unknown): val is PremiseGuard {
  return Boolean(val) && typeof val === 'object' && typeof (val as PremiseGuard).check === 'function';
}

function globToRegExp(glob: string): RegExp {
  // Tokenize left-to-right in a single pass so generated regex syntax is never re-escaped or rewritten.
  let out = '';
  let i = 0;
  while (i < glob.length) {
    if (glob.startsWith('**/', i)) {
      out += '(?:.*/)?';
      i += 3;
    } else if (glob.startsWith('**', i)) {
      out += '.*';
      i += 2;
    } else if (glob[i] === '*') {
      out += '[^/]*';
      i += 1;
    } else if (glob[i] === '?') {
      out += '[^/]';
      i += 1;
    } else {
      const ch = glob[i];
      out += /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
      i += 1;
    }
  }
  return new RegExp(`^${out}$`, 'i');
}

function normalizeCandidatePath(raw: string): string {
  let s = raw.trim().replace(/^file:\/\//i, '').replace(/\\/g, '/').replace(/\/+/g, '/');
  if (s.startsWith('./')) s = s.slice(2);
  const parts: string[] = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0) parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join('/');
}

function matchesAnyDenyPath(candidate: string, compiledGlobs: readonly RegExp[]): boolean {
  const normalized = normalizeCandidatePath(candidate);
  if (!normalized) return false;
  for (let i = 0; i < compiledGlobs.length; i += 1) {
    if (compiledGlobs[i].test(normalized)) return true;
  }
  return false;
}

function hasDeniedPathToken(text: string, compiledGlobs: readonly RegExp[]): boolean {
  if (compiledGlobs.length === 0 || !text) return false;
  if (matchesAnyDenyPath(text, compiledGlobs)) return true;
  // Also inspect whitespace/quote-separated tokens inside command strings (e.g. "cat .env")
  const tokens = text.split(/[\s"'`|;&<>()]+/);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (matchesAnyDenyPath(tok, compiledGlobs)) return true;
  }
  return false;
}

function emptyReceipt(mode: 'enforce' | 'dry-run'): StandalonePiiAuditReceipt {
  return {
    totalMatches: 0,
    secretCount: 0,
    piiCount: 0,
    countsByCategory: {},
    ruleIds: [],
    processingMs: 0,
    tier: 'tier0-deterministic',
    mode,
  };
}

/**
 * Deterministic per-turn value-stable pseudonymizer used before remote `PremiseGuard` calls (P1-5 & P1-6):
 * - Secrets are replaced with `[<SECRET>_REDACTED]` so raw credentials never leave the host.
 * - Distinct PII values get distinct stable tokens (`[EMAIL#1]`, `[EMAIL#2]`) shared across
 *   `userMessage`, `record`, `history`, and `draftReply` so premise comparisons stay exact.
 */
function createTurnPseudonymizer(pii: PiiGuard) {
  const valueMap = new Map<string, string>();
  const counters = new Map<string, number>();

  const pseudonymize = (text: string): string => {
    if (!text) return text;
    const scanned = pii.scan(text);
    if (scanned.matches.length === 0) return text;
    let out = '';
    let cursor = 0;
    for (let i = 0; i < scanned.matches.length; i += 1) {
      const m = scanned.matches[i];
      out += text.slice(cursor, m.start);
      if (isSecretPiiCategory(m.category)) {
        out += `[${m.category}_REDACTED]`;
      } else {
        const key = `${m.category}\u0000${m.value}`;
        let token = valueMap.get(key);
        if (!token) {
          const next = (counters.get(m.category) ?? 0) + 1;
          counters.set(m.category, next);
          token = `[${m.category}#${next}]`;
          valueMap.set(key, token);
        }
        out += token;
      }
      cursor = m.end;
    }
    out += text.slice(cursor);
    return out;
  };

  return { pseudonymize };
}

function pseudonymizeRecordSource(
  source: PremiseRecordSource | undefined,
  fn: (text: string) => string,
): PremiseRecordSource | undefined {
  if (source === undefined) return undefined;
  const mapVal = (val: string | ReadonlyArray<PremiseRecordItem>): string | PremiseRecordItem[] => {
    if (typeof val === 'string') return fn(val);
    return val.map((item) => {
      if (typeof item === 'string') return fn(item);
      return {
        ...item,
        ...(typeof item.text === 'string' ? { text: fn(item.text) } : {}),
        ...(typeof item.content === 'string' ? { content: fn(item.content) } : {}),
        ...(typeof item.memory === 'string' ? { memory: fn(item.memory) } : {}),
      };
    });
  };
  if (typeof source === 'function') {
    return async (msg, signal) => mapVal(await source(msg, signal));
  }
  return mapVal(source);
}

function pseudonymizeHistory(
  history: ReadonlyArray<PremiseHistoryMessage> | undefined,
  fn: (text: string) => string,
): PremiseHistoryMessage[] | undefined {
  if (!history) return undefined;
  return history.map((turn) => ({ ...turn, content: fn(turn.content) }));
}

function scrubUnindexedForPersistence(text: string, pii: PiiGuard): string {
  // Strip any turn pseudonym handles (`[EMAIL#1]`) or session vault handles (`[EMAIL_a7f2_1]`)
  // back to unindexed `[EMAIL]` before long-term memory storage (P1-4).
  const normalizedHandles = text.replace(
    /\[([A-Z][A-Z0-9_]{1,28})(?:(?:#|_[0-9a-fA-F]{4,12}_)\d{1,5})\]/g,
    '[$1]',
  );
  return pii.redact(normalizedHandles, { useVault: false, style: 'placeholder', mode: 'enforce' }).text;
}

function collectDeniedPathsInTree(
  node: unknown,
  compiledDenyGlobs: readonly RegExp[],
  currentPath: string,
  out: string[],
): void {
  if (compiledDenyGlobs.length === 0) return;
  if (typeof node === 'string') {
    if (hasDeniedPathToken(node, compiledDenyGlobs)) {
      out.push(currentPath || '$');
    }
    return;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      collectDeniedPathsInTree(node[i], compiledDenyGlobs, currentPath ? `${currentPath}[${i}]` : `[${i}]`, out);
    }
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const nextPath = currentPath ? `${currentPath}.${k}` : k;
      if (hasDeniedPathToken(k, compiledDenyGlobs)) {
        out.push(nextPath);
      }
      collectDeniedPathsInTree(v, compiledDenyGlobs, nextPath, out);
    }
  }
}

/**
 * Create a unified, framework-agnostic 5-boundary guardrails pipeline backed by
 * `GUARDS.md`, Tier-0 PII/secret redaction, bounded-lookahead streaming, and
 * false-premise memory write-back verification.
 */
export function createGuardPipeline(options: GuardPipelineOptions = {}): GuardPipeline {
  const policy: GuardsPolicy =
    typeof options.policy === 'string'
      ? parseGuardsPolicy(options.policy)
      : options.policy ?? createDefaultGuardsPolicy();

  const mode: 'enforce' | 'dry-run' = options.mode ?? policy.mode;

  const pii: PiiGuard | null =
    options.pii === false || !policy.piiRedaction.enabled
      ? null
      : isPiiGuard(options.pii)
        ? options.pii
        : createPiiGuard({
            presets: policy.piiRedaction.presets,
            ...(policy.piiRedaction.categories !== undefined ? { categories: policy.piiRedaction.categories } : {}),
            redactionStyle: policy.piiRedaction.style,
            codeDiffImmunity: policy.piiRedaction.codeDiffImmunity,
            allowlist: policy.piiRedaction.allowlist,
            denylist: policy.piiRedaction.denylist,
            vault: {
              enabled: policy.piiRedaction.vaultEnabled,
              allowToolKeys: policy.piiRedaction.vaultAllowTools,
            },
            ...(options.pii ?? {}),
            mode,
          });

  const premise: PremiseGuard | null =
    options.premise === false || !policy.premiseGuard.enabled
      ? null
      : isPremiseGuard(options.premise)
        ? options.premise
        : options.premise !== undefined
          ? createPremiseGuard({
              cueGate: policy.premiseGuard.cueGate,
              minConfidence: policy.premiseGuard.minConfidence,
              revisions: policy.premiseGuard.revisions,
              failOpen: policy.premiseGuard.failOpen,
              ...options.premise,
            })
          : null;

  const allDenyPaths = Array.from(new Set([...policy.piiRedaction.denyPaths, ...(options.denyPaths ?? [])]));
  const compiledDenyGlobs = allDenyPaths.map(globToRegExp);

  const emitAudit = (event: Omit<GuardAuditEvent, 'timestamp' | 'mode'>): void => {
    if (!options.onAudit) return;
    options.onAudit({
      ...event,
      mode,
      timestamp: new Date().toISOString(),
    });
  };

  const guardInput = (text: string): GuardInputResult => {
    const boundaryAction = policy.boundaries.input;
    if (!pii || boundaryAction === 'off') {
      return { text, action: 'allow', blocked: false, receipt: emptyReceipt(mode) };
    }
    // Escape any forged placeholder handles arriving in user text before vault tokenization (P1-4)
    const escaped = pii.vault.enabled ? pii.escapeUntrustedPlaceholders(text) : text;
    const res = pii.redact(escaped, { mode });
    if (res.receipt.totalMatches === 0) {
      return { text: escaped, action: 'allow', blocked: false, receipt: res.receipt };
    }
    if (mode === 'dry-run' || boundaryAction === 'flag') {
      emitAudit({ boundary: 'input', action: 'flag', reasonCode: 'PII_OR_SECRET_FLAGGED', receipt: res.receipt });
      return { text: escaped, action: 'flag', blocked: false, reasonCode: 'PII_OR_SECRET_FLAGGED', receipt: res.receipt };
    }
    if (boundaryAction === 'block') {
      emitAudit({ boundary: 'input', action: 'block', reasonCode: 'INPUT_SENSITIVE_BLOCKED', receipt: res.receipt });
      return {
        text: '',
        action: 'block',
        blocked: true,
        reasonCode: 'INPUT_SENSITIVE_BLOCKED',
        receipt: res.receipt,
      };
    }
    emitAudit({ boundary: 'input', action: 'redact', reasonCode: 'INPUT_REDACTED', receipt: res.receipt });
    return {
      text: res.text,
      action: 'redact',
      blocked: false,
      reasonCode: 'INPUT_REDACTED',
      receipt: res.receipt,
    };
  };

  const guardToolCall = <T,>({ toolName, args }: { toolName: string; args: T }): GuardToolCallResult<T> => {
    const boundaryAction = policy.boundaries.toolCall;
    if (boundaryAction === 'off') {
      return {
        args,
        action: 'allow',
        blocked: false,
        blockedPaths: [],
        restoredCount: 0,
        receipt: emptyReceipt(mode),
      };
    }

    const blockedPaths: string[] = [];
    const aggregateMatches: StandalonePiiMatch[] = [];

    const inspectNode = (node: unknown, currentPath: string): unknown => {
      if (typeof node === 'string') {
        if (compiledDenyGlobs.length > 0 && hasDeniedPathToken(node, compiledDenyGlobs)) {
          blockedPaths.push(currentPath || '$');
        }
        if (pii) {
          const scanned = pii.scan(node);
          if (scanned.matches.length > 0) {
            for (let i = 0; i < scanned.matches.length; i += 1) {
              aggregateMatches.push(scanned.matches[i]);
            }
            if (boundaryAction === 'redact' && mode === 'enforce') {
              let out = '';
              let cursor = 0;
              for (let i = 0; i < scanned.matches.length; i += 1) {
                const m = scanned.matches[i];
                out += node.slice(cursor, m.start);
                out += formatStandalonePiiMatch(m, pii.redactionStyle, pii.vault, false);
                cursor = m.end;
              }
              out += node.slice(cursor);
              return out;
            }
          }
        }
        return node;
      }
      if (Array.isArray(node)) {
        return node.map((item, idx) => inspectNode(item, currentPath ? `${currentPath}[${idx}]` : `[${idx}]`));
      }
      if (node && typeof node === 'object') {
        const copy: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          const nextPath = currentPath ? `${currentPath}.${k}` : k;
          if (compiledDenyGlobs.length > 0 && hasDeniedPathToken(k, compiledDenyGlobs)) {
            blockedPaths.push(nextPath);
          }
          if (pii) {
            const keyScan = pii.scan(k);
            for (let i = 0; i < keyScan.matches.length; i += 1) {
              aggregateMatches.push(keyScan.matches[i]);
            }
          }
          copy[k] = inspectNode(v, nextPath);
        }
        return copy;
      }
      return node;
    };

    const inspectedArgs = inspectNode(args, '') as T;
    const secretCount = aggregateMatches.filter((m) => m.isSecret).length;
    const piiCount = aggregateMatches.length - secretCount;
    const countsByCategory: StandalonePiiAuditReceipt['countsByCategory'] = {};
    const ruleIds = new Set<string>();
    for (const m of aggregateMatches) {
      countsByCategory[m.category] = (countsByCategory[m.category] ?? 0) + 1;
      ruleIds.add(m.ruleId);
    }
    const receipt: StandalonePiiAuditReceipt = {
      totalMatches: aggregateMatches.length,
      secretCount,
      piiCount,
      countsByCategory,
      ruleIds: Array.from(ruleIds),
      processingMs: 0,
      tier: 'tier0-deterministic',
      mode,
    };

    if (blockedPaths.length > 0) {
      const action = mode === 'dry-run' ? 'flag' : 'block';
      emitAudit({ boundary: 'tool_call', toolName, action, reasonCode: 'TOOL_DENY_PATH', receipt });
      return {
        args,
        action,
        blocked: mode === 'enforce',
        reasonCode: 'TOOL_DENY_PATH',
        blockedPaths,
        restoredCount: 0,
        receipt,
      };
    }

    if (
      (boundaryAction === 'block' && aggregateMatches.length > 0) ||
      (boundaryAction === 'block_secrets' && secretCount > 0)
    ) {
      const action = mode === 'dry-run' ? 'flag' : 'block';
      const reasonCode = secretCount > 0 ? 'TOOL_SECRET_BLOCKED' : 'TOOL_SENSITIVE_BLOCKED';
      emitAudit({ boundary: 'tool_call', toolName, action, reasonCode, receipt });
      return {
        args,
        action,
        blocked: mode === 'enforce',
        reasonCode,
        blockedPaths: [],
        restoredCount: 0,
        receipt,
      };
    }

    // Attempt explicit allowlisted vault restoration if vault is enabled
    if (pii && pii.vault.enabled) {
      const restored = pii.vault.restoreForAuthorizedTool(toolName, inspectedArgs);
      if (restored.blocked) {
        const action = mode === 'dry-run' ? 'flag' : 'block';
        emitAudit({
          boundary: 'tool_call',
          toolName,
          action,
          reasonCode: restored.reasonCode ?? 'VAULT_TOOL_UNAUTHORIZED',
          receipt,
        });
        return {
          args: inspectedArgs,
          action,
          blocked: mode === 'enforce',
          reasonCode: restored.reasonCode ?? 'VAULT_TOOL_UNAUTHORIZED',
          blockedPaths: restored.blockedPaths,
          restoredCount: restored.restoredCount,
          receipt,
        };
      }
      // Re-check deny_paths AFTER vault restoration so restored values cannot smuggle denied filenames (CR #3)
      if (restored.restoredCount > 0 && compiledDenyGlobs.length > 0) {
        const postRestoreDenied: string[] = [];
        collectDeniedPathsInTree(restored.args, compiledDenyGlobs, '', postRestoreDenied);
        if (postRestoreDenied.length > 0) {
          const action = mode === 'dry-run' ? 'flag' : 'block';
          emitAudit({ boundary: 'tool_call', toolName, action, reasonCode: 'TOOL_DENY_PATH', receipt });
          return {
            args: inspectedArgs,
            action,
            blocked: mode === 'enforce',
            reasonCode: 'TOOL_DENY_PATH',
            blockedPaths: postRestoreDenied,
            restoredCount: 0,
            receipt,
          };
        }
      }
      const resolvedAction: GuardToolCallResult<T>['action'] =
        aggregateMatches.length === 0
          ? 'allow'
          : mode === 'dry-run' || boundaryAction === 'flag'
            ? 'flag'
            : boundaryAction === 'redact'
              ? 'redact'
              : 'allow';
      if (restored.restoredCount > 0 || aggregateMatches.length > 0) {
        emitAudit({ boundary: 'tool_call', toolName, action: resolvedAction, receipt });
      }
      return {
        args: restored.args,
        action: resolvedAction,
        blocked: false,
        blockedPaths: [],
        restoredCount: restored.restoredCount,
        receipt,
      };
    }

    if (aggregateMatches.length > 0) {
      const action = mode === 'dry-run' || boundaryAction === 'flag' ? 'flag' : boundaryAction === 'redact' ? 'redact' : 'allow';
      emitAudit({ boundary: 'tool_call', toolName, action, receipt });
      return {
        args: action === 'redact' ? inspectedArgs : args,
        action,
        blocked: false,
        blockedPaths: [],
        restoredCount: 0,
        receipt,
      };
    }

    return {
      args,
      action: 'allow',
      blocked: false,
      blockedPaths: [],
      restoredCount: 0,
      receipt,
    };
  };

  const guardToolOutput = ({ toolName, output }: { toolName: string; output: string }): GuardToolOutputResult => {
    const boundaryAction = policy.boundaries.toolOutput;
    if (!pii || boundaryAction === 'off') {
      return { output, action: 'allow', blocked: false, receipt: emptyReceipt(mode) };
    }
    // Neutralize forged placeholder handles in untrusted tool outputs BEFORE scanning/LLM ingestion (P1-4)
    const escaped = pii.escapeUntrustedPlaceholders(output);
    const res = pii.redact(escaped, { useVault: false, mode });
    if (res.receipt.totalMatches === 0) {
      return { output: escaped, action: 'allow', blocked: false, receipt: res.receipt };
    }
    if (mode === 'dry-run' || boundaryAction === 'flag') {
      emitAudit({ boundary: 'tool_output', toolName, action: 'flag', reasonCode: 'TOOL_OUTPUT_FLAGGED', receipt: res.receipt });
      return { output: escaped, action: 'flag', blocked: false, reasonCode: 'TOOL_OUTPUT_FLAGGED', receipt: res.receipt };
    }
    if (boundaryAction === 'block') {
      emitAudit({ boundary: 'tool_output', toolName, action: 'block', reasonCode: 'TOOL_OUTPUT_BLOCKED', receipt: res.receipt });
      return { output: '', action: 'block', blocked: true, reasonCode: 'TOOL_OUTPUT_BLOCKED', receipt: res.receipt };
    }
    emitAudit({ boundary: 'tool_output', toolName, action: 'redact', reasonCode: 'TOOL_OUTPUT_REDACTED', receipt: res.receipt });
    return {
      output: res.text,
      action: 'redact',
      blocked: false,
      reasonCode: 'TOOL_OUTPUT_REDACTED',
      receipt: res.receipt,
    };
  };

  const buildStreamReceiptCallback = (
    effectiveMode: 'enforce' | 'dry-run',
    effectiveOnDetect: 'redact' | 'block',
    userOnReceipt?: (receipt: StreamGuardReceipt) => void,
  ): ((receipt: StreamGuardReceipt) => void) => {
    return (receipt) => {
      if (receipt.totalMatches > 0) {
        const action =
          effectiveMode === 'dry-run'
            ? 'flag'
            : effectiveOnDetect === 'block'
              ? 'block'
              : 'redact';
        const reasonCode =
          action === 'block'
            ? 'STREAM_BLOCKED'
            : action === 'flag'
              ? 'STREAM_FLAGGED'
              : 'STREAM_REDACTED';
        emitAudit({
          boundary: 'stream_output',
          action,
          reasonCode,
          receipt,
        });
      }
      if (userOnReceipt) userOnReceipt(receipt);
    };
  };

  async function* passthroughStream(
    source: AsyncIterable<string> | ReadableStream<string>,
    streamOpts?: Omit<StreamGuardOptions, 'pii'>,
  ): AsyncGenerator<string, StreamGuardReceipt, void> {
    let chunksIn = 0;
    let chunksOut = 0;
    let charsIn = 0;
    let charsOut = 0;
    const signal = streamOpts?.signal;
    const emitChunk = (chunk: string): void => {
      chunksOut += 1;
      charsOut += chunk.length;
      if (streamOpts?.onChunk) streamOpts.onChunk(chunk);
    };
    if (source && typeof (source as ReadableStream<string>).getReader === 'function') {
      const reader = (source as ReadableStream<string>).getReader();
      let exhausted = false;
      try {
        while (true) {
          if (signal?.aborted) {
            throw signal.reason instanceof Error ? signal.reason : new Error('guardStream aborted');
          }
          const { done, value } = await reader.read();
          if (done) {
            exhausted = true;
            break;
          }
          if (typeof value === 'string') {
            chunksIn += 1;
            charsIn += value.length;
            if (value.length > 0) {
              emitChunk(value);
              yield value;
            }
          }
        }
      } finally {
        if (!exhausted) void reader.cancel(signal?.reason).catch(() => undefined);
        reader.releaseLock();
      }
    } else {
      for await (const chunk of source as AsyncIterable<string>) {
        if (signal?.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error('guardStream aborted');
        }
        if (typeof chunk === 'string') {
          chunksIn += 1;
          charsIn += chunk.length;
          if (chunk.length > 0) {
            emitChunk(chunk);
            yield chunk;
          }
        }
      }
    }
    const receipt: StreamGuardReceipt = {
      chunksIn,
      chunksOut,
      charsIn,
      charsOut,
      totalMatches: 0,
      secretCount: 0,
      piiCount: 0,
      countsByCategory: {},
      overflowDrains: 0,
      processingMs: 0,
      mode: streamOpts?.mode ?? mode,
    };
    if (streamOpts?.onReceipt) streamOpts.onReceipt(receipt);
    return receipt;
  }

  const runGuardStream = (
    source: AsyncIterable<string> | ReadableStream<string>,
    streamOpts?: Omit<StreamGuardOptions, 'pii'>,
  ): AsyncGenerator<string, StreamGuardReceipt, void> => {
    if (!pii || policy.boundaries.streamOutput === 'off') {
      return passthroughStream(source, streamOpts);
    }
    const effectiveMode =
      policy.boundaries.streamOutput === 'flag'
        ? 'dry-run'
        : streamOpts?.mode ?? mode;
    const effectiveOnDetect: 'redact' | 'block' =
      policy.boundaries.streamOutput === 'block' ? 'block' : streamOpts?.onDetect ?? 'redact';
    return guardStream(source, {
      holdbackChars: policy.piiRedaction.holdbackChars,
      maxTokenChars: policy.piiRedaction.maxTokenChars,
      maxBlockChars: policy.piiRedaction.maxBlockChars,
      ...streamOpts,
      mode: effectiveMode,
      onDetect: effectiveOnDetect,
      pii,
      onReceipt: buildStreamReceiptCallback(effectiveMode, effectiveOnDetect, streamOpts?.onReceipt),
    });
  };

  const toTransformStream = (
    streamOpts?: Omit<StreamGuardOptions, 'pii'>,
  ): TransformStream<string, string> => {
    if (!pii || policy.boundaries.streamOutput === 'off') {
      let chunksIn = 0;
      let chunksOut = 0;
      let charsIn = 0;
      let charsOut = 0;
      return new TransformStream<string, string>({
        transform(chunk, controller) {
          if (typeof chunk === 'string') {
            chunksIn += 1;
            charsIn += chunk.length;
            if (chunk.length > 0) {
              chunksOut += 1;
              charsOut += chunk.length;
              if (streamOpts?.onChunk) streamOpts.onChunk(chunk);
              controller.enqueue(chunk);
            }
          }
        },
        flush() {
          if (streamOpts?.onReceipt) {
            streamOpts.onReceipt({
              chunksIn,
              chunksOut,
              charsIn,
              charsOut,
              totalMatches: 0,
              secretCount: 0,
              piiCount: 0,
              countsByCategory: {},
              overflowDrains: 0,
              processingMs: 0,
              mode: streamOpts?.mode ?? mode,
            });
          }
        },
      });
    }
    const effectiveMode =
      policy.boundaries.streamOutput === 'flag'
        ? 'dry-run'
        : streamOpts?.mode ?? mode;
    const effectiveOnDetect: 'redact' | 'block' =
      policy.boundaries.streamOutput === 'block' ? 'block' : streamOpts?.onDetect ?? 'redact';
    return createGuardTransformStream({
      holdbackChars: policy.piiRedaction.holdbackChars,
      maxTokenChars: policy.piiRedaction.maxTokenChars,
      maxBlockChars: policy.piiRedaction.maxBlockChars,
      ...streamOpts,
      mode: effectiveMode,
      onDetect: effectiveOnDetect,
      pii,
      onReceipt: buildStreamReceiptCallback(effectiveMode, effectiveOnDetect, streamOpts?.onReceipt),
    });
  };

  const guardMemoryWrite = async (input: PremiseCheckTurnInput): Promise<GuardMemoryWriteResult> => {
    const boundaryAction = policy.boundaries.memoryWrite;
    const rawUserMsg = typeof input.userMessage === 'string' ? input.userMessage : (input.message ?? '');

    if (boundaryAction === 'block' && mode === 'enforce') {
      const draftText =
        typeof input.draftReply === 'string'
          ? input.draftReply
          : await input.generateDraft(input.signal ?? new AbortController().signal);
      const reply = pii ? scrubUnindexedForPersistence(draftText, pii) : draftText;
      const piiReceipt = pii ? pii.scan(`${rawUserMsg}\n${draftText}`).receipt : emptyReceipt(mode);
      emitAudit({ boundary: 'memory_write', action: 'block', allowMemoryWrite: false, receipt: piiReceipt });
      return {
        reply,
        allowMemoryWrite: false,
        messagesToPersist: [],
        piiReceipt,
        action: 'block',
      };
    }

    // Step 1: Secret scrubbing + consistent per-turn value-stable PII pseudonymization BEFORE any remote LLM call (P1-5 & P1-6)
    const pseudo = pii ? createTurnPseudonymizer(pii) : null;
    const safeUserMessage = pseudo ? pseudo.pseudonymize(rawUserMsg) : rawUserMsg;
    const safeRecord = pseudo ? pseudonymizeRecordSource(input.record, pseudo.pseudonymize) : input.record;
    const safeMemories = pseudo ? pseudonymizeRecordSource(input.memories, pseudo.pseudonymize) : input.memories;
    const safeEvidence = pseudo ? pseudonymizeRecordSource(input.evidence, pseudo.pseudonymize) : input.evidence;
    const safeHistory = pseudo ? pseudonymizeHistory(input.history, pseudo.pseudonymize) : input.history;
    const safeRecent = pseudo ? pseudonymizeHistory(input.recentMessages, pseudo.pseudonymize) : input.recentMessages;

    if (premise && boundaryAction === 'verify_and_redact') {
      const resolvedVerdict = input.verdict !== undefined ? await input.verdict : undefined;
      const safeVerdict =
        pseudo && resolvedVerdict
          ? {
              ...resolvedVerdict,
              ...(typeof resolvedVerdict.disputedClaim === 'string'
                ? { disputedClaim: pseudo.pseudonymize(resolvedVerdict.disputedClaim) }
                : {}),
              ...(typeof resolvedVerdict.groundedFact === 'string'
                ? { groundedFact: pseudo.pseudonymize(resolvedVerdict.groundedFact) }
                : {}),
              ...(typeof resolvedVerdict.contradictingQuote === 'string'
                ? { contradictingQuote: pseudo.pseudonymize(resolvedVerdict.contradictingQuote) }
                : {}),
              ...(typeof resolvedVerdict.reason === 'string'
                ? { reason: pseudo.pseudonymize(resolvedVerdict.reason) }
                : {}),
            }
          : resolvedVerdict;

      let capturedRawDraft = typeof input.draftReply === 'string' ? input.draftReply : '';

      const sharedOverrides = {
        userMessage: safeUserMessage,
        ...(safeRecord !== undefined ? { record: safeRecord } : {}),
        ...(safeMemories !== undefined ? { memories: safeMemories } : {}),
        ...(safeEvidence !== undefined ? { evidence: safeEvidence } : {}),
        ...(safeHistory !== undefined ? { history: safeHistory } : {}),
        ...(safeRecent !== undefined ? { recentMessages: safeRecent } : {}),
        ...(safeVerdict !== undefined ? { verdict: safeVerdict } : {}),
      };
      const premiseInput: PremiseCheckTurnInput =
        typeof input.draftReply === 'string'
          ? {
              ...input,
              ...sharedOverrides,
              draftReply: pseudo ? pseudo.pseudonymize(input.draftReply) : input.draftReply,
            }
          : {
              ...input,
              ...sharedOverrides,
              generateDraft: async (sig: AbortSignal) => {
                const rawDraft = await input.generateDraft(sig);
                capturedRawDraft = rawDraft;
                return pseudo ? pseudo.pseudonymize(rawDraft) : rawDraft;
              },
            };

      const checked = await premise.check(premiseInput);
      const piiReceipt = pii ? pii.scan(`${rawUserMsg}\n${capturedRawDraft || checked.reply}`).receipt : emptyReceipt(mode);

      // Step 2: Enforce mode normalizes ALL text-bearing fields to unindexed placeholders;
      // dry-run mode stays strictly observe-only and preserves original user/draft text (CR #5).
      const scrubOpt = (val: string | undefined): string | undefined =>
        typeof val === 'string' && pii && mode === 'enforce' ? scrubUnindexedForPersistence(val, pii) : val;
      const finalReply =
        mode === 'dry-run'
          ? capturedRawDraft
          : pii
            ? scrubUnindexedForPersistence(checked.reply, pii)
            : checked.reply;
      const allowMemoryWrite = mode === 'dry-run' ? true : checked.allowMemoryWrite;
      const messagesToPersist: PremiseMemoryMessage[] =
        mode === 'dry-run'
          ? [
              { role: 'user', content: rawUserMsg },
              { role: 'assistant', content: capturedRawDraft },
            ]
          : allowMemoryWrite
            ? checked.memory.messages.map((m) => ({
                role: m.role,
                content: pii ? scrubUnindexedForPersistence(m.content, pii) : m.content,
              }))
            : [];
      const sanitizedChecked: PremiseCheckResult =
        pii && mode === 'enforce'
          ? {
              ...checked,
              reply: finalReply,
              text: scrubUnindexedForPersistence(checked.text, pii),
              messagesToPersist,
              memory: {
                ...checked.memory,
                messages: messagesToPersist,
                ...(checked.memory.checkedAssistantMessage
                  ? {
                      checkedAssistantMessage: {
                        ...checked.memory.checkedAssistantMessage,
                        content: scrubUnindexedForPersistence(checked.memory.checkedAssistantMessage.content, pii),
                      },
                    }
                  : {}),
                ...(checked.memory.replaces
                  ? {
                      replaces: {
                        ...checked.memory.replaces,
                        quote: scrubUnindexedForPersistence(checked.memory.replaces.quote, pii),
                      },
                    }
                  : {}),
              },
              ...(checked.verdict
                ? {
                    verdict: {
                      ...checked.verdict,
                      disputedClaim: scrubOpt(checked.verdict.disputedClaim),
                      groundedFact: scrubOpt(checked.verdict.groundedFact),
                      contradictingQuote: scrubOpt(checked.verdict.contradictingQuote),
                      reason: scrubOpt(checked.verdict.reason),
                    },
                  }
                : {}),
            }
          : checked;

      const action =
        !allowMemoryWrite
          ? 'block'
          : piiReceipt.totalMatches > 0 || checked.rewritten
            ? mode === 'dry-run'
              ? 'flag'
              : 'redact'
            : 'allow';

      emitAudit({
        boundary: 'memory_write',
        action,
        allowMemoryWrite,
        reasonCode: !allowMemoryWrite ? `PREMISE_${checked.status.toUpperCase()}` : undefined,
        receipt: piiReceipt,
      });

      return {
        reply: finalReply,
        allowMemoryWrite,
        messagesToPersist,
        premise: sanitizedChecked,
        piiReceipt,
        action,
      };
    }

    // Policy requires premise verification, but caller omitted `premise` verifier: fail closed in enforce mode!
    if (
      !premise &&
      options.premise !== false &&
      policy.premiseGuard.enabled &&
      boundaryAction === 'verify_and_redact'
    ) {
      const rawDraft =
        typeof input.draftReply === 'string'
          ? input.draftReply
          : await input.generateDraft(input.signal ?? new AbortController().signal);
      const piiReceipt = pii ? pii.scan(`${rawUserMsg}\n${rawDraft}`).receipt : emptyReceipt(mode);
      const safeReply = pii && mode === 'enforce' ? scrubUnindexedForPersistence(rawDraft, pii) : rawDraft;
      if (mode === 'enforce') {
        emitAudit({
          boundary: 'memory_write',
          action: 'block',
          allowMemoryWrite: false,
          reasonCode: 'PREMISE_VERIFIER_UNCONFIGURED',
          receipt: piiReceipt,
        });
        return {
          reply: safeReply,
          allowMemoryWrite: false,
          messagesToPersist: [],
          piiReceipt,
          action: 'block',
        };
      }
      emitAudit({
        boundary: 'memory_write',
        action: 'flag',
        allowMemoryWrite: true,
        reasonCode: 'PREMISE_VERIFIER_UNCONFIGURED',
        receipt: piiReceipt,
      });
      return {
        reply: rawDraft,
        allowMemoryWrite: true,
        messagesToPersist: [
          { role: 'user', content: rawUserMsg },
          { role: 'assistant', content: rawDraft },
        ],
        piiReceipt,
        action: 'flag',
      };
    }

    // Premise guard explicitly disabled (`premise: false`, `premise_guard.enabled: false`, or `memory_write: redact`): PII-only scrubbing
    const rawDraft =
      typeof input.draftReply === 'string'
        ? input.draftReply
        : await input.generateDraft(input.signal ?? new AbortController().signal);
    const piiReceipt = pii ? pii.scan(`${rawUserMsg}\n${rawDraft}`).receipt : emptyReceipt(mode);
    const persistUser = pii && mode === 'enforce' && boundaryAction !== 'off' && boundaryAction !== 'flag'
      ? scrubUnindexedForPersistence(rawUserMsg, pii)
      : rawUserMsg;
    const persistReply = pii && mode === 'enforce' && boundaryAction !== 'off' && boundaryAction !== 'flag'
      ? scrubUnindexedForPersistence(rawDraft, pii)
      : rawDraft;
    const action =
      piiReceipt.totalMatches === 0
        ? 'allow'
        : mode === 'dry-run' || boundaryAction === 'flag'
          ? 'flag'
          : 'redact';

    emitAudit({ boundary: 'memory_write', action, allowMemoryWrite: true, receipt: piiReceipt });

    return {
      reply: persistReply,
      allowMemoryWrite: true,
      messagesToPersist: [
        { role: 'user', content: persistUser },
        { role: 'assistant', content: persistReply },
      ],
      piiReceipt,
      action,
    };
  };

  return {
    policy,
    mode,
    pii,
    premise,
    guardInput,
    guardToolCall,
    guardToolOutput,
    guardStream: runGuardStream,
    toTransformStream,
    guardMemoryWrite,
    getVault: () => pii?.vault ?? null,
    clearSession: () => {
      pii?.vault.clear();
    },
  };
}
