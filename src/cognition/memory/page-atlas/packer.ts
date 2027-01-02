/**
 * @fileoverview Token-budgeted memory item packer for Page Atlas records.
 *
 * Formats individual atlas and session records with per-record factual
 * completeness tags (`(complete outline)` vs `(excerpt)`) and packs notes and
 * records into `{ type: 'text', value }` items strictly bounded by `maxTokens`
 * with zero global fixed reader-coaching boilerplate.
 *
 * @module agentos/memory/page-atlas/packer
 */

import { clipByTokens, estimateBpeTokens } from './atlas.js';
import type {
  PackMemoryOptions,
  PackableAtlasDocument,
  PackedMemoryTextItem,
} from './types.js';

/**
 * Formats the per-record bracketed header line(s) for an atlas or session document.
 *
 * For `doc.kind === 'page record'`, attaches factual completeness directly to
 * that record's header:
 * - `[P1] page record (complete outline)` when `doc.complete === true`
 * - `[P1] page record (excerpt)` when `doc.complete === false`
 *
 * Never prepends any global reader-coaching paragraph.
 */
export function formatAtlasRecordHeader(doc: {
  id: string;
  kind: string;
  of?: string;
  goal?: string;
  complete?: boolean;
  controlsComplete?: boolean;
  insertOrdinal?: number;
  totalSessions?: number;
  text?: string;
}): string {
  const completeness =
    doc.kind === 'page record'
      ? doc.complete === true
        ? ' (complete outline)'
        : doc.complete === false
          ? ' (excerpt)'
          : ''
      : '';
  const isDynamicSlice =
    doc.kind !== 'page record' &&
    doc.kind !== 'kind of page' &&
    doc.kind !== 'site record';
  const sessionTag =
    isDynamicSlice &&
    doc.insertOrdinal !== undefined &&
    (doc.totalSessions ?? 0) > 1
      ? ` [Session #${doc.insertOrdinal} of ${doc.totalSessions}]`
      : '';
  const onPage = doc.of ? ` on page ${doc.of}` : '';
  const goalLine =
    doc.goal && doc.kind !== 'steps'
      ? `\nSession goal: ${doc.goal.replace(/\s+/g, ' ').trim()}`
      : '';
  return `[${doc.id}]${sessionTag} ${doc.kind}${completeness}${onPage}${goalLine}`;
}

/**
 * Formats a complete atlas or session document with its factual header and body text.
 */
export function formatAtlasRecord(doc: PackableAtlasDocument): string {
  return `${formatAtlasRecordHeader(doc)}\n${doc.text}`;
}

function findChunkBoundary(text: string, start: number, maxChars: number): number {
  let end = Math.min(text.length, start + maxChars);
  if (end >= text.length) return text.length;
  const newline = text.lastIndexOf('\n', end - 1);
  if (newline >= start + Math.floor((maxChars * 2) / 3)) {
    return newline + 1;
  }
  const prevCode = text.charCodeAt(end - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    end -= 1;
  }
  return end;
}

function fitTruncatedChunk(
  remainingText: string,
  maxChunkTokens: number,
  cutMarker: string,
  countTokens: (s: string) => number,
): string | undefined {
  const cutTokens = countTokens(cutMarker);
  let targetTokens = maxChunkTokens - cutTokens;
  if (targetTokens <= 0) return undefined;

  while (targetTokens > 0) {
    let prefix = clipByTokens(remainingText, targetTokens, countTokens);
    if (!prefix.trim()) return undefined;
    const newline = prefix.lastIndexOf('\n');
    if (newline >= Math.floor((prefix.length * 2) / 3)) {
      const lineAligned = prefix.slice(0, newline);
      if (lineAligned.trim()) {
        prefix = lineAligned;
      }
    }
    const candidate = `${prefix.trimEnd()}${cutMarker}`;
    if (countTokens(candidate) <= maxChunkTokens) {
      return candidate;
    }
    targetTokens -= 1;
  }
  return undefined;
}

/**
 * Packs optional query-specific notes and retrieved atlas records into an array
 * of `{ type: 'text', value }` items whose cumulative token count strictly
 * respects `maxTokens`.
 *
 * Applies `safetyFactor` (default `0.90`) minus `templateOverheadTokens`
 * (default `24`) and `perItemOverheadTokens` (default `4`), and never injects
 * any fixed global coaching paragraph so unrelated queries with disjoint
 * records share zero fixed sentences.
 */
