/**
 * @fileoverview Token-budgeted memory prompt assembly.
 *
 * Carves a token budget from the PromptEngine's RAG context allocation
 * and distributes it across memory sections:
 * - Persistent memory (MEMORY.md)
 * - Working memory scratchpad
 * - Semantic recall results
 * - Recent episodic memories
 * - Prospective alerts (Batch 2)
 * - Graph associations (Batch 2)
 * - Observation notes (Batch 2)
 *
 * Each section's share of the budget is a floor, not a ceiling: budget a
 * section leaves unused (it is empty, or its content is shorter than its
 * share) flows to the sections that still have content, in
 * {@link MEMORY_BUDGET_SPILL_ORDER}. A share set to exactly 0 turns its
 * section off. A line that shows a memory (a retrieved trace, a graph
 * association, the involuntary memory) is rendered whole or not at all: one
 * that does not fit whole in what is left of its section is left out, never
 * cut, and the lines after it are still tried, so its room goes to the next
 * line that fits. Only persistent memory's text, one document and not a ranked
 * memory, is cut to fit, with its own marker. Working memory keeps a run of
 * its leading slots. The assembled context's `lineOutcomes` reports, for
 * every trace the block was given a line for, whether the block shows it and
 * why not when it does not.
 *
 * A first pass fills each section on its share and what the sections before
 * it left unspent. A second pass spends what is still unspent and only adds to
 * the block: it adds lines the first pass left out that now fit whole (and
 * lengthens persistent memory's text when the first pass cut it), so every
 * line the first pass rendered stays, in its section and its order. A trace
 * appears once: a graph association that leads to a trace
 * the block already holds (in Relevant Memories, Recent Experiences or the
 * involuntary memory) is left out of Related Context and its room goes to the
 * next association, and a trace section does not take a trace Related Context
 * already shows through its association.
 *
 * A trace with sourceType `agent_inference` and the tag `assistant` holds the
 * agent's own earlier reply: a GMI files each reply so. The block shows it as
 * a past exchange in the agent's words, never as a fact: as an episodic trace
 * whose content starts `You said: `, in Recent Experiences (in a hybrid block,
 * the one recall section), and the same way as the involuntary memory. The
 * line of what the person said (sourceType `user_statement` whose first tag
 * is the role `user`) starts its text `They said: ` when the words are the
 * person's of the turn the block is for (`MemoryAssemblerInput.person`); no
 * other line carries a speaker.
 *
 * The preamble says how to use each kind of memory, when to answer from
 * memory (when the person asks about something they told the agent or that
 * happened between them), and how to handle a claim about what they told the
 * agent earlier (check the memories, name what they actually said when one
 * disagrees, or say you do not recall it when nothing mentions it). Neither it
 * nor a section header forbids listing or naming a memory.
 *
 * @module agentos/memory/prompt/MemoryPromptAssembler
 */

import type {
  MemoryBudgetAllocation,
  AssembledLineOutcome,
  AssembledMemoryContext,
  MemoryBlockPerson,
  MemoryTrace,
  RecallOutputOrdering,
  ScoredMemoryTrace,
} from '../types.js';
import { readTraceExchangeMetadata } from '../../retrieval/expandNeighborTraces.js';
import type { HexacoTraits } from '../config.js';
import { DEFAULT_BUDGET_ALLOCATION } from '../config.js';
import {
  asShownInMemoryBlock,
  formatMemoryTrace,
  memoryTraceLineLength,
  sliceWholeCodePoints,
  type FormatMemoryTraceOptions,
  type FormattingStyle,
} from './MemoryFormatters.js';

// ---------------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------------

/** Rough token estimate: ~4 chars per token for English text. */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * The assembler's token estimate: about four characters a token, rounded up; 0 for an empty text. The GMI sizes the
 * turn's other retrieved context with it when it clamps the memory block's budget to a model's share.
 */
export const estimateMemoryTokens = (text: string): number => estimateTokens(text ?? '');

// ---------------------------------------------------------------------------
// Personality → formatting style
// ---------------------------------------------------------------------------

const clamp01 = (v: number | undefined): number =>
  v == null ? 0.5 : Math.max(0, Math.min(1, v));

/**
 * Select the memory formatting style based on HEXACO personality traits.
 * Highest trait wins: conscientiousness → structured, openness → narrative,
 * emotionality → emotional. Ties favor structured > narrative > emotional.
 *
 * @param traits - HEXACO personality traits
 * @returns Formatting style for memory trace presentation
 */
function selectFormattingStyle(traits: HexacoTraits): FormattingStyle {
  const c = clamp01(traits.conscientiousness);
  const o = clamp01(traits.openness);
  const e = clamp01(traits.emotionality);

  // Highest trait wins
  if (c >= o && c >= e) return 'structured';
  if (o >= c && o >= e) return 'narrative';
  return 'emotional';
}

/**
 * Build the memory usage preamble that teaches the LLM how to use
 * each memory type differently in its response.
 *
 * This preamble is critical for memory-aware behavior. Without it,
 * LLMs treat all memory sections as flat context.
 *
 * It holds two rules on grounding replies in memory:
 * - Answering from memory: when the person asks about something they told the
 *   agent or that happened between them, answer from the memories, the newest
 *   when two disagree, and say you do not remember only when nothing there
 *   answers. On every other turn the memories shape the reply.
 * - Checking earlier claims (false-premise grounding): when the person claims
 *   they told the agent something earlier, check both the current chat and the
 *   memories with newest-wins precedence; if the latest record disagrees, name
 *   what they said instead of going along, and if neither mentions it, say you
 *   don't recall.
 *
 * Through 0.21.7 the preamble said "Don't announce" and "Never list" instead,
 * words that also covered a turn in which the person asks for what they told
 * the agent. With both rules the preamble stays within its earlier per-style
 * token ceilings (188 / 189 / 193): 183 tokens of four characters in the
 * structured style, 183 in the narrative, 184 in the emotional.
 *
 * Personality variants add style-specific guidance:
 * - Structured (high conscientiousness): logical, organized references
 * - Narrative (high openness): flowing, associative references
 * - Emotional (high emotionality): empathetic, mood-aware references
 *
 * @param traits - HEXACO traits for personality-aware variant selection
 * @returns Formatted preamble string (~183 tokens)
 */
