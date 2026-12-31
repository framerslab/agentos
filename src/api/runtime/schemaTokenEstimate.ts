/**
 * @file schemaTokenEstimate.ts
 * @description Estimate the output-token budget needed to produce a complete
 * JSON value matching a Zod schema or a stored JSON Schema.
 *
 * Used by `generateObject()` to auto-size `maxTokens` when the caller doesn't
 * pass an explicit value. Without this, complex nested-array schemas (e.g.
 * `z.array(z.object({...}))`) reliably truncate at the provider default of
 * ~256–512 tokens and the resulting JSON fails to parse.
 *
 * Walks Zod schemas directly (without lowering them) so it works on
 * both Zod v3 (`_def.typeName`) and Zod v4 (`_def.type`) without a runtime
 * Zod dependency on a specific version.
 */
import type { JsonSchemaObject } from './structuredReply.js';

const TOKENS_PER_LEAF = 30;       // average tokens per primitive field
const TOKENS_PER_ARRAY_ITEM = 60; // assumed per-element budget for typical strings
const MIN_BUDGET = 512;
// 2026-05-30: raised 8192 -> 32000. The old 8192 ceiling truncated large-output
// schemas (e.g. a `source: z.string().max(80_000)` codegen field) even when the
// model supports far more, which forced every such caller to pass maxTokens by
// hand. Sonnet 4.x supports ~64K output and Opus 4.8 128K, so 32000 is a safe
// auto-estimate ceiling; callers needing more still pass maxTokens explicitly.
const MAX_BUDGET = 32000;
const HEADROOM = 1.5;             // 50% headroom for prose-heavy fields
const MAX_DEPTH = 8;              // recursion safety on cyclic-ish schemas

/**
 * Returns the estimated `maxTokens` budget for the given Zod schema.
 *
 * Result is clamped to [{@link MIN_BUDGET}, {@link MAX_BUDGET}]. Callers that
 * need a different budget should pass `opts.maxTokens` explicitly.
 *
 * @param schema - Any Zod schema instance (v3 or v4).
 * @returns A token budget suitable for the provider's `max_tokens`/`max_output_tokens` field.
 */
export function estimateMaxTokensForZodSchema(schema: unknown): number {
  return budget(walk(schema, 0));
}

function budget(tokens: number): number {
  const estimate = Math.ceil(tokens * HEADROOM);
  if (estimate < MIN_BUDGET) return MIN_BUDGET;
  if (estimate > MAX_BUDGET) return MAX_BUDGET;
  return estimate;
}

/** The places a document names: `$anchor: 'rule'`, and draft-07's `$id: '#rule'`. */
const anchors = new WeakMap<JsonSchemaObject, Map<string, JsonSchemaObject>>();
function anchorsOf(root: JsonSchemaObject): Map<string, JsonSchemaObject> {
  let named = anchors.get(root);
  if (!named) {
    named = new Map();
    const read = (value: unknown, depth: number): void => {
      if (!value || typeof value !== 'object' || depth > 64) return;
      const { $anchor, $id } = value as JsonSchemaObject;
      if (typeof $anchor === 'string') named!.set(`#${$anchor}`, value as JsonSchemaObject);
      if (typeof $id === 'string' && $id.startsWith('#')) named!.set($id, value as JsonSchemaObject);
      for (const inner of Object.values(value)) read(inner, depth + 1);
    };
    read(root, 0);
    anchors.set(root, named);
  }
  return named;
}

/** The schema a node stands for: the end of its references inside the document. The checker has resolved every reference by then. */
export function referencedSchema(root: JsonSchemaObject, node: JsonSchemaObject): JsonSchemaObject {
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const ref = node.$ref;
    if (ref === '#') return root;
    if (typeof ref !== 'string' || !ref.startsWith('#')) break;
    if (!ref.startsWith('#/')) {
      const named = anchorsOf(root).get(ref);
      if (!named) break;
      node = named;
      continue;
    }
    let target: unknown = root;
    for (const part of ref.slice(2).split('/')) {
      const key = decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~');
      if (!target || typeof target !== 'object' || !Object.prototype.hasOwnProperty.call(target, key)) return node;
      target = (target as JsonSchemaObject)[key];
    }
    if (!target || typeof target !== 'object') break;
    node = target as JsonSchemaObject;
  }
  return node;
}

