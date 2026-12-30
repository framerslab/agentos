/**
 * @fileoverview The memory block's budget and the value checks of the recall settings (`memory.recall` on `agent()`
 * and `gmi()`, a persona's `cognitiveMemoryConfig.recall`, a manager's `recall`).
 *
 * @module agentos/cognition/memory/retrieval/recall/budget
 */
import type { ManagerRecallConfig } from '../../core/config.js';
import type { LocalCrossEncoderDtype } from '../../../rag/reranking/providers/LocalCrossEncoderReranker.js';
import { recallLog } from './log.js';

/**
 * The memory block's budget, in tokens, when no `recall.budget.totalTokens` is set. A model whose retrieved-context
 * share ({@link PROMPT_CONTEXT_SHARE} of its context) holds less is sent a smaller block ({@link effectiveRecallBudget}):
 * the whole 6,400 reaches a model of 32,000 tokens of context or more, on a turn with no other retrieved context whose
 * fixed parts leave 6,400 tokens of that context: the system prompt, the current turn's messages, the note's frame line
 * and the host's note, the tool schemas the request carries, the turn's response schema as its instruction or its
 * payload, a response format the turn forwards, and the request's passthrough parameters.
 */
export const DEFAULT_RECALL_BUDGET_TOKENS = 6400;

const CAPTURE_MODES: readonly unknown[] = ['off', 'metadata', 'metadata+stream', 'metadata+text'];
const RETRIEVAL_MODES: readonly unknown[] = ['dense', 'hybrid'];
const ORDERS: readonly unknown[] = ['cognitive', 'relevance'];
/** The hybrid recall's constants that count candidates, so must be whole numbers from 1 to {@link MAX_RECALL_COUNT}. */
const COUNT_CONSTANTS: readonly string[] = ['topK', 'recentTopK', 'overFetch'];
/** The names of the hybrid recall's constants (`RECALL_CONSTANTS`). */
const CONSTANT_NAMES: readonly string[] = ['rrfK', 'denseWeight', 'sparseWeight', 'recencyWeight', 'overFetch', 'topK', 'nearDuplicate', 'recentTopK'];
/** The largest count constant: `topK × overFetch` rows stays a finite, bounded read. */
const MAX_RECALL_COUNT = 1000;

/** Why a recall setting was refused at construction. */
export type RecallOptionRejection = 'conflict' | 'unsupported_provider' | 'unsupported_runtime' | 'invalid_value';

/**
 * A recall setting refused at construction. `option` is the field under `memory.recall` (`budget.totalTokens`,
 * `budget`, `maxTraces`, `capture`, `retrieval`, `order`, `rerank` and its fields such as `rerank.revision`, a manager's
 * `constants`), or `recall` for the setting itself.
 */
export class RecallOptionError extends Error {
  constructor(
    readonly option: string,
    readonly reason: RecallOptionRejection,
    message: string,
  ) {
    super(message);
    this.name = 'RecallOptionError';
  }
}

/**
 * Writes one `memory.recall.option_rejected` line, then throws.
 *
 * @throws {RecallOptionError} Always, with `option`, `reason` and `message`.
 */
export function rejectRecallOption(option: string, reason: RecallOptionRejection, message: string): never {
  recallLog.error('memory.recall.option_rejected', { option, reason });
  throw new RecallOptionError(option, reason, message);
}

