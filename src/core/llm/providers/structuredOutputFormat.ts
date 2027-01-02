/**
 * @file structuredOutputFormat.ts
 * @description Provider-specific structured-output payload adapter.
 *
 * Converts a Zod schema + provider id into the per-provider payload shape that
 * agentos plumbs through `GenerateTextOptions._responseFormat` to the
 * underlying `provider.generateCompletion` call. Each provider routes that
 * payload to its native structured-output API surface:
 *
 *   - openai     → response_format: { type: 'json_schema', json_schema: {...} }
 *                  (strict schema normalized with `additionalProperties: false`,
 *                  or degrades to `json_object` when the schema is not strict-compatible)
 *   - bf16       → response_format: { type: 'json_schema', json_schema: {...} }
 *                  (same strict schema normalization and `json_object` fallback as openai)
 *   - voight     → same as openai
 *   - anthropic  → a marker carrying one object schema and its route
 *                  ({@link AnthropicStructuredOutputMarker}): the native JSON
 *                  output format (`output_config.format`) on every model that
 *                  has it when the schema fits its limits, a non-strict forced
 *                  tool call on a model without it or for a schema it cannot
 *                  carry on a model that accepts a forced choice, or none when
 *                  neither carries the schema
 *   - gemini     → generationConfig.responseMimeType + responseSchema
 *   - openrouter → degrades to json_object (OpenRouter has no schema enforcement)
 *   - requesty   → degrades to json_object (aggregator; no cross-upstream schema enforcement)
 *   - opper      → degrades to json_object (gateway; no cross-upstream schema enforcement)
 *
 * @module agentos/core/llm/providers/structuredOutputFormat
 */
import type { ZodType } from 'zod';
import { lowerZodToJsonSchema } from '../../../orchestration/compiler/SchemaLowering.js';
import {
  canUseStrictJsonSchema,
  makeStrictJsonSchema,
} from '../../../api/runtime/openaiResponseFormat.js';
import { anthropicSchemaRoute, type AnthropicSchemaRoute } from './model-strict-tool-use.js';

/**
 * The payload {@link buildResponseFormat} builds for Anthropic: one object
 * schema under a tool-shaped `tool` field, and the route AnthropicProvider
 * takes with it for the model the marker was built for (see
 * {@link anthropicSchemaRoute}). The provider computes the route again for the
 * model it sends to, on this same `input_schema`.
 */
export type AnthropicStructuredOutputMarker = {
  _agentosUseToolForStructuredOutput: true;
  /** `json_schema`, `forced_tool` or `none`, for the model id the builder was given. */
  route: AnthropicSchemaRoute;
  tool: {
    /** The schema's name: the forced tool's name, when that route is taken. */
    name: string;
    /** The object schema, after {@link ensureAnthropicObjectSchema}. */
    input_schema: Record<string, unknown>;
  };
};

/**
 * Input to {@link buildResponseFormat}.
 */
export interface BuildResponseFormatInput {
  /** Provider id (e.g., 'openai', 'anthropic', 'gemini'). */
  provider: string;
  /**
   * Provider-side model id, read for `anthropic` to compute the marker's
   * route. `''` or absent when it is not known yet (a fallback entry that
   * names no model): the route is then decided on the schema alone.
   */
  modelId?: string;
  /** Zod schema describing the desired response shape. */
  schema: ZodType;
  /**
   * Display name for the schema in provider payloads. Surfaces in OpenAI's
   * json_schema.name and Anthropic's tool name. Sanitized to
   * /[a-zA-Z0-9_]/, truncated to 64 chars, falls back to 'response' when
   * empty after sanitization.
   */
  schemaName: string;
}

const SCHEMA_NAME_INVALID_CHARS = /[^a-zA-Z0-9_]/g;
const SCHEMA_NAME_MAX_LEN = 64;

function sanitizeName(name: string): string {
  // Two-pass: replace invalid chars with underscore (preserves boundaries
  // for inputs like "Foo.Bar" → "Foo_Bar"), then collapse the all-invalid
  // case ("!!!" → "___" → "response") via a separate strip-only check.
  // Keeps user-recognizable names while still falling back when nothing
  // useful survives.
  const stripped = name.replace(SCHEMA_NAME_INVALID_CHARS, '');
  if (!stripped) return 'response';
  return name.replace(SCHEMA_NAME_INVALID_CHARS, '_').slice(0, SCHEMA_NAME_MAX_LEN);
}