/** {@link estimateMaxTokensForZodSchema} for a JSON Schema that has compiled, by the same rules. */
export function estimateMaxTokensForJsonSchema(root: JsonSchemaObject): number {
  // A definition many fields share is sized once at each depth.
  const seen = Array.from({ length: MAX_DEPTH + 1 }, () => new Map<JsonSchemaObject, number>());
  function estimate(value: unknown, depth: number, above: readonly unknown[]): number {
    if (!value || typeof value !== 'object' || depth > MAX_DEPTH) return TOKENS_PER_LEAF;
    const node = value as JsonSchemaObject;
    const known = seen[depth].get(node);
    if (known !== undefined) return known;
    // A definition that refers to itself, a tree's node, is sized two levels deep.
    if (above.filter((each) => each === node).length > 1) return TOKENS_PER_LEAF;
    const path = [...above, node];
    const child = (entry: unknown) => estimate(entry, depth + 1, path);
    /** What stands in a list, or in a map under names of its own: some, and never fewer than the schema asks for. */
    const several = (item: unknown, atLeast: unknown, counted = 0): number => {
      const own = item && typeof item === 'object' ? referencedSchema(root, item as JsonSchemaObject) : undefined;
      const usual = counted > 0 ? 0 : own?.type === 'object' || own?.properties ? 6 : 8;
      return Math.max(usual, Number(atLeast ?? 0) - counted) * Math.max(child(item), TOKENS_PER_ARRAY_ITEM);
    };

    // What stands beside a reference applies as well.
    const target = referencedSchema(root, node);
    let tokens = target === node ? 0 : estimate(target, depth, path);
    const others = [node.additionalProperties, ...Object.values(node.patternProperties ?? {})].filter((each) => each && typeof each === 'object');
    if (node.type === 'object' || node.properties || node.required || others.length > 0) {
      tokens += 64;
      for (const [key, field] of Object.entries(node.properties ?? {})) {
        tokens += key.length + 8 + child(field);
        if (tokens >= MAX_BUDGET) break;
      }
      // A field can be required without being described.
      for (const key of Array.isArray(node.required) ? node.required : []) {
        if (!Object.prototype.hasOwnProperty.call(node.properties ?? {}, key)) tokens += String(key).length + 8 + TOKENS_PER_LEAF;
      }
      for (const field of others) tokens += several(field, node.minProperties);
    }
    if (node.type === 'array' || node.items !== undefined || node.prefixItems !== undefined) {
      // The items that have a schema of their own by position, and the one for those after them.
      const first = [node.prefixItems, node.items].find(Array.isArray) ?? [];
      tokens += 24 + first.reduce((sum: number, own) => sum + child(own), 0)
        + several(Array.isArray(node.items) ? node.additionalItems : node.items, node.minItems, first.length);
    }
    // The fields of a branch come beside the node's own: one branch of a union, every branch of an intersection.
    for (const union of [node.anyOf, node.oneOf]) {
      if (Array.isArray(union)) tokens += Math.max(0, ...union.map(child));
    }
    if (Array.isArray(node.allOf)) tokens += node.allOf.reduce((sum: number, part) => sum + child(part), 0);
    const length = node.maxLength ?? node.minLength;
    if (typeof length === 'number') tokens = Math.max(tokens, Math.ceil(length / 4));
    // A listed value is written out as it stands, an object or a list too.
    for (const value of [...(Array.isArray(node.enum) ? node.enum : []), ...('const' in node ? [node.const] : [])]) {
      tokens = Math.max(tokens, (JSON.stringify(value) ?? '').length + 4);
    }
    seen[depth].set(node, tokens || TOKENS_PER_LEAF);
    return tokens || TOKENS_PER_LEAF;
  }
  return budget(estimate(root, 0, []));
}

/**
 * Recursive token estimate for a single Zod node.
 *
 * - `ZodOptional` / `ZodNullable` / `ZodDefault` / `ZodReadonly` / `ZodEffects`
 *   are unwrapped (they contribute the inner schema's budget, not their own).
 * - `ZodObject` walks `_def.shape` (a function in v3, a record in v4).
 * - `ZodArray` reads the inner element from `_def.element` (v4) or `_def.type` (v3),
 *   and budgets for an assumed item count of 6 (objects) / 8 (primitives).
 * - `ZodEnum` / `ZodNativeEnum` / `ZodLiteral` are bounded by the longest value.
 * - `ZodUnion` / `ZodDiscriminatedUnion` budget for the worst-case branch.
 */
