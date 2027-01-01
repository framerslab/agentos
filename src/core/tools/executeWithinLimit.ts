import { GMIErrorCode } from '../utils/errors.js';
import { optionalTimeLimitMs } from '../utils/timeLimit.js';
import type { ITool, ToolExecutionContext, ToolExecutionResult } from './ITool.js';

/**
 * Runs a tool and ends the wait for it at its own `executionTimeoutMs`, else at `fallbackMs`, which also stands for a
 * negative value or `NaN`. At the limit the tool's `context.signal` aborts and the call is answered as timed out. The
 * tool itself may still be running.
 *
 * @param name - The name the call used, for the answer.
 * @internal
 */
export async function executeWithinLimit(
  tool: ITool,
  args: any,
  context: ToolExecutionContext,
  name: string,
  fallbackMs?: number,
): Promise<ToolExecutionResult> {
  const own = tool.executionTimeoutMs;
  const timeoutMs = typeof own === 'number' && own >= 0 ? own : fallbackMs;
  const delay = optionalTimeLimitMs(timeoutMs);
  if (delay === undefined) return tool.execute(args, context);
  const expiry = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ToolExecutionResult>((resolve) => {
    timer = setTimeout(() => {
      // Settled first, so a tool that answers on the abort cannot replace the timeout.
      resolve({
        success: false,
        error: `Tool '${name}' did not answer within ${timeoutMs} ms; it may still be running.`,
        details: { toolName: name, code: GMIErrorCode.TIMEOUT, timeoutMs },
      });
      expiry.abort();
    }, delay);
  });
  const signal = context.signal ? AbortSignal.any([context.signal, expiry.signal]) : expiry.signal;
  try {
    return await Promise.race([tool.execute(args, { ...context, signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
