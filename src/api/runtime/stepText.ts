/** Separate two steps unless the model already supplied whitespace at their boundary. */
export function stepGap(before: string, next: string): '' | '\n\n' {
  return before && !/\s$/.test(before) && !/^\s/.test(next) ? '\n\n' : '';
}