function walk(node: unknown, depth: number): number {
  if (!node || depth > MAX_DEPTH) return TOKENS_PER_LEAF;
  const def = (node as { _def?: Record<string, unknown> })._def;
  if (!def) return TOKENS_PER_LEAF;

  // Zod v3 uses `_def.typeName` ("ZodObject"). Zod v4 uses `_def.type` ("object").
  // Normalize to the v3 form so the switch below has one shape to match against.
  const typeNameV3 = def.typeName as string | undefined;
  const typeV4 = def.type as string | undefined;
  const kind: string = typeNameV3
    ?? (typeV4 ? `Zod${typeV4[0].toUpperCase()}${typeV4.slice(1)}` : '');

  switch (kind) {
    case 'ZodOptional':
    case 'ZodNullable':
    case 'ZodDefault':
    case 'ZodReadonly':
    case 'ZodEffects':
      return walk(def.innerType ?? def.schema, depth + 1);

    case 'ZodObject': {
      // v3: shape is a function returning the shape object.
      // v4: shape is the shape object directly.
      const shapeRaw = def.shape;
      const shape: Record<string, unknown> = typeof shapeRaw === 'function'
        ? (shapeRaw as () => Record<string, unknown>)()
        : (shapeRaw as Record<string, unknown> | undefined) ?? {};
      let sum = 64; // braces, commas, base structure overhead
      for (const key of Object.keys(shape)) {
        sum += key.length + 8;            // field name + JSON syntax
        sum += walk(shape[key], depth + 1);
      }
      return sum;
    }

    case 'ZodArray': {
      // v3 stores element on def.type (a Zod schema), v4 on def.element.
      const inner = (def.element ?? def.type) as { _def?: Record<string, unknown> } | undefined;
      const itemBudget = walk(inner, depth + 1);
      const innerKind = inner?._def?.typeName ?? inner?._def?.type;
      const isObjectItem = innerKind === 'ZodObject' || innerKind === 'object';
      const assumedCount = isObjectItem ? 6 : 8;
      return 24 + assumedCount * Math.max(itemBudget, TOKENS_PER_ARRAY_ITEM);
    }

    case 'ZodEnum':
    case 'ZodNativeEnum': {
      const valuesSrc = (def.values as unknown) ?? Object.values((def.entries as Record<string, unknown> | undefined) ?? {});
      const arr = Array.isArray(valuesSrc) ? valuesSrc : Object.values(valuesSrc as Record<string, unknown>);
      return arr.length > 0
        ? Math.max(...arr.map((v) => String(v).length)) + 4
        : TOKENS_PER_LEAF;
    }

    case 'ZodLiteral':
      return String(def.value ?? '').length + 4;

    case 'ZodUnion':
    case 'ZodDiscriminatedUnion': {
      const opts = (def.options as unknown[] | undefined) ?? [];
      return opts.length > 0
        ? Math.max(...opts.map((o) => walk(o, depth + 1)))
        : TOKENS_PER_LEAF;
    }

    case 'ZodString': {
      const maxChars = stringMaxChars(def);
      // A bounded string contributes ~maxChars/4 tokens (~4 chars/token); the
      // global HEADROOM multiplier covers denser code / JSON-escaped text.
      // Unbounded strings keep the small leaf default — the caller should add
      // .max() or pass an explicit maxTokens for large free-form output.
      return maxChars && maxChars > 0 ? Math.ceil(maxChars / 4) : TOKENS_PER_LEAF;
    }

    default:
      return TOKENS_PER_LEAF;
  }
}

/**
 * Extracts a string's `.max(N)` character constraint across Zod v3 + v4
 * internal shapes. Returns null when the string is unbounded.
 *
 * - Zod v3: `_def.checks` is `[{ kind: 'max', value: N }]`.
 * - Zod v4: the constraint nests under `_zod.def` (or `def`) with
 *   `check: 'max_length'` and a numeric `maximum`.
 */
function stringMaxChars(def: Record<string, unknown>): number | null {
  const checks = def.checks as unknown;
  if (!Array.isArray(checks)) return null;
  for (const c of checks) {
    const check = c as Record<string, unknown> | null;
    if (!check) continue;
    if (check.kind === 'max' && typeof check.value === 'number') {
      return check.value;
    }
    const inner = ((check._zod as Record<string, unknown> | undefined)?.def
      ?? (check.def as Record<string, unknown> | undefined)
      ?? check) as Record<string, unknown>;
    if (
      (inner.check === 'max_length' || inner.check === 'max')
      && typeof inner.maximum === 'number'
    ) {
      return inner.maximum;
    }
  }
  return null;
}
