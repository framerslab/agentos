/** The first opening brace through the last closing brace, without balancing them. */
export function bracedText(text: string): string | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  return start >= 0 && end > start ? text.slice(start, end + 1) : null;
}

/** The first fenced reply, with an optional lowercase json label. */
export function inlineFence(text: string): string | null {
  const open = text.indexOf('```');
  if (open < 0) return null;
  const start = open + (text.startsWith('json', open + 3) ? 7 : 3);
  const end = text.indexOf('```', start);
  return end < 0 ? null : text.slice(start, end).trim();
}

/** What a JSON fence holds, when it has its own line at each end. */
export function multilineFence(text: string): string | null {
  const open = /```(?:json)?\s*\n/.exec(text);
  if (!open) return null;
  const start = open.index + open[0].length;
  // Only whitespace immediately before a candidate fence can indent it.
  for (let end = text.indexOf('```', start); end >= 0; end = text.indexOf('```', end + 3)) {
    let i = end - 1;
    while (i >= start && /\s/.test(text[i])) {
      if (text[i] === '\n') return text.slice(start, i).trim();
      i--;
    }
  }
  return null;
}

/** Remove each thinking block through its first closing tag, leaving an unfinished block intact. */
export function withoutThinking(text: string): string {
  const parts: string[] = [];
  let kept = 0;
  let open = -1;
  for (const tag of text.matchAll(/<\/?thinking>/gi)) {
    if (tag[0][1] !== '/') {
      if (open < 0) open = tag.index!;
    } else if (open >= 0) {
      parts.push(text.slice(kept, open));
      kept = tag.index! + tag[0].length;
      open = -1;
    }
  }
  return parts.join('') + text.slice(kept);
}
