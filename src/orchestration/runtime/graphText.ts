import type { GraphState } from '../ir/types.js';

/** A default model step reads up to 16,000 characters from each section. */
const SECTION_CAP = 16_000;

/** Renders a value as text and marks it if it exceeds the limit. */
export function renderValue(value: unknown, cap: number = SECTION_CAP): string {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value, null, 2) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  return text.length > cap ? `${text.slice(0, cap)}\n[truncated]` : text;
}

/** Omits runtime keys and returns undefined if no entries remain. */
function visiblePartition(partition: unknown): Record<string, unknown> | undefined {
  if (!partition || typeof partition !== 'object' || Array.isArray(partition)) return undefined;
  const entries = Object.entries(partition as Record<string, unknown>).filter(([key]) => !key.startsWith('_'));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * The run as one JSON object for an approval judge: `input`, `results` and `notes`, each left out when it holds
 * nothing. Inside one object a text input cannot pass for a results section. An empty run gives an empty string. A
 * value JSON cannot write (a BigInt, a cycle) throws, so a judge never decides on a run it was not shown.
 */
export function renderRunForJudge(state: Partial<GraphState>): string {
  const { input } = state;
  const results = visiblePartition(state.artifacts);
  const notes = visiblePartition(state.scratch);
  const run = {
    ...(input === undefined || input === null || (typeof input === 'string' && !input.trim()) ? {} : { input }),
    ...(results ? { results } : {}),
    ...(notes ? { notes } : {}),
  };
  return Object.keys(run).length > 0 ? JSON.stringify(run, null, 2) : '';
}

/**
 * A default `gmi` node receives the input, results and notes with each section
 * cut at 16,000 characters. When all three are empty it receives `Begin.`.
 */
export function renderGraphPrompt(state: Partial<GraphState>): string {
  return renderGraphText(state, SECTION_CAP) || 'Begin.';
}

/**
 * Renders the input, results and notes, omitting top-level keys that start with
 * `_` from results and notes. Guards and approval judges pass `Infinity` to read
 * each section in full. An empty run gives an empty string.
 */
export function renderGraphText(state: Partial<GraphState>, cap: number): string {
  const sections: string[] = [];
  const input = state.input;
  if (typeof input === 'string') {
    if (input.trim()) sections.push(renderValue(input, cap));
  } else if (input !== undefined && input !== null) {
    sections.push(`Input:\n${renderValue(input, cap)}`);
  }
  const results = visiblePartition(state.artifacts);
  if (results) sections.push(`Results so far:\n${renderValue(results, cap)}`);
  const notes = visiblePartition(state.scratch);
  if (notes) sections.push(`Notes so far:\n${renderValue(notes, cap)}`);
  return sections.join('\n\n');
}