/** Whether `value` is a plain settings object: an object that is not an array. */
function isSettingsObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` is a string with something in it besides spaces. */
function isNonBlank(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * A whole commit id in lower case: 40 hexadecimal characters (SHA-1), or 64 (SHA-256). Upper case is refused, not
 * folded: Transformers.js keeps a pinned revision's files under `<cache>/<model id>/<revision>/`, the string as given,
 * so on a case-sensitive file system an upper-case id misses the folder Hugging Face Hub's lower-case id names, and the
 * recall record, which keeps the setting as written, would name the commit in another case.
 */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The largest `rerank.timeoutMs`: the longest delay a timer takes (2^31 - 1 ms, about 24.8 days). Node runs a timer set
 * past it after 1 ms, so a larger value would time every rerank out at once.
 */
const MAX_TIMEOUT_MS = 2_147_483_647;

const LOCAL_RERANK_DTYPES: Readonly<Record<LocalCrossEncoderDtype, true>> = {
  fp32: true,
  fp16: true,
  q8: true,
  int8: true,
  uint8: true,
  q4: true,
  bnb4: true,
  q4f16: true,
};

/**
 * Checks `recall.rerank`: `'none'`, or an object whose `kind` is `'local'` (a non-blank `model`, and a `revision` that
 * is a whole commit id in lower case) or `'llm'` (a non-blank `model` and an `invoke` function), with `timeoutMs`
 * (at most {@link MAX_TIMEOUT_MS}) and `maxCandidates`, when given, positive integers. Any other `kind` names a provider
 * memory rerank does not offer. A branch, a tag or a shortened id is refused as a `revision`: it can name other weights
 * later, so it pins nothing.
 *
 * @throws {RecallOptionError} `unsupported_provider` for another `kind`, else `invalid_value`, naming the field.
 */
function assertRerankSetting(rerank: unknown, where: string): void {
  if (rerank == null || rerank === 'none') return;
  if (!isSettingsObject(rerank)) {
    rejectRecallOption('rerank', 'invalid_value', `${where}: memory.recall.rerank must be 'none', { kind: 'local', model, revision } or { kind: 'llm', invoke, model }.`);
  }
  const setting = rerank as Record<string, unknown>;
  if (setting.kind !== 'local' && setting.kind !== 'llm') {
    rejectRecallOption(
      'rerank',
      'unsupported_provider',
      `${where}: memory.recall.rerank.kind must be 'local' or 'llm'; a remote reranker is not offered for memories. Use { kind: 'local', model, revision } or { kind: 'llm', invoke, model }.`,
    );
  }
  if (!isNonBlank(setting.model)) {
    rejectRecallOption('rerank.model', 'invalid_value', `${where}: memory.recall.rerank.model must be a non-blank string (the model's id).`);
  }
  if (setting.kind === 'local' && !(typeof setting.revision === 'string' && COMMIT_ID.test(setting.revision))) {
    rejectRecallOption(
      'rerank.revision',
      'invalid_value',
      `${where}: memory.recall.rerank.revision must be a commit id of the model's repository (40 hexadecimal characters, or 64 for a SHA-256 repository, in lower case). A branch, a tag or a shortened id can name other weights later.`,
    );
  }
  if (setting.kind === 'local') {
    const queueBound = setting.maxQueuedPasses;
    if (queueBound != null && !(typeof queueBound === 'number' && Number.isSafeInteger(queueBound) && queueBound >= 0)) {
      rejectRecallOption('rerank.maxQueuedPasses', 'invalid_value', `${where}: memory.recall.rerank.maxQueuedPasses must be a nonnegative integer.`);
    }
    for (const field of ['maxSequenceLength', 'batchSize', 'intraOpNumThreads', 'interOpNumThreads'] as const) {
      const value = setting[field];
      if (value != null && !(typeof value === 'number' && Number.isSafeInteger(value) && value >= 1)) {
        rejectRecallOption(`rerank.${field}`, 'invalid_value', `${where}: memory.recall.rerank.${field} must be a positive safe integer.`);
      }
    }
    const poolSize = setting.workerPoolSize;
    if (
      poolSize != null &&
      !(typeof poolSize === 'number' && Number.isSafeInteger(poolSize) && poolSize >= 1 && poolSize <= 32)
    ) {
      rejectRecallOption(
        'rerank.workerPoolSize',
        'invalid_value',
        `${where}: memory.recall.rerank.workerPoolSize must be an integer from 1 to 32.`,
      );
    }
    const modelFileName = setting.modelFileName;
    if (
      modelFileName != null &&
      !(isNonBlank(modelFileName) && !(modelFileName as string).includes('..'))
    ) {
      rejectRecallOption(
        'rerank.modelFileName',
        'invalid_value',
        `${where}: memory.recall.rerank.modelFileName must be a non-blank weights file name without '..'.`,
      );
    }
    const dtype = setting.dtype;
    if (dtype != null && !(typeof dtype === 'string' && Object.prototype.hasOwnProperty.call(LOCAL_RERANK_DTYPES, dtype))) {
      rejectRecallOption('rerank.dtype', 'invalid_value', `${where}: memory.recall.rerank.dtype must be a supported local provider dtype.`);
    }
  }
  if (setting.kind === 'llm' && typeof setting.invoke !== 'function') {
    rejectRecallOption('rerank.invoke', 'invalid_value', `${where}: memory.recall.rerank.invoke must be a function (system, user, model) that returns the model's reply.`);
  }
  for (const field of ['timeoutMs', 'maxCandidates'] as const) {
    const value = setting[field];
    if (value != null && !(typeof value === 'number' && Number.isInteger(value) && value >= 1)) {
      rejectRecallOption(`rerank.${field}`, 'invalid_value', `${where}: memory.recall.rerank.${field} must be a positive integer.`);
    }
  }
  const timeoutMs = setting.timeoutMs;
  if (typeof timeoutMs === 'number' && timeoutMs > MAX_TIMEOUT_MS) {
    rejectRecallOption(
      'rerank.timeoutMs',
      'invalid_value',
      `${where}: memory.recall.rerank.timeoutMs must be at most ${MAX_TIMEOUT_MS} (a timer's longest delay); a timer set past it runs after 1 ms.`,
    );
  }
}