/** JSON with object keys sorted, so two schemas that differ only in key order compare equal. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/**
 * Merges the schemas that the variants of a top-level union give one property.
 * Enum schemas (a discriminant such as `kind`) become one enum of every value,
 * keeping the fields they all share;
 * otherwise identical schemas collapse to one, and different ones are kept side
 * by side under a nested `anyOf`, which Anthropic accepts below the top level.
 * Keeping only the first variant's schema would tell the model a later
 * variant's value has the first variant's type, and the reply would then fail
 * the caller's Zod schema.
 */
function mergePropertySchemas(schemas: unknown[]): unknown {
  if (schemas.length === 1) {
    return schemas[0];
  }
  if (
    schemas.every(
      (s) => s && typeof s === 'object' && Array.isArray((s as Record<string, unknown>).enum),
    )
  ) {
    const records = schemas as Array<Record<string, unknown>>;
    // Fields every variant gives the same value (`type`, a shared `description`) stay.
    const shared: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(records[0])) {
      if (field === 'enum') continue;
      if (records.every((r) => field in r && stableStringify(r[field]) === stableStringify(value))) {
        shared[field] = value;
      }
    }
    return {
      ...shared,
      enum: Array.from(new Set(records.flatMap((r) => r.enum as unknown[]))),
    };
  }
  const distinct: unknown[] = [];
  const seen = new Set<string>();
  for (const schema of schemas) {
    const key = stableStringify(schema);
    if (!seen.has(key)) {
      seen.add(key);
      distinct.push(schema);
    }
  }
  return distinct.length === 1 ? distinct[0] : { anyOf: distinct };
}

/**
 * Adapt a lowered JSON Schema into a shape Anthropic's tool `input_schema`
 * accepts. The Anthropic Messages API requires the tool input_schema to be a
 * JSON Schema **object** with a top-level `type`, and REJECTS a top-level
 * `oneOf` / `allOf` / `anyOf` (`input_schema does not support … at the top
 * level`). {@link lowerZodToJsonSchema} emits `{ anyOf: [...] }` for a top-level
 * `z.union` / `z.discriminatedUnion` and `{}` for shapes it does not model.
 * Two adaptations:
 *
 *  1. **Union of objects → one merged object.** Union the members' `properties`
 *     (merging same-named `enum` members so a discriminant like `kind` becomes
 *     the full set of variant values, and keeping a shared property's differing
 *     schemas under a nested `anyOf`), and keep in `required` only the fields
 *     required by EVERY member, so variant-specific fields stay optional. The
 *     model returns one flat object; the caller's Zod schema re-validates the
 *     exact variant, so strictness is preserved. Nested `anyOf` (inside a
 *     property / `additionalProperties`) is left intact — Anthropic only forbids
 *     it at the TOP level.
 *  2. **No top-level `type` (e.g. `{}` or a non-object union) → `{ type: 'object' }`**
 *     (mirrors the `?? { type: 'object' }` fallback AnthropicProvider's regular
 *     tool-conversion path applies). A schema already carrying a `type`
 *     passes through unchanged, a `{ type: 'string' }` root included: the
 *     route then turns on whether the root has `properties`
 *     (`jsonOutputSchemaSupported`), not on this wrap.
 *
 * The JSON output format itself takes a root `anyOf` of objects (live-probed
 * 2026-10-19 on claude-haiku-5-5), so the merge is not the API's demand there;
 * it is kept so one object schema decides one route for both the format and
 * the forced tool, whose `input_schema` does need it.
 *
 * @internal Exported for tests: {@link lowerZodToJsonSchema} gives an enum no
 *   other fields, so some merge rules can only be reached with a hand-written
 *   schema. Callers use {@link buildResponseFormat}.
 */
