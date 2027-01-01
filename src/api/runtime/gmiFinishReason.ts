import type { StepFinishedChunkPayload } from '../../cognition/substrate/IGMI.js';
import { normalizeFinishReason, type FinishReason } from '../../core/llm/providers/finish-reason.js';

/**
 * Why a GMI's step ended. A schema tool supplies the answer itself, and a filter can still cut that answer short.
 *
 * @param calledTools - Whether the step asked for tools. Some providers also report `STOP` when asking for tools.
 */
export function gmiStepFinishReason(step: StepFinishedChunkPayload | undefined, calledTools = false): FinishReason {
  const asked = calledTools && step?.structuredOutput === undefined && !step?.refused;
  const reason = normalizeFinishReason(step?.finishReason, asked);
  return asked && reason === 'stop' ? 'tool-calls' : reason;
}

/**
 * The last step gives the turn its finish reason. If it still asked for tools when the steps ran out,
 * the turn ends with `'tool-calls'`. A refusal cancels the calls.
 */
export function gmiTurnFinishReason(last: StepFinishedChunkPayload | undefined, calledTools: boolean): FinishReason {
  const open = calledTools && last?.structuredOutput === undefined && !last?.refused;
  return open ? 'tool-calls' : gmiStepFinishReason(last);
}
