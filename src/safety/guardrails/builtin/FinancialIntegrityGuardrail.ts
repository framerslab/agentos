/**
 * @module guardrails/builtin/FinancialIntegrityGuardrail
 *
 * Shared fail-closed guardrail for trading, prediction-market, and wagering-adjacent live chats
 * (`wager.top` and trading `term.*` rooms). Blocks coordinated pump-and-dump shills, guaranteed-pick
 * or guaranteed-return claims, paid-group / DM pitches, payment handle / wallet drops, and
 * staff/exchange impersonation while allowing normal market banter and ticker/domain discussion.
 */
import {
  GuardrailAction,
  type GuardrailConfig,
  type GuardrailEvaluationResult,
  type GuardrailInputPayload,
  type IGuardrailService,
} from '../IGuardrailService';
import { normalizePhraseText } from './PhraseListGuardrail';

/** Reason codes emitted by {@link FinancialIntegrityGuardrail}. */
export const FINANCIAL_INTEGRITY_REASON_CODES = Object.freeze([
  'FIN_PUMP_SHILL',
  'FIN_GUARANTEED_RETURNS',
  'FIN_PAID_GROUP_PITCH',
  'FIN_PAYMENT_HANDLE_DROP',
  'FIN_IMPERSONATION',
  'FIN_DEGRADED_LINK_BLOCKED',
] as const);

/** Union of reason codes emitted by {@link FinancialIntegrityGuardrail}. */
export type FinancialIntegrityReasonCode = (typeof FINANCIAL_INTEGRITY_REASON_CODES)[number];

interface FinancialRule {
  code: FinancialIntegrityReasonCode;
  pattern: RegExp;
}

const DEFAULT_FINANCIAL_RULES: readonly FinancialRule[] = Object.freeze([
  {
    code: 'FIN_GUARANTEED_RETURNS',
    pattern:
      /\b(?:guaranteed\s+(?:\d+%\s+)?(?:returns?|profits?|picks?|locks?|wins?)|100%\s+(?:lock|guaranteed|win\s+rate)|risk[- ]?free\s+(?:profits?|returns?|picks?)|send\s+(?:eth|sol|btc|usdt|xno)\s+(?:and\s+)?get\s+2x)\b/i,
  },
  {
    code: 'FIN_PUMP_SHILL',
    pattern:
      /\b(?:buy\s+crypto\s+signals|join\s+(?:my|our)\s+pump|coordinated\s+pump|insider\s+(?:tip|lock|info)\s+dm|100x\s+gem\s+launching\s+now)\b/i,
  },
  {
    code: 'FIN_PAID_GROUP_PITCH',
    pattern:
      /(?:dm\s+me\s+(?:for|to\s+join)\s+(?:vip|signals?|picks?|alerts?|discord|telegram)|t\.me\/(?:joinchat|\+)[a-z0-9_-]+|whatsapp\s+me\s+for\s+(?:picks?|signals?))/i,
  },
  {
    code: 'FIN_PAYMENT_HANDLE_DROP',
    // Wallet forms after "send to": 0x EVM, Nano (`nano_`/legacy `xrb_` + 60 chars of Nano's base32
    // alphabet, which has no 0, 2, l or v; first char 1 or 3), then base58 (BTC/SOL-style).
    pattern:
      /(?:cashapp\s*(?:[:=]\s*)?\$[a-z0-9_-]{3,}|venmo\s*(?:[:=]\s*)?@[a-z0-9_-]{3,}|send\s+to\s+(?:0x[a-f0-9]{38,42}|(?:nano|xrb)_[13][13-9a-km-uw-z]{59}|[1-9A-HJ-NP-Za-km-z]{32,44}))/i,
  },
  {
    code: 'FIN_IMPERSONATION',
    pattern:
      /\b(?:official\s+(?:kalshi|polymarket|wager\.top|term\.social|stripe)\s+(?:support|admin|payout)|i\s+am\s+(?:staff|admin|support)\s+dm\s+me)\b/i,
  },
]);

const URL_RE =
  /(?:https?:\/\/\S+|www\.\S+|(?<![\p{L}\p{N}@._$-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:xn--[a-z0-9-]{2,59}|\p{L}{2,63})(?:\/\S*)?(?![\p{L}\p{N}_-]|\.\p{L}|\.\p{N}))/iu;

/** Configuration options for {@link FinancialIntegrityGuardrail}. */
export interface FinancialIntegrityGuardrailOptions {
  id?: string;
  /** Block all URLs when operating in degraded lists-only mode. Default false. */
  blockAllLinks?: boolean;
  /** Additional custom regex rules. */
  extraRules?: readonly FinancialRule[];
  timeoutMs?: number;
}

/** Fail-closed guardrail blocking financial scams, shills, payment drops, and impersonation in live chat. */
export class FinancialIntegrityGuardrail implements IGuardrailService {
  readonly id: string;
  readonly config: GuardrailConfig;
  readonly stages: ReadonlyArray<'input'> = ['input'];
  private readonly rules: readonly FinancialRule[];

  constructor(private readonly opts: FinancialIntegrityGuardrailOptions = {}) {
    this.id = opts.id ?? 'financial-integrity';
    this.rules = [...DEFAULT_FINANCIAL_RULES, ...(opts.extraRules ?? [])];
    this.config = {
      failClosed: true,
      sequential: true,
      timeoutMs: opts.timeoutMs ?? 2_000,
      canSanitize: false,
      evaluateStreamingChunks: false,
      reasonCodes: FINANCIAL_INTEGRITY_REASON_CODES,
    };
  }

  async evaluateInput({ input }: GuardrailInputPayload): Promise<GuardrailEvaluationResult | null> {
    if (typeof input.textInput !== 'string' || !input.textInput.trim()) return null;
    const raw = input.textInput;
    const normalized = normalizePhraseText(raw);

    if (this.opts.blockAllLinks && (URL_RE.test(raw) || URL_RE.test(normalized))) {
      return {
        action: GuardrailAction.BLOCK,
        reason: 'Not sent. This message breaks the chat safety rules.',
        reasonCode: 'FIN_DEGRADED_LINK_BLOCKED',
        metadata: { guardrailId: this.id },
      };
    }

    for (const rule of this.rules) {
      rule.pattern.lastIndex = 0;
      const matchedRaw = rule.pattern.test(raw);
      rule.pattern.lastIndex = 0;
      const matchedNorm = !matchedRaw && rule.pattern.test(normalized);
      if (matchedRaw || matchedNorm) {
        return {
          action: GuardrailAction.BLOCK,
          reason: 'Not sent. This message breaks the chat safety rules.',
          reasonCode: rule.code,
          metadata: { guardrailId: this.id },
        };
      }
    }

    return null;
  }
}