function buildMemoryPreamble(traits: HexacoTraits): string {
  const style = selectFormattingStyle(traits);

  // Personality-specific guidance on how to reference memories in conversation
  const styleGuidance = style === 'structured'
    ? '\nOrganize past knowledge logically and connect facts with clear reasoning.'
    : style === 'narrative'
      ? '\nLet memories flow as stories and creative links between past and present.'
      : '\nLet emotional memories shape your mood and empathy when past struggles resonate.';

  return `## How To Use Your Memories

- **Working Memory**: Active context—use directly.
- **Semantic Recall** & **Episodic**: Let them shape replies naturally.
- **When they ask** about something they told you or that happened between you, answer from these memories, the newest when two disagree. Say you do not remember only when nothing here answers.
- **When they claim they told you something earlier**: Check chat and memories (newest wins). If it disagrees, name what they said rather than going along; if neither mentions it, say you don't recall.
- **Prospective Alerts**: Bring up naturally; bonds set tone, not words; graph adds depth; hedge partials.
${styleGuidance}`;
}

// ---------------------------------------------------------------------------
// Assembler
// ---------------------------------------------------------------------------

export type { AssembledLineOutcome } from '../types.js';

/** A graph association with the id of the trace it leads to. */
export interface MemoryGraphAssociation {
  /** The id of the associated trace. */
  traceId: string;
  /** The association's line, as it appears after the bullet in Related Context. */
  text: string;
}

export interface MemoryAssemblerInput {
  /** Keep persistent notes out of the volatile budget's spill passes. Defaults to false. */
  isolateStaticPrefix?: boolean;
  /** Token ceiling for the persistent section, pinned before hop-specific clamps. */
  staticPrefixMaxTokens?: number;
  /** How to attribute unmarked user statements when sizing and rendering each line. */
  speakerLabelStyle?: FormatMemoryTraceOptions['speakerLabelStyle'];
  /** Token budget for all memory context. */
  totalTokenBudget: number;
  /**
   * Section shares of the budget (fractions; scaled down when they add up to
   * more than 1). A share is a floor for a section with content: budget left
   * unused flows on in {@link MEMORY_BUDGET_SPILL_ORDER}. A share set to
   * exactly 0 turns its section off (no grant and no spill); a key left out,
   * or set to `undefined` or `null`, keeps its default share.
   */
  allocation?: Partial<MemoryBudgetAllocation>;
  /** HEXACO traits for formatting style selection. */
  traits: HexacoTraits;

  // --- Data sources ---
  /**
   * The Active Context section's lines, one a line. `CognitiveMemoryManager.assembleForPrompt` passes none: its working
   * memory holds trace ids without their words, and a line the model cannot read tells it nothing.
   */
  workingMemoryText?: string;
  /**
   * Scored semantic/episodic traces from retrieval. Episodic traces are shown in Recent Experiences, the others in
   * Relevant Memories; a trace with sourceType `agent_inference` and the tag `assistant` (the agent's own reply) is
   * shown as an episodic one whose content starts `You said: `, and the line of a trace with sourceType
   * `user_statement` whose first tag is `user` (what the person said) starts its text `They said: ` when the words
   * are the person's of this turn ({@link MemoryAssemblerInput.person}).
   */
  retrievedTraces?: ScoredMemoryTrace[];
  /**
   * The recall pool of `retrieval: 'hybrid'`, in fused order. When set, the
   * block shows it as one Relevant Memories section, in this order, on the
   * `recall` share (unset: `semanticRecall + recentEpisodic`), with no Recent
   * Experiences section, and `retrievedTraces` is not read.
   */
  recallTraces?: ScoredMemoryTrace[];
  /**
   * Ids among `recallTraces` a memory question reserved room for (`retrieval: 'hybrid'`). Their whole lines are set
   * aside in the recall section first, in their `recallTraces` order (not this list's), while they fit; the other lines
   * fill what is left, in their order. A reserved line takes its place in `recallTraces`, so the caller puts them last
   * to render them last. A reserved line that does not fit whole is left out like any other. Not read without
   * `recallTraces`.
   */
  reservedIds?: string[];
  /** Prospective memory alerts (Batch 2). */
  prospectiveAlerts?: string[];
  /** Reports the indexes of whole reminder lines in the finished block. @internal */
  onRemindersShown?: (indexes: number[]) => void;
  /**
   * Graph association context (Batch 2): lines of text, or associations that
   * carry the id of the trace they lead to. An association whose trace the
   * block already holds (a retrieved trace rendered in Relevant Memories or
   * Recent Experiences, or the involuntary memory) is left out of Related
   * Context; a plain line is never left out for that.
   *
   * Through 0.15.121 the field was `string[]`. Code that reads its elements as
   * strings no longer type-checks; narrow each element first
   * (`typeof item === 'string' ? item : item.text`).
   */
  graphContext?: (string | MemoryGraphAssociation)[];
  /** Observation notes (Batch 2). */
  observationNotes?: string[];
  /** Keep the rendered recall entries for the turn's opt-in receipt. @internal */
  captureRecallEntries?: boolean;
  /**
   * The time each line's age is measured from, in Unix milliseconds; unset is `Date.now()` at the call. The memory
   * manager sets it to a recall's `at`, and a rendering again of the same input for a smaller budget keeps it.
   */
  now?: number;
  /**
   * Whose turn the block is for ({@link MemoryBlockPerson}): a person's line starts `They said: ` only when its words
   * are this turn's person's. The memory manager sets it from a recall's `person`, and a rendering again of the same
   * input for a smaller budget keeps it. Unset: a trace filed for a second user (`turnUserId`) carries no label, and
   * what the person said otherwise does.
   */
  person?: MemoryBlockPerson;
  /** Persistent markdown memory (MEMORY.md contents). */
  persistentMemoryText?: string;