/**
 * Validates `neighborExpansion` settings (`false`, `undefined`, or `{ window?: 1, maxSeedHits?, maxNeighborSlots? }`).
 */
export function assertNeighborExpansionSetting(neighborExpansion: unknown, where: string): void {
  if (neighborExpansion == null || neighborExpansion === false) return;
  if (!isSettingsObject(neighborExpansion)) {
    rejectRecallOption(
      'neighborExpansion',
      'invalid_value',
      `${where}: memory.recall.neighborExpansion must be false or an object ({ window?: 1, maxSeedHits?, maxNeighborSlots? }).`,
    );
  }
  const setting = neighborExpansion as Record<string, unknown>;
  if (setting.window != null && setting.window !== 1) {
    rejectRecallOption(
      'neighborExpansion.window',
      'invalid_value',
      `${where}: memory.recall.neighborExpansion.window must be 1.`,
    );
  }
  for (const field of ['maxSeedHits', 'maxNeighborSlots'] as const) {
    const value = setting[field];
    if (
      value != null &&
      !(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_RECALL_COUNT)
    ) {
      rejectRecallOption(
        `neighborExpansion.${field}`,
        'invalid_value',
        `${where}: memory.recall.neighborExpansion.${field} must be an integer from 0 to ${MAX_RECALL_COUNT}.`,
      );
    }
  }
}

/**
 * Checks a recall setting's values: the setting and its `budget` objects, `budget.totalTokens` an integer of at least
 * 0, `maxTraces` an integer from 1 to 1,000, `capture` one of its four modes, `retrieval` `'dense'` or `'hybrid'`, `order` `'cognitive'` or `'relevance'`, `rerank` `'none'` or a `local` or `llm`
 * setting with its fields (a non-blank `model`; `local`'s `revision`, a whole commit id in lower case; `llm`'s `invoke`;
 * `timeoutMs` and `maxCandidates` positive integers, `timeoutMs` at most 2,147,483,647), and a manager's `constants` an object of the hybrid recall's constants by name,
 * each a finite number of at least 0, `topK`, `recentTopK` and `overFetch` integers from 1 to 1,000, and
 * `nearDuplicate` above 0 and at most 1. A `null` or `undefined` setting, or field, is unset.
 *
 * @param recall - The setting.
 * @param where - What opens the message (`gmi()`, `agent()`, `CognitiveMemoryManager`).
 * @throws {RecallOptionError} Naming the field, after one `memory.recall.option_rejected` line: with the reason
 *   `unsupported_provider` for a `rerank` whose `kind` is neither `'local'` nor `'llm'`, else `invalid_value`.
 */
