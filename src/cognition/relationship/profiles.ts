/**
 * @fileoverview Frozen presets and fail-loud synchronous configuration validation
 * for RelationshipEngine.
 *
 * @module agentos/cognition/relationship/profiles
 */

import { measureLockedPromptChars, promptCharBudgetOf } from './transitions.js';
import {
  RELATIONSHIP_BOUNDARY_RULE_MAX,
  RELATIONSHIP_KEY_REGEX,
  RELATIONSHIP_PROMPT_MAX_TOKENS,
  type RelationshipAxesConfig,
  type RelationshipConfig,
  type RelationshipConsumersConfig,
  type RelationshipLexiconMode,
  type RelationshipOption,
  type RelationshipPresetDefinition,
  type RelationshipProfile,
  type RelationshipWriteMode,
  type ResolvedRelationshipAxisSpec,
  type ResolvedRelationshipConfig,
} from './types.js';

const RESERVED_AXIS_KEYS = new Set<string>(['trust', 'respect', 'affection', 'tension']);
const VALID_PROFILES = new Set<RelationshipProfile>(['professional', 'friendly', 'companion']);
const VALID_LEXICON_MODES = new Set<RelationshipLexiconMode>(['standard', 'technical', 'off']);
const VALID_WRITE_MODES = new Set<RelationshipWriteMode>(['tracked-async', 'sync']);

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const value of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(value);
    }
  }
  return obj;
}

/** Deeply frozen built-in relationship presets. Bare `relationship: true` aliases `'professional'`. */
export const RELATIONSHIP_PRESETS: Readonly<Record<RelationshipProfile, RelationshipPresetDefinition>> = deepFreeze({
  professional: {
    profile: 'professional',
    axes: {
      trust: { initial: 50, decayPerHour: 0 },
      respect: { initial: 50, decayPerHour: 0 },
      affection: { enabled: false, initial: null, decayPerHour: 0 },
      tension: { initial: 0, decayPerHour: 0.5 },
    },
    consumers: {
      promptContext: true,
      moodCoupling: false,
      memorySalience: false,
      avatarBindings: true,
      driftFeed: false,
    },
    lexiconMode: 'technical',
    maxPromptTokens: RELATIONSHIP_PROMPT_MAX_TOKENS,
    writeMode: 'tracked-async',
    maxEventsPerPair: 200,
    disclosureIntervalMs: undefined,
  },
  friendly: {
    profile: 'friendly',
    axes: {
      trust: { initial: 50, decayPerHour: 0 },
      respect: { initial: 50, decayPerHour: 0 },
      affection: { enabled: true, initial: 50, decayPerHour: 0 },
      tension: { initial: 0, decayPerHour: 0.5 },
    },
    consumers: {
      promptContext: true,
      moodCoupling: true,
      memorySalience: true,
      avatarBindings: true,
      driftFeed: true,
    },
    lexiconMode: 'standard',
    maxPromptTokens: RELATIONSHIP_PROMPT_MAX_TOKENS,
    writeMode: 'tracked-async',
    maxEventsPerPair: 200,
    disclosureIntervalMs: undefined,
  },
  companion: {
    profile: 'companion',
    axes: {
      trust: { initial: 50, decayPerHour: 0 },
      respect: { initial: 50, decayPerHour: 0 },
      affection: { enabled: true, initial: 50, decayPerHour: 0 },
      tension: { initial: 0, decayPerHour: 0.5 },
    },
    consumers: {
      promptContext: true,
      moodCoupling: true,
      memorySalience: true,
      avatarBindings: true,
      driftFeed: true,
    },
    lexiconMode: 'standard',
    maxPromptTokens: RELATIONSHIP_PROMPT_MAX_TOKENS,
    writeMode: 'tracked-async',
    maxEventsPerPair: 200,
    disclosureIntervalMs: 10_800_000,
  },
});

function isPlainObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertProfile(value: unknown): RelationshipProfile {
  if (typeof value === 'string' && VALID_PROFILES.has(value as RelationshipProfile)) {
    return value as RelationshipProfile;
  }
  throw new TypeError(
    `relationship: unknown preset '${String(value)}'; expected 'professional', 'friendly', or 'companion'`,
  );
}