  // --- Cognitive Mechanisms (optional) ---
  /** Optional cognitive mechanisms engine for involuntary recall. */
  mechanismsEngine?: import('../../mechanisms/CognitiveMechanismsEngine.js').CognitiveMechanismsEngine;
  /** All available traces for involuntary recall pool. */
  allTraces?: import('../types.js').MemoryTrace[];
  /** Include traces stamped with `supersededBy` in involuntary recall pool (B1). @default false */
  includeSuperseded?: boolean;
  /**
   * Optional presentation order applied to surviving recall lines AFTER relevance-ordered budget packing.
   * `'chronological'` packs the token budget in relevance order first so top-ranked and newest memories are never
   * evicted by old filler traces, then sorts the selected recall lines ascending by `(createdAt, chunkIndex)`.
   * @default 'relevance'
   */
  orderOutput?: RecallOutputOrdering;
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

/** A section of the block; `recall` is a share of the hybrid block, which renders it in Semantic Recall's place. */
type SectionKey = Exclude<keyof MemoryBudgetAllocation, 'recall'>;

/** The order the sections appear in the block. */
const BLOCK_ORDER: readonly SectionKey[] = [
  'persistentMemory',
  'workingMemory',
  'semanticRecall',
  'recentEpisodic',
  'prospectiveAlerts',
  'graphAssociations',
  'observationNotes',
];

/**
 * The order the sections draw on budget other sections leave unused: the
 * retrieved traces first (Semantic Recall, then Recent Episodic), then the
 * rest in the block's order.
 */
export const MEMORY_BUDGET_SPILL_ORDER: readonly Exclude<keyof MemoryBudgetAllocation, 'recall'>[] = [
  'semanticRecall',
  'recentEpisodic',
  'persistentMemory',
  'workingMemory',
  'prospectiveAlerts',
  'graphAssociations',
  'observationNotes',
];

/**
 * The heading of each section. Code and hosts find the block and its sections by the names (`## Relevant Memories`,
 * `## Recent Experiences`), which never change; the words in parentheses are guidance to the model. Through 0.21.7 the
 * recall headings read "don't announce" and "never list"; they say to answer from the memories when the person asks
 * instead, each at the length it had, so a block's budget arithmetic is what it was.
 */
const HEADERS: Record<SectionKey, string> = {
  persistentMemory: '## Persistent Memory\n',
  workingMemory: '## Active Context (in focus — reference directly)',
  semanticRecall: '## Relevant Memories (facts — use as background; answer when they ask)',
  recentEpisodic: '## Recent Experiences (events — weave in; answer when they ask)',
  prospectiveAlerts: '## Reminders (act on these — bring up naturally)',
  graphAssociations: '## Related Context (connected memories — use for depth)',
  observationNotes: '## Observations',
};

/** The header of the one recall section a hybrid block shows in place of Relevant Memories and Recent Experiences. */
const RECALL_HEADER = '## Relevant Memories (facts and past events, most relevant first — for context; answer when they ask)';
const RECALL_HEADER_CHRONOLOGICAL = '## Relevant Memories (facts and past events, chronological order — for context; answer when they ask)';

const PERSISTENT_TRUNCATED_MARKER = '\n<!-- truncated -->';
const INVOLUNTARY_HEADER = '## Something This Reminds Me Of';
const INVOLUNTARY_PREFIX = '[spontaneous memory] ';
const MEMORY_BLOCK_HEADERS = new Set([
  ...Object.values(HEADERS).map((header) => header.trimEnd()),
  RECALL_HEADER,
  RECALL_HEADER_CHRONOLOGICAL,
  INVOLUNTARY_HEADER,
  '## How To Use Your Memories',
]);

/**
 * Sections are joined with a blank line; each section is charged for the two
 * newline characters before it, so the charges of the parts never add up to
 * less than the estimate of the joined text.
 */
const SECTION_SEPARATOR_CHARS = 2;

/** Characters a section of `header` and `lines` takes, its separator included. */
function sectionChars(header: string, lines: readonly string[]): number {
  if (lines.length === 0) return 0;
  return SECTION_SEPARATOR_CHARS + header.length + lines.reduce((n, line) => n + 1 + line.length, 0);
}

/** A line a section can show. */
interface Candidate {
  /** The id of the trace the line shows: a retrieved trace, or the trace a graph association leads to. */
  id?: string;
  /** Trace timestamp used when rendering surviving recall lines in chronological order. */
  createdAt?: number;
  /** Exchange chunk index used for deterministic within-timestamp chronological tie-breaking. */
  chunkIndex?: number;
  /** The length of the whole line. */
  length: number;
  /** The whole line. */
  whole(): string;
  /**
   * The line shortened to fit `maxChars`, or `''` when no useful cut fits. Only persistent memory's text has one: a
   * line that shows a memory, like every other line, is shown whole or not at all.
   */
  cut?(maxChars: number): string;
}

/** A line a section shows. */
interface ShownLine {
  text: string;
  /** Whether `text` is the whole line. Persistent memory's text, shown cut, can be lengthened in the second pass. */
  whole: boolean;
}

/** A section of the block: its candidate lines, in rank order, and the lines it shows. */
interface Section {
  header: string;
  candidates: readonly Candidate[];
  /** The line shown for each candidate, by index; `undefined` for a candidate the section does not show. */
  shown: (ShownLine | undefined)[];
  /**
   * End the section at the first line that does not fit, so it holds a run of leading lines (working memory's slots,
   * sorted by activation, highest first). Otherwise such a line is skipped for the later ones.
   */
  leadingOnly: boolean;
  /**
   * The most tokens the section was offered, its header and separator included; 0 for a section that was never
   * offered any (it is off, or the budget had none for it). A line left out of a section offered nothing is left out
   * for the budget; one left out of a section offered some did not fit whole in it.
   */
  offered: number;
}

/** A section that shows none of `candidates` yet. */
function createSection(header: string, candidates: readonly Candidate[], leadingOnly = false): Section {
  return { header, candidates, shown: candidates.map(() => undefined), leadingOnly, offered: 0 };
}

/** Characters `section` takes as shown, its separator and header included; 0 when it shows no line. */
function shownChars(section: Section): number {
  let chars = 0;
  let lines = 0;
  for (const line of section.shown) {
    if (!line) continue;
    lines++;
    chars += 1 + line.text.length;
  }
  return lines === 0 ? 0 : SECTION_SEPARATOR_CHARS + section.header.length + chars;
}

/** Tokens `section` takes as shown. */
function shownTokens(section: Section): number {
  return Math.ceil(shownChars(section) / 4);
}

interface OrderedShownEntry {
  index: number;
  candidate: Candidate;
  line: ShownLine;
}

function orderedShownEntries(
  section: Section,
  chronological = false,
): OrderedShownEntry[] {
  const entries: OrderedShownEntry[] = [];
  for (let index = 0; index < section.candidates.length; index++) {
    const line = section.shown[index];
    if (line) {
      entries.push({ index, candidate: section.candidates[index], line });
    }
  }
  if (!chronological || entries.length <= 1) return entries;
  return [...entries].sort((a, b) => {
    const aTime = a.candidate.createdAt ?? 0;
    const bTime = b.candidate.createdAt ?? 0;
    if (aTime !== bTime) return aTime - bTime;
    const aHasChunk = a.candidate.chunkIndex !== undefined ? 0 : 1;
    const bHasChunk = b.candidate.chunkIndex !== undefined ? 0 : 1;
    if (aHasChunk !== bHasChunk) return aHasChunk - bHasChunk;
    if (a.candidate.chunkIndex !== undefined && b.candidate.chunkIndex !== undefined) {
      if (a.candidate.chunkIndex !== b.candidate.chunkIndex) {
        return a.candidate.chunkIndex - b.candidate.chunkIndex;
      }
    }
    return a.index - b.index;
  });
}

/** The trace ids of the lines `section` shows, in rendered order. */
function shownIds(section: Section, chronological = false): string[] {
  return orderedShownEntries(section, chronological).flatMap(({ candidate }) =>
    candidate.id !== undefined ? [candidate.id] : [],
  );
}

/** The sections whose lines show a memory (a retrieved trace, or the trace a graph association leads to), in the block's order. */
const MEMORY_LINE_SECTIONS = ['semanticRecall', 'recentEpisodic', 'graphAssociations'] as const;

/** Tokens of a line of `chars` characters with its newline, about 4 characters a token. */
function lineTokens(chars: number): number {
  return Math.ceil((1 + chars) / 4);
}

/** The section's text: its header, then the lines it shows in rendered order; `''` when it shows none. */
function sectionText(section: Section, chronological = false): string {
  const lines = orderedShownEntries(section, chronological).map(({ line }) => line.text);
  return lines.length === 0 ? '' : `${section.header}\n${lines.join('\n')}`;
}

/**
 * Finds the original trace IDs with an unambiguous, unchanged entry in the sent memory sections.
 *
 * A block that reaches the model whole, on lines of its own, shows every entry it rendered, two identical entries
 * included. The rest of the text is read line by line: under a memory section's header, a complete rendered entry of
 * that section is matched first, longest first, so a rule or a heading inside a multiline entry is never read as the
 * end of its section. Read that way, an entry counts when it is its section's only rendering of that text and the text
 * was sent once.
 *
 * @internal
 */
export function shownRecallTraceIds(context: AssembledMemoryContext, textParts: readonly string[]): Set<string> {
  // Remove the whole block first. Its suffix is part of the same rendering, never a second copy.
  const blocks = [...new Set([context.contextText.trim(), context.volatileSuffixText?.trim() ?? ''].filter(Boolean))];
  const rendered = context.renderedRecallSections;
  // Managers with a custom assembler can still report IDs when their entire block survives.
  if (!rendered) {
    return blocks.some((block) => textParts.some((text) => text.includes(block)))
      ? new Set(context.shownTexts?.map(({ id }) => id))
      : new Set();
  }

  // The block sent whole, wherever it sits: the application note's opening line and the person's words, or other
  // retrieved context after a horizontal rule, can stand around it.
  let intactBlocks = 0;
  const rest = textParts.map((part) => blocks.reduce((text, block) => {
    let kept = '';
    let from = 0;
    let at = text.indexOf(block);
    while (at >= 0) {
      const end = at + block.length;
      if ((at === 0 || text[at - 1] === '\n') && (end === text.length || text[end] === '\n')) {
        intactBlocks += 1;
        kept += `${text.slice(from, at)}\n`;
        from = end;
        at = text.indexOf(block, end);
      } else {
        at = text.indexOf(block, at + 1);
      }
    }
    return kept + text.slice(from);
  }, part));

  const entryTexts = new Map(rendered.map(({ header, entries }) => [
    header,
    [...new Set(entries.map(({ text }) => text).filter(Boolean))].sort((a, b) => b.length - a.length),
  ]));
  const sent = new Map<string, Map<string, number>>();
  for (const text of rest) {
    let header: string | undefined;
    for (let start = 0; start < text.length;) {
      const texts = header === undefined ? undefined : entryTexts.get(header);
      const entry = texts?.find((candidate) =>
        text.startsWith(candidate, start) && (start + candidate.length === text.length || text[start + candidate.length] === '\n'),
      );
      if (entry !== undefined) {
        const counts = sent.get(header!) ?? new Map<string, number>();
        counts.set(entry, (counts.get(entry) ?? 0) + 1);
        sent.set(header!, counts);
        start += entry.length + 1;
        continue;
      }
      const newline = text.indexOf('\n', start);
      const end = newline < 0 ? text.length : newline;
      const line = text.slice(start, end);
      if (MEMORY_BLOCK_HEADERS.has(line)) header = line;
      // The application note can carry retrieved context after the memory block, separated by a horizontal rule.
      else if (line === '---' && start >= 2 && text.startsWith('\n\n', start - 2) && text.startsWith('\n\n', end)) header = undefined;
      start = end + 1;
    }
  }

  const shown = new Set<string>();
  for (const { header, entries } of rendered) {
    const originals = new Map<string, number>();
    for (const { text } of entries) originals.set(text, (originals.get(text) ?? 0) + 1);
    const counts = sent.get(header);
    for (const { id, text } of entries) {
      if (id === undefined) continue;
      // Outside the whole block: a copy a hook added, or the entry itself when the block was changed.
      const copies = counts?.get(text) ?? 0;
      const unambiguous = intactBlocks === 1 ? copies === 0 : intactBlocks === 0 && originals.get(text) === 1 && copies === 1;
      if (unambiguous) shown.add(id);
    }
  }
  return shown;
}

/**
 * Spends up to `budgetTokens` on `section`, counting what it already shows, in rank order, and keeps every line it
 * shows. A candidate it does not show is added whole when it fits what is left; one that does not fit is cut to fit
 * when it has a cut form (persistent memory's text alone), and otherwise skipped for the later ones, or ends the
 * section with `leadingOnly`. A candidate `skip` names is passed over. A line shown cut is lengthened, whole when it
 * fits. The first pass fills each section from nothing; the second pass fills it again on more room, so it only adds
 * to what the first pass rendered.
 */
function fillSection(section: Section, budgetTokens: number, skip?: (candidate: Candidate) => boolean): void {
  section.offered = Math.max(section.offered, budgetTokens);
  const maxChars = budgetTokens * 4;
  let chars = SECTION_SEPARATOR_CHARS + section.header.length;
  for (const line of section.shown) if (line) chars += 1 + line.text.length;
  for (const [index, candidate] of section.candidates.entries()) {
    const free = maxChars - chars;
    if (free <= 0) break;
    const shown = section.shown[index];
    if (shown?.whole) continue;
    if (!shown && skip?.(candidate)) continue;
    // A line shown cut can grow by what is free; a new line also takes its newline.
    const room = shown ? shown.text.length + free : free - 1;
    if (room <= 0) {
      if (section.leadingOnly) break;
      continue;
    }
    // A blank line fits whole like any other; a line too long for the room is passed over, or cut when it has a cut form.
    const fits = candidate.length <= room;
    const text = fits ? candidate.whole() : candidate.cut ? candidate.cut(room) : '';
    if (shown) {
      if (fits || text.length > shown.text.length) {
        chars += text.length - shown.text.length;
        section.shown[index] = { text, whole: fits };
      }
      continue;
    }
    if (!fits && !text) {
      if (section.leadingOnly) break;
      continue;
    }
    section.shown[index] = { text, whole: fits };
    chars += 1 + text.length;
  }
}

/** A line shown whole or not at all. */
function wholeLine(line: string): Candidate {
  return { length: line.length, whole: () => line };
}

/** A graph association's line, shown whole or not at all, with the id of the trace it leads to when it carries one. */
function associationLine(item: { traceId?: string; text: string }): Candidate {
  const line = `- ${item.text}`;
  return { id: item.traceId, length: line.length, whole: () => line };
}

/** Persistent memory's text: whole, or cut to fit and ended with `<!-- truncated -->`. */
function persistentLine(text: string): Candidate {
  return {
    length: text.length,
    whole: () => text,
    cut: (maxChars) => {
      const room = maxChars - PERSISTENT_TRUNCATED_MARKER.length;
      return room > 0 ? `${sliceWholeCodePoints(text, room)}${PERSISTENT_TRUNCATED_MARKER}` : '';
    },
  };
}

// ---------------------------------------------------------------------------
// Assembler
// ---------------------------------------------------------------------------

/**
 * The share of the budget (after the preamble) set aside for an involuntary
 * memory before the sections are granted theirs, so a block full of recalled
 * traces still has room for one. A memory that does not fit it whole is
 * tried again, whole, on what the sections leave unspent.
 */
const INVOLUNTARY_MAX_SHARE = 0.1;

/** Characters the involuntary section takes besides its trace line: separator, header, newline and prefix. */
const INVOLUNTARY_OVERHEAD_CHARS = SECTION_SEPARATOR_CHARS + INVOLUNTARY_HEADER.length + 1 + INVOLUNTARY_PREFIX.length;

interface InvoluntarySection {
  text: string;
  tokens: number;
  id: string;
}

/** What every trace line of one block is rendered with: the time ages are measured from, the turn's person, and historical supersession visibility. */
type LineOptions = Pick<FormatMemoryTraceOptions, 'now' | 'person' | 'speakerLabelStyle' | 'includeSuperseded'>;

/** The involuntary-recall section for `trace` within `budgetTokens`, its line whole, or null when the whole line does not fit. */
function renderInvoluntary(
  trace: MemoryTrace,
  style: FormattingStyle,
  lineOptions: LineOptions,
  budgetTokens: number,
): InvoluntarySection | null {
  const roomChars = budgetTokens * 4 - INVOLUNTARY_OVERHEAD_CHARS;
  if (roomChars <= 0 || memoryTraceLineLength(trace, style, lineOptions) > roomChars) return null;
  const line = formatMemoryTrace(trace, style, lineOptions);
  const text = `${INVOLUNTARY_HEADER}\n${INVOLUNTARY_PREFIX}${line}`;
  return { text, tokens: Math.ceil((SECTION_SEPARATOR_CHARS + text.length) / 4), id: trace.id };
}

/**
 * Assemble memory context into a single formatted string within the given
 * token budget.
 *
 * With isolation enabled, persistent notes take a single grant immediately
 * after the preamble. Only the remaining sections share the rest and spill.
 * In the default layout, the preamble comes first, then an involuntary
 * memory's (at most {@link INVOLUNTARY_MAX_SHARE} of the rest) when a host
 * passes the mechanisms engine. Each section is then granted its share of
 * what remains (`allocation` over {@link DEFAULT_BUDGET_ALLOCATION}, where a
 * key set to `undefined` or `null` keeps its default; shares that are not finite
 * positive numbers count as 0, and shares adding up to more than 1 are scaled
 * down), capped at what its content needs. A section whose share is set to
 * exactly 0 is off: it gets no grant, takes no spill and is left out.
 *
 * The first pass goes through the sections in {@link MEMORY_BUDGET_SPILL_ORDER}:
 * each renders on its grant plus whatever the sections before it left unspent
 * (the shares of empty or under-filled sections, the rounding, and any share
 * left unallocated). The second pass, in the same order, gives what is still
 * unspent (a section that could not use its grant, such as working memory too
 * long for it) to the sections with content left out, so the block can fill
 * the whole budget. The second pass only adds to the block: it adds items
 * the first pass left out at their rank, when they now fit whole, adds lines
 * to a section that rendered none, and lengthens persistent memory's text
 * when the first pass cut it. Every line the first pass rendered stays, in
 * its section and its order, whole if it was whole. An involuntary memory
 * that did not fit its tenth then takes what is still unspent, when it fits
 * that whole.
 *
 * A line that shows a memory renders whole or not at all. A retrieved trace,
 * a graph association or the involuntary memory that does not fit whole in
 * what is left of its section is left out, never cut, and the lines after it
 * in that section's order are still tried, so what drops is whole memories:
 * the ones that find no room. Only persistent memory's text is cut to fit,
 * ending with `<!-- truncated -->`. `lineOutcomes` reports each trace the
 * block was given a line for, once: `included`, under the section that shows
 * it, or `left_out` with its reason, under the first section, in the block's
 * order, that had a line for it. The reason is `budget` when that section was
 * offered no tokens at all (it is off, or the budget had none) and
 * `section_full` when the line did not fit whole in what it was offered.
 *
 * A trace appears once. A graph association that carries the id of a trace
 * the block already holds (rendered in Relevant Memories or Recent
 * Experiences, or the involuntary memory) is left out of Related Context, and
 * the room goes to the associations after it. In the second pass a trace
 * section leaves out a trace Related Context already shows through its
 * association, and an involuntary memory Related Context shows is not added.
 * As no line leaves the block, a trace an association was left out for stays
 * in the block. `tokensUsed` counts the headers and separators too and never
 * exceeds `totalTokenBudget`. The returned `allocation` holds the shares the
 * sections were granted from, after the defaults, the zeroing and the scaling.
 *
 * With `recallTraces` (`retrieval: 'hybrid'`) the recalled traces are one
 * section, Relevant Memories, in Semantic Recall's place and in the pool's
 * order, granted the `recall` share (unset: the Semantic Recall and Recent
 * Episodic shares together), and Recent Experiences is not shown. Its lines
 * are reported under `recall`, and the returned `allocation` carries that
 * share as `recall` with `semanticRecall` and `recentEpisodic` at 0.
 *
 * A retrieved trace with sourceType `agent_inference` and the tag `assistant`,
 * the agent's own earlier reply, is shown as an episodic trace whose content
 * starts `You said: `: in Recent Experiences, or in a hybrid block's one
 * recall section, and reported under the section that shows it. The
 * involuntary memory is shown the same way. Every other trace is shown as it
 * is, an `agent_inference` trace without the tag among them; the line of what
 * the person said (sourceType `user_statement` whose first tag is `user`)
 * starts its text `They said: `, in its own section, when the words are the
 * person's of this turn (`input.person`).
 */
export function assembleMemoryContext(input: MemoryAssemblerInput): AssembledMemoryContext {
  return assemble(input, true);
}

/**
 * The block {@link assembleMemoryContext} renders for `input` before its
 * second pass: each section on its grant and what the sections before it left
 * unspent, and an involuntary memory on its tenth. Every line in it is in the
 * block `assembleMemoryContext` returns for the same input, in its section and
 * its order, whole if it is whole here. The mechanisms engine picks the
 * involuntary memory at random among its candidates, so a comparison of the
 * two blocks gives it one candidate.
 *
 * @internal For tests of that guarantee; not part of the package's API.
 */
export function assembleMemoryContextFirstPass(input: MemoryAssemblerInput): AssembledMemoryContext {
  return assemble(input, false);
}

/**
 * Normalize the configured shares once, using the same hybrid pool for the turn's
 * pinned ceiling and for the individual renderings. Only an explicit zero disables spill.
 */
function memoryBudgetShares(allocation: MemoryAssemblerInput['allocation'], pooled: boolean) {
  const alloc: MemoryBudgetAllocation = { ...DEFAULT_BUDGET_ALLOCATION };
  for (const key of BLOCK_ORDER) {
    const share = allocation?.[key];
    if (share != null) alloc[key] = share;
  }
  // A hybrid block: one section for every recalled trace, on the `recall` share, or the two shares it replaces.
  if (pooled) {
    const share = allocation?.recall;
    // A share that counts as 0 (not a finite positive number) adds nothing to the one it is merged with.
    const valid = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);
    alloc.semanticRecall = share != null ? share : valid(alloc.semanticRecall) + valid(alloc.recentEpisodic);
    alloc.recentEpisodic = 0;
  }
  const shareOf = (key: SectionKey): number => {
    const share = alloc[key];
    return Number.isFinite(share) && share > 0 ? share : 0;
  };
  const shareSum = BLOCK_ORDER.reduce((sum, key) => sum + shareOf(key), 0);
  const scale = shareSum > 1 ? 1 / shareSum : 1;
  const effective = {} as MemoryBudgetAllocation;
  for (const key of BLOCK_ORDER) effective[key] = shareOf(key) * scale;
  return { alloc, effective };
}