export function ensureAnthropicObjectSchema(jsonSchema: unknown): Record<string, unknown> {
  if (!jsonSchema || typeof jsonSchema !== 'object') {
    return { type: 'object' };
  }
  const schema = jsonSchema as Record<string, unknown>;

  const variants = (
    Array.isArray(schema.anyOf)
      ? schema.anyOf
      : Array.isArray(schema.oneOf)
        ? schema.oneOf
        : null
  ) as Array<Record<string, unknown>> | null;

  if (
    variants &&
    variants.length > 0 &&
    variants.every((v) => v && typeof v === 'object' && v.type === 'object')
  ) {
    // Every variant's schema for each property, in the order properties first appear.
    const propertySchemas = new Map<string, unknown[]>();
    const requiredCounts: Record<string, number> = {};
    for (const variant of variants) {
      const props =
        variant.properties && typeof variant.properties === 'object'
          ? (variant.properties as Record<string, unknown>)
          : {};
      for (const [key, propSchema] of Object.entries(props)) {
        const schemas = propertySchemas.get(key) ?? [];
        schemas.push(propSchema);
        propertySchemas.set(key, schemas);
      }
      const variantRequired = Array.isArray(variant.required)
        ? (variant.required as string[])
        : [];
      for (const field of variantRequired) {
        requiredCounts[field] = (requiredCounts[field] ?? 0) + 1;
      }
    }
    // A field is required in the merged object only when EVERY variant requires
    // it; variant-specific fields must stay optional.
    const required = Object.keys(requiredCounts).filter(
      (field) => requiredCounts[field] === variants.length,
    );
    const mergedProperties: Record<string, unknown> = {};
    for (const [key, schemas] of propertySchemas) {
      mergedProperties[key] = mergePropertySchemas(schemas);
    }
    return {
      type: 'object',
      properties: mergedProperties,
      ...(required.length > 0 ? { required } : {}),
    };
  }

  if ('type' in schema) {
    return schema;
  }
  return { type: 'object', ...schema };
}

/**
 * Build a provider-specific structured-output payload from a Zod schema.
 *
 * @param input - Provider id, Zod schema, schema display name, and for
 *          `anthropic` the model id the route is computed for.
 * @returns Object suitable for `GenerateTextOptions._responseFormat`. The
 *          per-provider implementation routes the payload to its native
 *          structured-output API surface. For `anthropic` it is an
 *          {@link AnthropicStructuredOutputMarker}, whose `route` says which
 *          surface the model given takes with this schema.
 *
 * @example
 * ```ts
 * import { z } from 'zod';
 * import { buildResponseFormat } from '@framers/agentos/core/llm/providers/structuredOutputFormat';
 *
 * const schema = z.object({ verdict: z.enum(['yes', 'no']), confidence: z.number() });
 * const rf = buildResponseFormat({ provider: 'openai', schema, schemaName: 'Verdict' });
 * // → { type: 'json_schema', json_schema: { name: 'Verdict', strict: true, schema: { ... } } }
 * ```
 */
export function buildResponseFormat(
  input: BuildResponseFormatInput,
): Record<string, unknown> {
  const jsonSchema = lowerZodToJsonSchema(input.schema);
  const schemaName = sanitizeName(input.schemaName);

  switch (input.provider) {
    case 'openai':
    case 'bf16':
    case 'voight':
      return canUseStrictJsonSchema(jsonSchema)
        ? {
            type: 'json_schema',
            json_schema: {
              name: schemaName,
              strict: true,
              schema: makeStrictJsonSchema(jsonSchema),
            },
          }
        : { type: 'json_object' };
    case 'anthropic': {
      // One object schema decides the route, and the provider decides again on
      // the very same object for the model it sends to.
      const inputSchema = ensureAnthropicObjectSchema(jsonSchema);
      const marker: AnthropicStructuredOutputMarker = {
        _agentosUseToolForStructuredOutput: true,
        route: anthropicSchemaRoute(input.modelId ?? '', inputSchema),
        tool: {
          name: schemaName,
          input_schema: inputSchema,
        },
      };
      return marker;
    }
    case 'gemini':
    case 'gemini-cli':
      return {
        type: 'json_object',
        _gemini: { responseSchema: jsonSchema },
      };
    case 'openrouter':
    case 'requesty':
    case 'opper':
    default:
      // OpenRouter, Requesty, Opper, and unknown providers: best-effort json_object. The
      // model is asked to return JSON but the schema is not enforced
      // by the provider. Caller-side Zod validation still runs and
      // throws on invalid output rather than retrying.
      return { type: 'json_object' };
  }
}