export function assertRecallConfig(recall: ManagerRecallConfig | null | undefined, where: string): void {
  if (recall == null) return;
  // A JavaScript caller's `recall: 'off'` or `budget: 2400` would otherwise read as unset and build on the defaults.
  if (!isSettingsObject(recall)) {
    rejectRecallOption('recall', 'invalid_value', `${where}: memory.recall must be an object ({ budget?, maxTraces?, capture?, retrieval?, order?, rerank? }).`);
  }
  const budget: unknown = recall.budget;
  if (budget != null && !isSettingsObject(budget)) {
    rejectRecallOption('budget', 'invalid_value', `${where}: memory.recall.budget must be an object ({ totalTokens? }).`);
  }
  const total: unknown = recall.budget?.totalTokens;
  if (total != null && !(typeof total === 'number' && Number.isInteger(total) && total >= 0)) {
    rejectRecallOption('budget.totalTokens', 'invalid_value', `${where}: memory.recall.budget.totalTokens must be an integer of at least 0.`);
  }
  const maxTraces: unknown = recall.maxTraces;
  if (maxTraces != null && !(typeof maxTraces === 'number' && Number.isInteger(maxTraces) && maxTraces >= 1 && maxTraces <= MAX_RECALL_COUNT)) {
    rejectRecallOption('maxTraces', 'invalid_value', `${where}: memory.recall.maxTraces must be an integer from 1 to ${MAX_RECALL_COUNT}.`);
  }
  if (recall.capture != null && !CAPTURE_MODES.includes(recall.capture)) {
    rejectRecallOption('capture', 'invalid_value', `${where}: memory.recall.capture must be 'off', 'metadata', 'metadata+stream' or 'metadata+text'.`);
  }
  if (recall.retrieval != null && !RETRIEVAL_MODES.includes(recall.retrieval)) {
    rejectRecallOption('retrieval', 'invalid_value', `${where}: memory.recall.retrieval must be 'dense' or 'hybrid'.`);
  }
  if (recall.order != null && !ORDERS.includes(recall.order)) {
    rejectRecallOption('order', 'invalid_value', `${where}: memory.recall.order must be 'cognitive' or 'relevance'.`);
  }
  assertRerankSetting(recall.rerank, where);
  assertNeighborExpansionSetting(recall.neighborExpansion, where);
  const memoryQuestion: unknown = recall.memoryQuestion;
  if (memoryQuestion != null && typeof memoryQuestion !== 'function') {
    rejectRecallOption('memoryQuestion', 'invalid_value', `${where}: recall.memoryQuestion must be a function of the turn's text.`);
  }
  const constants: unknown = recall.constants;
  if (constants != null) {
    if (!isSettingsObject(constants)) {
      rejectRecallOption('constants', 'invalid_value', `${where}: recall.constants must be an object of numbers.`);
    }
    for (const [name, value] of Object.entries(constants as Record<string, unknown>)) {
      // A misspelt name would otherwise run on the starting value with nothing said.
      if (!CONSTANT_NAMES.includes(name)) {
        rejectRecallOption('constants', 'invalid_value', `${where}: recall.constants.${name} is not a recall constant (${CONSTANT_NAMES.join(', ')}).`);
      }
      if (value == null) continue;
      const finite = typeof value === 'number' && Number.isFinite(value) && value >= 0;
      const fits = COUNT_CONSTANTS.includes(name)
        ? finite && Number.isInteger(value) && value >= 1 && value <= MAX_RECALL_COUNT
        : name === 'nearDuplicate'
          ? finite && value > 0 && value <= 1
          : finite;
      if (!fits) {
        const rule = COUNT_CONSTANTS.includes(name)
          ? `an integer from 1 to ${MAX_RECALL_COUNT}`
          : name === 'nearDuplicate'
            ? 'a number above 0 and at most 1'
            : 'a finite number of at least 0';
        rejectRecallOption('constants', 'invalid_value', `${where}: recall.constants.${name} must be ${rule}.`);
      }
    }
  }
}

/**
 * The configured budget of the memory block, in tokens, its preamble included: `recall.budget.totalTokens`, else
 * {@link DEFAULT_RECALL_BUDGET_TOKENS}.
 */
export function recallBudgetTokens(recall: ManagerRecallConfig | null | undefined): number {
  return recall?.budget?.totalTokens ?? DEFAULT_RECALL_BUDGET_TOKENS;
}

/**
 * The share of a model's context PromptEngine gives retrieved context (`applyTokenBudget`'s `rag` budget), which the
 * memory block and the turn's other retrieved context (RAG, long-term-memory text) share. Fixed at 0.20.
 */
export const PROMPT_CONTEXT_SHARE = 0.2;

/**
 * The memory block's budget on one model: what was asked for, what the model's share and the prompt's fixed parts
 * leave, and why they differ.
 */
export interface EffectiveRecallBudget {
  /** The configured budget (`recall.budget.totalTokens`). */
  requested: number;
  /** The budget the block is rendered in on this model: never above `requested`, never below 0. */
  effective: number;
  /**
   * Set when `effective` is below `requested`: `zero_remaining` when nothing is left; otherwise `fixed_prompt` when
   * what the prompt's fixed parts leave of the model's context is the smaller bound, and `prompt_share` when what is
   * left of the share is.
   */
  clampReason?: 'prompt_share' | 'fixed_prompt' | 'zero_remaining';
  /** The model's retrieved-context share, in tokens. */
  promptShareTokens?: number;
  /** The turn's other retrieved context, in tokens, which the share holds first. */
  otherContextTokens?: number;
  /**
   * The parts of the request that are never reduced, in tokens, when the caller counted them: the prompt's fixed parts
   * and what the request carries beside the prompt (the reservation).
   */
  fixedPromptTokens?: number;
  /**
   * How many tokens the prompt engine counts for one of the block's own on this model, when that is more than 1: what
   * the fixed parts leave is divided by it, so the block fits there by the engine's count too.
   */
  blockTokenRate?: number;
  /**
   * An input was not a finite number of at least 0 (the context size: above 0), so the clamp was skipped and
   * `effective` is `requested`.
   */
  invalid?: true;
}

