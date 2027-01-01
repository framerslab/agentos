/**
 * @module memory/suppression/guardMemoryProvider
 *
 * A host's own memory provider, checked against the forgotten-user ledger before each write and each recall.
 */
import type { AgentMemoryProvider } from '../../../api/agent.js';
import { memoryLog } from '../log.js';
import type { ForgottenLedger, SuppressionSubject } from './ForgottenLedger.js';

/**
 * A memory provider whose `observe` and `getContext` ask the ledger first: for a forgotten subject `observe` files
 * nothing (one `memory.write_refused` line) and answers a `skipped` entry with the reason `forgotten`, and
 * `getContext` answers null. For anyone else `observe` resolves with what the provider's own resolves with, so a
 * session turn's `memoryWrite` reads the same through the guard. The provider's own store is its own: a deletion names
 * it as not reached.
 *
 * A ledger that cannot match every tombstone key treats every subject as forgotten.
 * A reader with only `isForgotten` uses that answer alone. A call with no hook context goes to the provider as it is.
 *
 * @param provider - The host's provider.
 * @param ledger - The ledger of the store the host's deletions write to.
 * @returns A provider with the same hooks the given one has.
 */
export function guardMemoryProvider(
  provider: AgentMemoryProvider,
  ledger: Pick<ForgottenLedger, 'isForgotten'> & Partial<Pick<ForgottenLedger, 'suppressionOf'>>,
): AgentMemoryProvider {
  const suppressed = async (subject: SuppressionSubject): Promise<boolean> =>
    ledger.suppressionOf ? (await ledger.suppressionOf(subject)) !== 'clear' : await ledger.isForgotten(subject);
  const guarded: AgentMemoryProvider = {};
  const observe = provider.observe?.bind(provider);
  if (observe) {
    guarded.observe = async (role, text, context) => {
      if (context && (await suppressed(context.subject))) {
        memoryLog.warn('memory.write_refused', { reason: 'forgotten' });
        return { role, outcome: 'skipped', reason: 'forgotten' };
      }
      return observe(role, text, context);
    };
  }
  const getContext = provider.getContext?.bind(provider);
  if (getContext) {
    guarded.getContext = async (text, options) => {
      const context = options?.context;
      if (context && (await suppressed(context.subject))) return null;
      return getContext(text, options);
    };
  }
  return guarded;
}
