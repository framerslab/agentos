import type { GMIPausedTurn } from '../../cognition/substrate/IGMI';

/** Separate two steps unless the model already supplied whitespace at their boundary. */
export function stepGap(before: string, next: string): '' | '\n\n' {
  return before && !/\s$/.test(before) && !/^\s/.test(next) ? '\n\n' : '';
}

/** The released assistant steps of this turn, including those before each pause. */
export function wholeTurnText(turn: GMIPausedTurn | undefined, reply: string): string {
  if (!turn) return reply;
  let text = '';
  for (const message of turn.messages) {
    if (message.role !== 'assistant' || typeof message.content !== 'string' || !message.content) continue;
    text += stepGap(text, message.content) + message.content;
  }
  return reply ? text + stepGap(text, reply) + reply : text;
}