export function packMemoryItemsByTokens(
  docs: ReadonlyArray<PackableAtlasDocument | string>,
  notes?: string | ReadonlyArray<string | undefined | null> | null,
  maxTokens = 4000,
  options: PackMemoryOptions = {},
): PackedMemoryTextItem[] {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    return [];
  }

  const countTokens = options.countTokens ?? estimateBpeTokens;
  const rawSafety = options.safetyFactor ?? 0.9;
  const safetyFactor = rawSafety > 0 && rawSafety <= 1 ? rawSafety : 0.9;
  const maxItemChars = Math.max(64, options.maxItemChars ?? 1200);
  const cutMarker = options.cutMarker ?? '\n…\n\n';

  const scaledBudget = Math.min(Math.floor(maxTokens), Math.floor(maxTokens * safetyFactor));
  if (scaledBudget <= 0) return [];

  const templateOverhead =
    options.templateOverheadTokens !== undefined
      ? Math.max(0, options.templateOverheadTokens)
      : Math.min(24, Math.floor(scaledBudget * 0.25));
  const perItemOverhead =
    options.perItemOverheadTokens !== undefined
      ? Math.max(0, options.perItemOverheadTokens)
      : Math.min(4, Math.floor(scaledBudget * 0.1));

  let remainingTokens = Math.max(0, scaledBudget - templateOverhead);
  let totalRawTokens = 0;

  const noteList =
    notes === undefined || notes === null
      ? []
      : typeof notes === 'string'
        ? [notes]
        : [...notes];

  const entries: Array<{ text: string; downgradeHeaderPrefix?: string }> = [];
  for (const note of noteList) {
    const trimmed = note?.trim();
    if (trimmed) entries.push({ text: `${trimmed}\n\n` });
  }
  for (const doc of docs) {
    if (!doc) continue;
    if (typeof doc === 'string') {
      const trimmed = doc.trim();
      if (trimmed) entries.push({ text: `${trimmed}\n\n` });
    } else {
      const formatted = formatAtlasRecord(doc).trim();
      if (formatted) {
        entries.push({
          text: `${formatted}\n\n`,
          ...(doc.kind === 'page record' && doc.complete === true
            ? { downgradeHeaderPrefix: `[${doc.id}] page record (complete outline)` }
            : {}),
        });
      }
    }
  }

  const items: PackedMemoryTextItem[] = [];

  const downgradeToExcerptHeader = (
    firstItemIdx: number,
    headerPrefix: string | undefined,
  ): void => {
    if (!headerPrefix || firstItemIdx >= items.length) return;
    const target = items[firstItemIdx];
    if (!target.value.startsWith(headerPrefix)) return;
    const excerptPrefix = headerPrefix.replace(
      ' (complete outline)',
      ' (excerpt)',
    );
    const prevTokens = countTokens(target.value);
    const updatedValue = excerptPrefix + target.value.slice(headerPrefix.length);
    const nextTokens = countTokens(updatedValue);
    if (totalRawTokens - prevTokens + nextTokens <= maxTokens) {
      target.value = updatedValue;
      totalRawTokens = totalRawTokens - prevTokens + nextTokens;
      remainingTokens = Math.max(0, remainingTokens + (prevTokens - nextTokens));
    }
  };

  for (const { text: entryText, downgradeHeaderPrefix } of entries) {
    if (remainingTokens <= perItemOverhead) break;

    const firstItemIdx = items.length;
    let pendingRelabelReserve = 0;
    let start = 0;
    while (start < entryText.length) {
      const activeReserve = start > 0 ? pendingRelabelReserve : 0;
      const maxChunkTokens = Math.min(
        remainingTokens - activeReserve - perItemOverhead,
        Math.floor(maxTokens) - totalRawTokens - activeReserve,
      );
      if (maxChunkTokens <= 0) {
        downgradeToExcerptHeader(firstItemIdx, downgradeHeaderPrefix);
        remainingTokens = 0;
        break;
      }

      const end = findChunkBoundary(entryText, start, maxItemChars);
      const slice = entryText.slice(start, end);
      const sliceTokens = countTokens(slice);
      const relabeledSlice =
        start === 0 &&
        end < entryText.length &&
        downgradeHeaderPrefix &&
        slice.startsWith(downgradeHeaderPrefix)
          ? downgradeHeaderPrefix.replace(' (complete outline)', ' (excerpt)') +
            slice.slice(downgradeHeaderPrefix.length)
          : undefined;
      const relabelReserve = relabeledSlice
        ? Math.max(0, countTokens(relabeledSlice) - sliceTokens)
        : 0;

      if (sliceTokens + relabelReserve <= maxChunkTokens) {
        if (start === 0 && relabelReserve > 0) {
          pendingRelabelReserve = relabelReserve;
        }
        items.push({ type: 'text', value: slice });
        remainingTokens -= sliceTokens + perItemOverhead;
        totalRawTokens += sliceTokens;
        start = end;
        continue;
      }

      // If this single chunk starts with `(complete outline)` and is being truncated,
      // relabel its header to `(excerpt)` BEFORE measuring and fitting the truncated chunk.
      const sourceTail =
        start === 0 &&
        downgradeHeaderPrefix &&
        entryText.startsWith(downgradeHeaderPrefix)
          ? downgradeHeaderPrefix.replace(' (complete outline)', ' (excerpt)') +
            entryText.slice(downgradeHeaderPrefix.length)
          : entryText.slice(start);

      const truncated = fitTruncatedChunk(
        sourceTail,
        maxChunkTokens,
        cutMarker,
        countTokens,
      );
      if (truncated) {
        const truncatedTokens = countTokens(truncated);
        if (totalRawTokens + activeReserve + truncatedTokens <= maxTokens) {
          items.push({ type: 'text', value: truncated });
          totalRawTokens += truncatedTokens;
        }
      }
      downgradeToExcerptHeader(firstItemIdx, downgradeHeaderPrefix);
      remainingTokens = 0;
      break;
    }
  }

  return items;
}
