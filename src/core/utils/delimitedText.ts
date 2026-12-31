/**
 * Replace complete, non-overlapping spans between two literal markers.
 * A closing marker always belongs to the first opening marker before it.
 */
export function replaceDelimited(
  text: string,
  open: string,
  close: string,
  replace: (body: string) => string,
): string {
  if (!open || !close) return text;
  const parts: string[] = [];
  let kept = 0;
  for (;;) {
    const start = text.indexOf(open, kept);
    if (start < 0) break;
    const body = start + open.length;
    const end = text.indexOf(close, body);
    if (end < 0) break;
    parts.push(text.slice(kept, start), replace(text.slice(body, end)));
    kept = end + close.length;
  }
  return parts.join('') + text.slice(kept);
}