function assertAxisValue(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new RangeError(`relationship: ${field} must be a finite number in [0, 100]`);
  }
  return value;
}

function assertDecayRate(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`relationship: ${field} must be a finite number >= 0`);
  }
  return value;
}

function normalizeNeutralTerm(term: string): string {
  return term.normalize('NFC').toLowerCase().replace(/\u2019/g, "'").trim();
}

/**
 * Synchronously validates and normalizes a `RelationshipOption`.
 *
 * - `undefined`, `null`, `false`, or `{ enabled: false }` returns `null` (feature disabled).
 * - `true` strictly aliases `'professional'`.
 * - Invalid presets, types, or numeric bounds throw `TypeError` or `RangeError` immediately.
 */
export function resolveRelationshipConfig(
  option?: RelationshipOption | null,
): ResolvedRelationshipConfig | null {
  if (option === undefined || option === null || option === false) {
    return null;
  }

  let raw: RelationshipConfig;
  if (option === true) {
    raw = { enabled: true, profile: 'professional' };
  } else if (typeof option === 'string') {
    raw = { enabled: true, profile: assertProfile(option) };
  } else if (isPlainObject(option)) {
    raw = option as RelationshipConfig;
  } else {
    throw new TypeError(
      'relationship: option must be a boolean, preset name, or plain configuration object',
    );
  }

  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new TypeError('relationship: enabled must be a boolean');
  }
  if (raw.enabled === false) {
    return null;
  }

  const profile: RelationshipProfile =
    raw.profile === undefined ? 'professional' : assertProfile(raw.profile);
  const preset = RELATIONSHIP_PRESETS[profile];

  // Validate axes
  const rawAxes: RelationshipAxesConfig | undefined = raw.axes;
  if (rawAxes !== undefined && !isPlainObject(rawAxes)) {
    throw new TypeError('relationship: axes must be a plain object');
  }
  if (rawAxes?.trust !== undefined && !isPlainObject(rawAxes.trust)) {
    throw new TypeError('relationship: axes.trust must be a plain object');
  }
  if (rawAxes?.respect !== undefined && !isPlainObject(rawAxes.respect)) {
    throw new TypeError('relationship: axes.respect must be a plain object');
  }
  if (rawAxes?.affection !== undefined && !isPlainObject(rawAxes.affection)) {
    throw new TypeError('relationship: axes.affection must be a plain object');
  }
  if (rawAxes?.tension !== undefined && !isPlainObject(rawAxes.tension)) {
    throw new TypeError('relationship: axes.tension must be a plain object');
  }

  const trustInitial =
    rawAxes?.trust?.initial === undefined
      ? preset.axes.trust.initial
      : assertAxisValue(rawAxes.trust.initial, 'axes.trust.initial');
  const trustDecay =
    rawAxes?.trust?.decayPerHour === undefined
      ? preset.axes.trust.decayPerHour
      : assertDecayRate(rawAxes.trust.decayPerHour, 'axes.trust.decayPerHour');

  const respectInitial =
    rawAxes?.respect?.initial === undefined
      ? preset.axes.respect.initial
      : assertAxisValue(rawAxes.respect.initial, 'axes.respect.initial');
  const respectDecay =
    rawAxes?.respect?.decayPerHour === undefined
      ? preset.axes.respect.decayPerHour
      : assertDecayRate(rawAxes.respect.decayPerHour, 'axes.respect.decayPerHour');

  if (rawAxes?.affection?.enabled !== undefined && typeof rawAxes.affection.enabled !== 'boolean') {
    throw new TypeError('relationship: axes.affection.enabled must be a boolean');
  }
  const affectionEnabled = rawAxes?.affection?.enabled ?? preset.axes.affection.enabled;
  if (rawAxes?.affection?.initial !== undefined) {
    assertAxisValue(rawAxes.affection.initial, 'axes.affection.initial');
  }
  const affectionInitial = affectionEnabled
    ? (rawAxes?.affection?.initial ?? preset.axes.affection.initial ?? 50)
    : null;
  const affectionDecay =
    rawAxes?.affection?.decayPerHour === undefined
      ? preset.axes.affection.decayPerHour
      : assertDecayRate(rawAxes.affection.decayPerHour, 'axes.affection.decayPerHour');

  const tensionInitial =
    rawAxes?.tension?.initial === undefined
      ? preset.axes.tension.initial
      : assertAxisValue(rawAxes.tension.initial, 'axes.tension.initial');
  const tensionDecay =
    rawAxes?.tension?.decayPerHour === undefined
      ? preset.axes.tension.decayPerHour
      : assertDecayRate(rawAxes.tension.decayPerHour, 'axes.tension.decayPerHour');

  // Validate customAxes
  const customAxes: Record<string, ResolvedRelationshipAxisSpec> = {};
  if (raw.customAxes !== undefined) {
    if (!isPlainObject(raw.customAxes)) {
      throw new TypeError('relationship: customAxes must be a plain object');
    }
    for (const [key, spec] of Object.entries(raw.customAxes)) {
      if (!RELATIONSHIP_KEY_REGEX.test(key) || RESERVED_AXIS_KEYS.has(key)) {
        throw new TypeError(`relationship: invalid or reserved customAxes key '${key}'`);
      }
      if (!isPlainObject(spec)) {
        throw new TypeError(`relationship: customAxes.${key} must be a plain object`);
      }
      const { initial, min, max, decayPerHour, baseline } = spec as unknown as {
        initial: unknown;
        min: unknown;
        max: unknown;
        decayPerHour?: unknown;
        baseline?: unknown;
      };
      if (
        typeof min !== 'number' ||
        !Number.isFinite(min) ||
        typeof max !== 'number' ||
        !Number.isFinite(max) ||
        min < -Number.MAX_SAFE_INTEGER ||
        max > Number.MAX_SAFE_INTEGER ||
        min >= max ||
        !Number.isFinite(max - min) ||
        max - min > Number.MAX_SAFE_INTEGER
      ) {
        throw new RangeError(
          `relationship: customAxes.${key} requires finite min < max within [-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER] with (max - min) <= Number.MAX_SAFE_INTEGER`,
        );
      }
      if (typeof initial !== 'number' || !Number.isFinite(initial) || initial < min || initial > max) {
        throw new RangeError(`relationship: customAxes.${key}.initial must lie within [min, max]`);
      }
      const resolvedBaseline = baseline === undefined ? initial : baseline;
      if (
        typeof resolvedBaseline !== 'number' ||
        !Number.isFinite(resolvedBaseline) ||
        resolvedBaseline < min ||
        resolvedBaseline > max
      ) {
        throw new RangeError(`relationship: customAxes.${key}.baseline must lie within [min, max]`);
      }
      const resolvedDecay =
        decayPerHour === undefined
          ? 0
          : assertDecayRate(decayPerHour, `customAxes.${key}.decayPerHour`);

      customAxes[key] = Object.freeze({
        initial,
        min,
        max,
        decayPerHour: resolvedDecay,
        baseline: resolvedBaseline,
      });
    }
  }

  // Validate defaultBoundaries
  const defaultBoundaries: Array<{ readonly id: string; readonly rule: string; readonly locked: boolean }> = [];
  if (raw.defaultBoundaries !== undefined) {
    if (!Array.isArray(raw.defaultBoundaries)) {
      throw new TypeError('relationship: defaultBoundaries must be an array');
    }
    for (let i = 0; i < raw.defaultBoundaries.length; i++) {
      const entry = raw.defaultBoundaries[i];
      if (!isPlainObject(entry)) {
        throw new TypeError(`relationship: defaultBoundaries[${i}] must be a plain object`);
      }
      const id = entry.id;
      const rule = entry.rule;
      const locked = entry.locked;
      if (typeof id !== 'string' || !RELATIONSHIP_KEY_REGEX.test(id)) {
        throw new TypeError(`relationship: defaultBoundaries[${i}].id must match ${RELATIONSHIP_KEY_REGEX}`);
      }
      if (typeof rule !== 'string' || rule.trim().length === 0) {
        throw new TypeError(`relationship: defaultBoundaries[${i}].rule must be a non-empty string`);
      }
      if (rule.length > RELATIONSHIP_BOUNDARY_RULE_MAX) {
        throw new RangeError(
          `relationship: defaultBoundaries[${i}].rule exceeds max length ${RELATIONSHIP_BOUNDARY_RULE_MAX}`,
        );
      }
      if (locked !== undefined && typeof locked !== 'boolean') {
        throw new TypeError(`relationship: defaultBoundaries[${i}].locked must be a boolean`);
      }
      defaultBoundaries.push(Object.freeze({ id, rule: rule.trim(), locked: locked ?? false }));
    }
  }

  // Validate consumers
  if (raw.consumers !== undefined && !isPlainObject(raw.consumers)) {
    throw new TypeError('relationship: consumers must be a plain object');
  }
  const consumers: RelationshipConsumersConfig = {
    promptContext: preset.consumers.promptContext,
    moodCoupling: preset.consumers.moodCoupling,
    memorySalience: preset.consumers.memorySalience,
    avatarBindings: preset.consumers.avatarBindings,
    driftFeed: preset.consumers.driftFeed,
  };
  if (raw.consumers) {
    for (const key of ['promptContext', 'moodCoupling', 'memorySalience', 'avatarBindings', 'driftFeed'] as const) {
      const v = raw.consumers[key];
      if (v !== undefined) {
        if (typeof v !== 'boolean') {
          throw new TypeError(`relationship: consumers.${key} must be a boolean`);
        }
        consumers[key] = v;
      }
    }
  }

  // Validate lexiconMode
  const lexiconMode = raw.lexiconMode ?? preset.lexiconMode;
  if (typeof lexiconMode !== 'string' || !VALID_LEXICON_MODES.has(lexiconMode as RelationshipLexiconMode)) {
    throw new TypeError("relationship: lexiconMode must be 'standard', 'technical', or 'off'");
  }

  // Validate writeMode
  const writeMode = raw.writeMode ?? preset.writeMode;
  if (typeof writeMode !== 'string' || !VALID_WRITE_MODES.has(writeMode as RelationshipWriteMode)) {
    throw new TypeError("relationship: writeMode must be 'tracked-async' or 'sync'");
  }

  // Validate numeric bounds
  const maxPromptTokens = raw.maxPromptTokens ?? preset.maxPromptTokens;
  if (!Number.isInteger(maxPromptTokens) || maxPromptTokens < 16 || maxPromptTokens > RELATIONSHIP_PROMPT_MAX_TOKENS) {
    throw new RangeError(
      `relationship: maxPromptTokens must be an integer in [16, ${RELATIONSHIP_PROMPT_MAX_TOKENS}]`,
    );
  }

  if (consumers.promptContext && defaultBoundaries.some((b) => b.locked)) {
    const charBudget = promptCharBudgetOf(maxPromptTokens);
    const requiredLockedChars = measureLockedPromptChars(defaultBoundaries);
    if (requiredLockedChars > charBudget) {
      throw new RangeError(
        `relationship: locked defaultBoundaries require ${requiredLockedChars} chars, exceeding prompt budget of ${charBudget} chars (maxPromptTokens=${maxPromptTokens})`,
      );
    }
  }

  const maxEventsPerPair = raw.maxEventsPerPair ?? preset.maxEventsPerPair;
  if (!Number.isInteger(maxEventsPerPair) || maxEventsPerPair < 1) {
    throw new RangeError('relationship: maxEventsPerPair must be an integer >= 1');
  }

  if (raw.retentionDays !== undefined) {
    if (typeof raw.retentionDays !== 'number' || !Number.isFinite(raw.retentionDays) || raw.retentionDays < 1) {
      throw new RangeError('relationship: retentionDays must be a finite number >= 1');
    }
  }

  if (raw.cacheTtlMs !== undefined) {
    if (typeof raw.cacheTtlMs !== 'number' || !Number.isFinite(raw.cacheTtlMs) || raw.cacheTtlMs < 0) {
      throw new RangeError('relationship: cacheTtlMs must be a finite number >= 0');
    }
  }

  const cacheMaxEntries = raw.cacheMaxEntries ?? 1_000;
  if (!Number.isInteger(cacheMaxEntries) || cacheMaxEntries < 1) {
    throw new RangeError('relationship: cacheMaxEntries must be an integer >= 1');
  }

  const disclosureIntervalMs =
    raw.disclosureIntervalMs !== undefined ? raw.disclosureIntervalMs : preset.disclosureIntervalMs;
  if (disclosureIntervalMs !== undefined) {
    if (typeof disclosureIntervalMs !== 'number' || !Number.isFinite(disclosureIntervalMs) || disclosureIntervalMs <= 0) {
      throw new RangeError('relationship: disclosureIntervalMs must be a finite number > 0');
    }
  }

  // Validate neutralTerms
  const neutralTerms = new Set<string>();
  if (raw.neutralTerms !== undefined) {
    if (!Array.isArray(raw.neutralTerms)) {
      throw new TypeError('relationship: neutralTerms must be an array of strings');
    }
    for (const term of raw.neutralTerms) {
      if (typeof term !== 'string') {
        throw new TypeError('relationship: neutralTerms entries must be strings');
      }
      const norm = normalizeNeutralTerm(term);
      if (norm.length > 0) neutralTerms.add(norm);
    }
  }

  // Validate callbacks
  if (raw.nowMs !== undefined && typeof raw.nowMs !== 'function') {
    throw new TypeError('relationship: nowMs must be a function');
  }
  if (raw.evaluator !== undefined && typeof raw.evaluator !== 'function') {
    throw new TypeError('relationship: evaluator must be a function');
  }
  if (raw.onDisclosureDue !== undefined && typeof raw.onDisclosureDue !== 'function') {
    throw new TypeError('relationship: onDisclosureDue must be a function');
  }
  if (raw.onCrisisSignal !== undefined && typeof raw.onCrisisSignal !== 'function') {
    throw new TypeError('relationship: onCrisisSignal must be a function');
  }
  if (raw.onCrisisBypassed !== undefined && typeof raw.onCrisisBypassed !== 'function') {
    throw new TypeError('relationship: onCrisisBypassed must be a function');
  }
  if (raw.onError !== undefined && typeof raw.onError !== 'function') {
    throw new TypeError('relationship: onError must be a function');
  }

  return Object.freeze({
    profile,
    axes: Object.freeze({
      trust: Object.freeze({ initial: trustInitial, decayPerHour: trustDecay }),
      respect: Object.freeze({ initial: respectInitial, decayPerHour: respectDecay }),
      affection: Object.freeze({
        enabled: affectionEnabled,
        initial: affectionInitial,
        decayPerHour: affectionDecay,
      }),
      tension: Object.freeze({ initial: tensionInitial, decayPerHour: tensionDecay }),
    }),
    customAxes: Object.freeze(customAxes),
    defaultBoundaries: Object.freeze(defaultBoundaries),
    consumers: Object.freeze(consumers),
    lexiconMode: lexiconMode as RelationshipLexiconMode,
    neutralTerms,
    evaluator: raw.evaluator,
    maxPromptTokens,
    writeMode: writeMode as RelationshipWriteMode,
    cacheTtlMs: raw.cacheTtlMs,
    cacheMaxEntries,
    maxEventsPerPair,
    retentionDays: raw.retentionDays,
    store: raw.store,
    nowMs: raw.nowMs ?? Date.now,
    disclosureIntervalMs,
    onDisclosureDue: raw.onDisclosureDue,
    onCrisisSignal: raw.onCrisisSignal,
    onCrisisBypassed: raw.onCrisisBypassed,
    onError: raw.onError,
  });
}