/**
 * The memory block's budget on one model: the smallest of the configured budget, what is left of the model's
 * retrieved-context share ({@link PROMPT_CONTEXT_SHARE} of `contextTokens`, floored) after the turn's RAG and
 * long-term-memory text, and, when `fixedPromptTokens` is given, what the prompt's fixed parts leave of the model's
 * context (`contextTokens - fixedPromptTokens`, divided by `blockTokenRate` when that is above 1, floored). Never
 * below 0.
 *
 * The fixed parts are the ones no step of the prompt's budget reduces: the system prompt, the current turn's messages,
 * the note's frame line and the host's note, and what the request carries beside the prompt, which the prompt is built
 * with as its reservation (`PromptComponents.reservedTokens`): the tool schemas, where the request carries them, the
 * turn's response schema as its instruction or its payload, a forwarded response format and the request's passthrough
 * parameters (`customModelParams`). The memory block is never reduced either, so without this bound a block that fits
 * the share can still take the request past the model's context.
 *
 * The block's budget is in the assembler's tokens (four characters each) and the fixed parts are in the prompt
 * engine's, which on some model ids counts fewer characters a token: 3.8 for PromptEngine on an id containing
 * `gpt-4`, so 1,000 of the block's tokens read 1,053 there. `blockTokenRate` is that ratio (1.053). Dividing what the
 * fixed parts leave by it gives a budget whose block the engine counts within what is left. A rate of 1 or less
 * changes nothing: the block is never given more than what is left.
 *
 * @param i.totalTokens - The configured budget.
 * @param i.contextTokens - The model's context size as PromptEngine budgets it (`optimalContextTokens`, else `maxContextTokens`).
 * @param i.otherContextTokens - The tokens of the turn's other retrieved context.
 * @param i.fixedPromptTokens - The tokens of the request's fixed parts, the reservation among them, as the prompt
 *   engine counts them. Unset, the context bound is not applied.
 * @param i.blockTokenRate - The prompt engine's count of one of the block's tokens on this model. Unset, not a finite
 *   number, or at most 1, it is taken as 1.
 * @returns The budget, with `invalid` set when an input was not a finite number in range.
 */
export function effectiveRecallBudget(i: {
  totalTokens: number;
  contextTokens: number;
  otherContextTokens: number;
  fixedPromptTokens?: number;
  blockTokenRate?: number;
}): EffectiveRecallBudget {
  const inRange = (n: number): boolean => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const fixedPromptTokens = i.fixedPromptTokens ?? undefined;
  if (
    !inRange(i.totalTokens) ||
    !inRange(i.otherContextTokens) ||
    !inRange(i.contextTokens) ||
    i.contextTokens === 0 ||
    (fixedPromptTokens !== undefined && !inRange(fixedPromptTokens))
  ) {
    return { requested: i.totalTokens, effective: i.totalTokens, invalid: true };
  }
  const promptShareTokens = Math.floor(PROMPT_CONTEXT_SHARE * i.contextTokens);
  const shareLeft = promptShareTokens - i.otherContextTokens;
  const rate = i.blockTokenRate;
  const blockTokenRate = typeof rate === 'number' && Number.isFinite(rate) && rate > 1 ? rate : 1;
  const contextLeft = fixedPromptTokens === undefined ? Number.POSITIVE_INFINITY : Math.floor((i.contextTokens - fixedPromptTokens) / blockTokenRate);
  const effective = Math.max(0, Math.min(i.totalTokens, shareLeft, contextLeft));
  const budget: EffectiveRecallBudget = {
    requested: i.totalTokens,
    effective,
    promptShareTokens,
    otherContextTokens: i.otherContextTokens,
    ...(fixedPromptTokens !== undefined ? { fixedPromptTokens } : {}),
    ...(fixedPromptTokens !== undefined && blockTokenRate > 1 ? { blockTokenRate } : {}),
  };
  if (effective < i.totalTokens) {
    budget.clampReason = effective === 0 ? 'zero_remaining' : contextLeft < shareLeft ? 'fixed_prompt' : 'prompt_share';
  }
  return budget;
}

/** The assembler's token estimate (about four characters a token), with which the GMI sizes the other context. */
export { estimateMemoryTokens } from '../../core/prompt/MemoryPromptAssembler.js';
