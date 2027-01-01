import { GMIOutputChunkType, type GMIOutput, type GMIOutputChunk } from './IGMI.js';
import { GMIError, GMIErrorCode } from '../../core/utils/errors.js';

/** Rebuilds the turn's error from the error chunk and the returned output. */
function turnError(details: Record<string, unknown> | undefined, output: GMIOutput['error'], content: unknown): GMIError {
  const text = (key: 'name' | 'message' | 'code' | 'stack'): string | undefined => {
    const value = details?.[key];
    return typeof value === 'string' ? value : undefined;
  };
  const code = text('code') ?? output?.code ?? GMIErrorCode.GMI_PROCESSING_ERROR;
  const message = text('message') ?? output?.message ?? (typeof content === 'string' ? content : 'The turn failed.');
  const error = new GMIError(message, code, output?.details ?? details?.details);
  const name = text('name');
  if (name) error.name = name;
  const stack = text('stack');
  if (stack) error.stack = stack;
  return error;
}

/**
 * Reads a turn through its return value. A failed turn can still report usage.
 * @internal
 */
export async function readGmiTurn(
  stream: AsyncGenerator<GMIOutputChunk, GMIOutput, undefined>,
  onChunk?: (chunk: GMIOutputChunk) => void,
): Promise<{ text: string; output?: GMIOutput; failure?: GMIError }> {
  let streamed = '';
  let error: GMIOutputChunk | undefined;
  for (;;) {
    const next = await stream.next();
    if (next.done) {
      const output = next.value;
      return {
        text: output?.responseText ?? streamed,
        output,
        failure: error || output?.error ? turnError(error?.errorDetails, output?.error, error?.content) : undefined,
      };
    }
    const chunk = next.value;
    if (chunk.type === GMIOutputChunkType.TEXT_DELTA && typeof chunk.content === 'string') {
      streamed += chunk.content;
    } else if (chunk.type === GMIOutputChunkType.ERROR) {
      error = chunk;
    }
    onChunk?.(chunk);
  }
}
