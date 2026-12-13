/**
 * @file premiseTurnContext.ts
 * Async-local active-turn accounting and serving-route context for the
 * automatic `PremiseContradictionGuardrail` verifier on the GMI runtime.
 *
 * Scoped strictly around `guards.judgeReply()` inside `runGmiTurn()` so
 * automatic verifier completions:
 * - check and reserve/charge against the active turn's `SpendBudget` (including
 *   per-turn budgets and combined seat+agent budgets on launched agency seats),
 * - record usage to the turn's `usageLedger`, `accountIdOf`, and `onUsage`
 *   tallies, and
 * - follow the provider/model hop that actually served the turn's reply unless
 *   the caller explicitly pinned `premiseGuard.llm.provider` / `model`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TokenUsage } from '../generateText.js';
import type { LlmUsageAccountResolver } from '../observers.js';
import type { SpendBudget } from './spendBudget.js';
import type { AgentOSUsageLedgerOptions } from './usageLedger.js';

/** Active GMI turn accounting and serving-route context for automatic premise verification calls. */
export interface PremiseTurnContext {
  /** Active spend budget for the turn (agent, per-turn, or combined seat+agent budget). */
  budget?: SpendBudget;
  /** Usage ledger options for the turn. */
  usageLedger?: AgentOSUsageLedgerOptions;
  /** Usage account resolver for the turn. */
  accountIdOf?: LlmUsageAccountResolver;
  /** Records the verifier call's usage into session, agent, and seat tallies. */
  onUsage?: (usage: TokenUsage) => void;
  /** Provider id that actually served the turn's reply (after router / fallback hops). */
  providerId?: string;
  /** Model id that actually served the turn's reply (after router / fallback hops). */
  modelId?: string;
}

const premiseTurnStorage = new AsyncLocalStorage<PremiseTurnContext>();

/** Runs `fn` with the active turn's accounting and serving-route context visible to the automatic verifier. */
export function withPremiseTurnContext<T>(ctx: PremiseTurnContext, fn: () => T): T {
  return premiseTurnStorage.run(ctx, fn);
}

/** Returns the active turn's accounting and serving-route context when evaluating a GMI turn reply. */
export function currentPremiseTurnContext(): PremiseTurnContext | undefined {
  return premiseTurnStorage.getStore();
}