/** Persistent notes' share of the configured budget after the immutable usage instructions. */
export function persistentMemoryShare(allocation: MemoryAssemblerInput['allocation'], pooled: boolean): number {
  return memoryBudgetShares(allocation, pooled).effective.persistentMemory;
}

/** Leave at least 100 tokens for actual memories when including the usage instructions. */
function preambleCharge(preamble: string, budget: number): number {
  const tokens = estimateMemoryTokens(preamble);
  return budget >= tokens + 100 ? tokens : 0;
}

/** Charge for the usage instructions at the configured budget, before any hop clamp. */
export function memoryPreambleTokens(traits: HexacoTraits, budget: number): number {
  return preambleCharge(buildMemoryPreamble(traits), budget);
}

/** The block for `input`: the first pass, then, with `secondPass`, the second pass and a late involuntary memory. */
function assemble(input: MemoryAssemblerInput, secondPass: boolean): AssembledMemoryContext {
  const pooled = input.recallTraces ?? null;
  const chronologicalOutput = input.orderOutput === 'chronological';
  const { alloc, effective } = memoryBudgetShares(input.allocation, Boolean(pooled));
  /** A section the caller turned off by setting its share to exactly 0. */
  const off = (key: SectionKey): boolean => alloc[key] === 0;
  /** Semantic Recall's header, or the one recall section's in a hybrid block. */
  const semanticHeader = pooled
    ? chronologicalOutput
      ? RECALL_HEADER_CHRONOLOGICAL
      : RECALL_HEADER
    : HEADERS.semanticRecall;

  const budget = Number.isFinite(input.totalTokenBudget) ? Math.max(0, Math.floor(input.totalTokenBudget)) : 0;
  const style = selectFormattingStyle(input.traits);
  const now = input.now ?? Date.now();
  const lineOptions: LineOptions = {
    now,
    speakerLabelStyle: input.speakerLabelStyle,
    ...(input.person ? { person: input.person } : {}),
    ...(input.includeSuperseded !== undefined ? { includeSuperseded: input.includeSuperseded } : {}),
  };

  let totalTokens = 0;

  // --- Memory Usage Preamble ---
  // Teaches the LLM how to use each memory type differently (~200 tokens).
  // Deducted from the budget before the sections are granted theirs. Skipped
  // when the budget is too small to fit the preamble meaningfully.
  const preamble = buildMemoryPreamble(input.traits);
  const preambleTokens = preambleCharge(preamble, budget);
  const includePreamble = preambleTokens > 0;
  totalTokens += preambleTokens;
  const afterPreamble = budget - totalTokens;

  // --- Candidates per section ---
  // The agent's own earlier reply is shown as a past exchange in its words, never as a fact (asShownInMemoryBlock).
  const episodicTraces: ScoredMemoryTrace[] = [];
  const semanticTraces: ScoredMemoryTrace[] = pooled ? pooled.map(asShownInMemoryBlock) : [];
  for (const trace of pooled ? [] : (input.retrievedTraces ?? []).map(asShownInMemoryBlock)) {
    if (trace.type === 'episodic') {
      episodicTraces.push(trace);
    } else {
      semanticTraces.push(trace);
    }
  }

  const bullets = (items: string[] | undefined): string[] => (items ?? []).map((item) => `- ${item}`);
  const prospectiveLines = bullets(input.prospectiveAlerts);
  const graphItems = (input.graphContext ?? []).map((item) =>
    typeof item === 'string' ? { traceId: undefined, text: item } : { traceId: item.traceId, text: item.text },
  );
  // The demand counts every association; one whose trace the block holds is left out when the section renders.
  const graphLines = graphItems.map((item) => `- ${item.text}`);
  const observationLines = bullets(input.observationNotes);
  const pmText = input.persistentMemoryText ?? '';
  const wmLines = input.workingMemoryText ? input.workingMemoryText.split('\n') : [];
  const traceChars = (header: string, traces: ScoredMemoryTrace[]): number =>
    traces.length === 0
      ? 0
      : traces.reduce(
          (n, trace) => n + 1 + memoryTraceLineLength(trace, style, lineOptions),
          SECTION_SEPARATOR_CHARS + header.length,
        );

  /** Tokens each section takes with all of its content whole; 0 for a section that is off. */
  const demand: Record<SectionKey, number> = {
    persistentMemory: pmText ? Math.ceil(sectionChars(HEADERS.persistentMemory, [pmText]) / 4) : 0,
    workingMemory: Math.ceil(sectionChars(HEADERS.workingMemory, wmLines) / 4),
    semanticRecall: Math.ceil(traceChars(semanticHeader, semanticTraces) / 4),
    recentEpisodic: Math.ceil(traceChars(HEADERS.recentEpisodic, episodicTraces) / 4),
    prospectiveAlerts: Math.ceil(sectionChars(HEADERS.prospectiveAlerts, prospectiveLines) / 4),
    graphAssociations: Math.ceil(sectionChars(HEADERS.graphAssociations, graphLines) / 4),
    observationNotes: Math.ceil(sectionChars(HEADERS.observationNotes, observationLines) / 4),
  };
  for (const key of BLOCK_ORDER) if (off(key)) demand[key] = 0;

  /** A retrieved trace's line in `style`, shown whole or not at all. */
  const traceLine = (trace: ScoredMemoryTrace): Candidate => {
    const ex = readTraceExchangeMetadata(trace);
    return {
      id: trace.id,
      createdAt:
        typeof trace.createdAt === 'number' && Number.isFinite(trace.createdAt)
          ? trace.createdAt
          : 0,
      ...(ex?.chunkIndex !== undefined ? { chunkIndex: ex.chunkIndex } : {}),
      length: memoryTraceLineLength(trace, style, lineOptions),
      whole: () => formatMemoryTrace(trace, style, lineOptions),
    };
  };
  const sections: Record<SectionKey, Section> = {
    persistentMemory: createSection(HEADERS.persistentMemory, pmText ? [persistentLine(pmText)] : []),
    workingMemory: createSection(HEADERS.workingMemory, wmLines.map(wholeLine), true),
    semanticRecall: createSection(semanticHeader, semanticTraces.map(traceLine)),
    recentEpisodic: createSection(HEADERS.recentEpisodic, episodicTraces.map(traceLine)),
    prospectiveAlerts: createSection(HEADERS.prospectiveAlerts, prospectiveLines.map(wholeLine)),
    graphAssociations: createSection(HEADERS.graphAssociations, graphItems.map(associationLine)),
    observationNotes: createSection(HEADERS.observationNotes, observationLines.map(wholeLine)),
  };

  // Pinned notes get one grant, before even spontaneous recall. Charge only what
  // actually fit (a cut may lose a code point or leave no usable text at all).
  const isolated = input.isolateStaticPrefix === true;
  const requested = input.staticPrefixMaxTokens ?? Math.floor(afterPreamble * effective.persistentMemory);
  const targetStaticMax = Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : 0;
  const persistentGrant = Math.min(demand.persistentMemory, targetStaticMax, afterPreamble);
  const staticPrefixClamped = isolated && demand.persistentMemory > persistentGrant && targetStaticMax > afterPreamble;
  if (isolated) fillSection(sections.persistentMemory, persistentGrant);
  const afterStatic = afterPreamble - shownTokens(sections.persistentMemory);

  // --- Involuntary Recall (Cognitive Mechanisms) ---
  // Chosen from the traces this turn did not retrieve, after reserving any pinned notes.
  let involuntaryTrace: MemoryTrace | null = null;
  let involuntary: InvoluntarySection | null = null;
  /** The most tokens the involuntary memory was offered: its tenth, or what the sections left unspent. */
  let involuntaryOffered = 0;
  if (input.mechanismsEngine && input.allTraces) {
    const eligibleAllTraces = input.includeSuperseded
      ? input.allTraces
      : input.allTraces.filter((trace) => !trace.supersededBy);
    const retrievedSet = new Set((pooled ?? input.retrievedTraces ?? []).map((trace) => trace.id));
    const picked = input.mechanismsEngine.onPromptAssembly(eligibleAllTraces, retrievedSet).involuntaryMemory;
    involuntaryTrace = picked ? asShownInMemoryBlock(picked) : null;
    if (involuntaryTrace) {
      involuntaryOffered = Math.floor(afterStatic * INVOLUNTARY_MAX_SHARE);
      involuntary = renderInvoluntary(involuntaryTrace, style, lineOptions, involuntaryOffered);
    }
  }
  const available = afterStatic - (involuntary?.tokens ?? 0);

  // With a pinned section the other shares divide the remaining pool. In the
  // default layout unallocated tokens still enter the first pass as spare.
  const spillOrder = isolated
    ? MEMORY_BUDGET_SPILL_ORDER.filter((key) => key !== 'persistentMemory')
    : MEMORY_BUDGET_SPILL_ORDER;
  const poolShare = isolated ? spillOrder.reduce((sum, key) => sum + effective[key], 0) : 1;
  const grant = {} as Record<SectionKey, number>;
  let granted = 0;
  for (const key of spillOrder) {
    const share = poolShare > 0 ? effective[key] / poolShare : 0;
    grant[key] = Math.min(demand[key], Math.floor(available * share), available - granted);
    granted += grant[key];
  }

  /**
   * What section `key` passes over so a trace appears once: Related Context an association to a trace the block holds
   * elsewhere (in a trace section, or the involuntary memory), and a trace section a trace Related Context shows
   * through its association.
   */
  const skipFor = (key: SectionKey): ((candidate: Candidate) => boolean) | undefined => {
    if (key === 'graphAssociations') {
      const held = new Set([
        ...shownIds(sections.semanticRecall),
        ...shownIds(sections.recentEpisodic),
        ...(involuntary ? [involuntary.id] : []),
      ]);
      return (candidate) => candidate.id !== undefined && held.has(candidate.id);
    }
    if (key === 'semanticRecall' || key === 'recentEpisodic') {
      const inGraph = new Set(shownIds(sections.graphAssociations));
      return (candidate) => candidate.id !== undefined && inGraph.has(candidate.id);
    }
    return undefined;
  };
  /** The recall section's reserved lines (a hybrid block's memory question). */
  const reserved = new Set(pooled ? (input.reservedIds ?? []) : []);
  /** Gives section `key` up to `extra` tokens beyond what it shows, and returns the tokens it took of them. */
  const grow = (key: SectionKey, extra: number): number => {
    if (off(key)) return 0;
    const section = sections[key];
    const before = shownTokens(section);
    const skip = skipFor(key);
    if (key === 'semanticRecall' && reserved.size > 0) {
      // Room for the reserved lines first, then the rest of the section in order with what they left.
      fillSection(section, before + extra, (candidate) => candidate.id === undefined || !reserved.has(candidate.id) || Boolean(skip?.(candidate)));
    }
    fillSection(section, before + extra, skip);
    return shownTokens(section) - before;
  };

  // --- Pass 1, in spill order: each section on its grant and whatever the sections before it left unspent ---
  let spare = Math.max(0, available - granted);
  for (const key of spillOrder) {
    spare += grant[key];
    spare -= grow(key, spare);
  }

  if (secondPass) {
    // --- Pass 2, same order: what is still unspent goes to the sections with content left out ---
    // Each section keeps every line it shows and may only add lines (or lengthen persistent memory's cut text), so no
    // room comes back and one pass through the order spends all a section can take.
    for (const key of spillOrder) {
      if (spare <= 0) break;
      spare -= grow(key, spare);
    }

    // --- An involuntary memory its tenth did not hold takes what is still unspent, when it fits that whole ---
    // One that Related Context already shows stays out, so the trace appears once.
    if (
      involuntaryTrace &&
      !involuntary &&
      spare > 0 &&
      !shownIds(sections.graphAssociations).includes(involuntaryTrace.id)
    ) {
      involuntaryOffered = Math.max(involuntaryOffered, spare);
      involuntary = renderInvoluntary(involuntaryTrace, style, lineOptions, spare);
    }
  }

  const staticMemoryPreambleText = includePreamble ? preamble : '';
  const persistentMemoryPrefixText = sectionText(sections.persistentMemory);
  const staticPrefixText = [staticMemoryPreambleText, persistentMemoryPrefixText].filter(Boolean).join('\n\n');
  totalTokens += shownTokens(sections.persistentMemory);
  const staticPrefixTokens = totalTokens;
  const isChronologicalSection = (key: SectionKey): boolean =>
    chronologicalOutput && (key === 'semanticRecall' || key === 'recentEpisodic');
  const blocks: string[] = [];
  for (const key of BLOCK_ORDER) {
    if (key === 'persistentMemory') continue;
    const text = sectionText(sections[key], isChronologicalSection(key));
    if (!text) continue;
    blocks.push(text);
    totalTokens += shownTokens(sections[key]);
  }
  // Ids in the order the sections that hold them appear.
  const includedIds = [
    ...shownIds(sections.semanticRecall, chronologicalOutput),
    ...shownIds(sections.recentEpisodic, chronologicalOutput),
  ];
  if (involuntary) {
    blocks.push(involuntary.text);
    totalTokens += involuntary.tokens;
    includedIds.push(involuntary.id);
  }

  const renderedRecallSections: AssembledMemoryContext['renderedRecallSections'] = input.captureRecallEntries
    ? MEMORY_LINE_SECTIONS.flatMap((key) => {
        const section = sections[key];
        const entries = orderedShownEntries(section, isChronologicalSection(key)).map(
          ({ candidate, line }) => ({ id: candidate.id, text: line.text }),
        );
        return entries.length > 0 ? [{ header: section.header, entries }] : [];
      })
    : undefined;
  if (renderedRecallSections && involuntary) {
    renderedRecallSections.push({
      header: INVOLUNTARY_HEADER,
      entries: [{ id: involuntary.id, text: involuntary.text.slice(INVOLUNTARY_HEADER.length + 1) }],
    });
  }

  // --- What became of each line that shows a memory ---
  // One entry a trace, in the block's order: under the section that shows it, else under the first section that had
  // a line for it. A trace shown through its association, or a trace an association was left out for, is not
  // reported again under the section that passed it over.
  const shownSomewhere = new Set<string>(MEMORY_LINE_SECTIONS.flatMap((key) => shownIds(sections[key])));
  if (involuntary) shownSomewhere.add(involuntary.id);
  const lineOutcomes: AssembledLineOutcome[] = [];
  const reported = new Set<string>();
  for (const key of MEMORY_LINE_SECTIONS) {
    const section = sections[key];
    for (const [index, candidate] of section.candidates.entries()) {
      const id = candidate.id;
      if (id === undefined || reported.has(id)) continue;
      const shown = section.shown[index] !== undefined;
      // A trace a later line shows is reported there.
      if (!shown && shownSomewhere.has(id)) continue;
      reported.add(id);
      // A memory line is shown whole, so its tokens are the same shown or left out.
      const tokens = lineTokens(candidate.length);
      // A hybrid block's one recall section renders in Semantic Recall's place.
      const reportedAs = pooled && key === 'semanticRecall' ? 'recall' : key;
      lineOutcomes.push(
        shown
          ? { id, section: reportedAs, outcome: 'included', tokens }
          : { id, section: reportedAs, outcome: 'left_out', reason: section.offered === 0 ? 'budget' : 'section_full', tokens },
      );
    }
  }
  if (involuntaryTrace && !reported.has(involuntaryTrace.id)) {
    const tokens = lineTokens(INVOLUNTARY_PREFIX.length + memoryTraceLineLength(involuntaryTrace, style, lineOptions));
    lineOutcomes.push(
      involuntary
        ? { id: involuntaryTrace.id, section: 'involuntary', outcome: 'included', tokens }
        : {
            id: involuntaryTrace.id,
            section: 'involuntary',
            outcome: 'left_out',
            reason: involuntaryOffered === 0 ? 'budget' : 'section_full',
            tokens,
          },
    );
  }

  input.onRemindersShown?.(sections.prospectiveAlerts.shown.flatMap((line, index) => line ? [index] : []));
  const volatileSuffixText = blocks.join('\n\n');
  return {
    contextText: [staticPrefixText, volatileSuffixText].filter(Boolean).join('\n\n'),
    staticMemoryPreambleText,
    persistentMemoryPrefixText,
    staticPrefixText,
    staticPrefixTokens,
    staticPrefixClamped,
    volatileSuffixText,
    volatileSuffixTokens: totalTokens - staticPrefixTokens,
    assembledAt: now,
    tokensUsed: totalTokens,
    // A hybrid block reports the share its one recall section was granted from as `recall`.
    allocation: pooled ? { ...effective, recall: effective.semanticRecall, semanticRecall: 0, recentEpisodic: 0 } : effective,
    includedMemoryIds: includedIds,
    lineOutcomes,
    ...(renderedRecallSections ? { renderedRecallSections } : {}),
  };
}
