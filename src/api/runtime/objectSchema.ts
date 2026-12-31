/** What `generateObject()` and `streamObject()` share: the schema in the system prompt, and a stored JSON Schema. */
import type { ZodType } from 'zod';
import type { SystemContentBlock } from '../generateText.js';
import { referencedSchema } from './schemaTokenEstimate.js';
import {
  buildSchemaInstructionText, compileJsonSchema, isZodSchema, schemaDocumentOf,
  type CompiledJsonSchema, type JsonSchemaObject, type StructuredCheck,
} from './structuredReply.js';

/** A stored JSON Schema, as an object call sends it and checks the answer. */
export interface StoredSchema {
  name: string;
  jsonSchema: JsonSchemaObject;
  /** The caller's system prompt and the schema. */
  system: string | SystemContentBlock[];
  /** The value in an answer, or in as much of one as has come. */
  unwrap(answer: unknown): unknown;
  /** Checks the value in a whole answer. */
  check(answer: unknown): StructuredCheck;
}

/** The words of a JSON Schema that say what a value is. A root with none of them is most likely an example, or a map of fields. */
const DESCRIBING = new Set([
  '$dynamicRef', '$ref', '$schema', 'additionalItems', 'additionalProperties', 'allOf', 'anyOf', 'const', 'contains',
  'dependencies', 'dependentRequired', 'dependentSchemas', 'enum', 'exclusiveMaximum', 'exclusiveMinimum', 'format', 'if',
  'items', 'maxItems', 'maxLength', 'maxProperties', 'maximum', 'minItems', 'minLength', 'minProperties', 'minimum',
  'multipleOf', 'not', 'oneOf', 'pattern', 'patternProperties', 'prefixItems', 'properties', 'propertyNames', 'required',
  'type', 'unevaluatedItems', 'unevaluatedProperties', 'uniqueItems',
]);

/** Whether a Zod schema stands anywhere in an object. */
function holdsZod(document: JsonSchemaObject): boolean {
  let found = false;
  JSON.stringify(document, (_key, value: unknown) => {
    found ||= isZodSchema(value);
    return found ? undefined : value;
  });
  return found;
}

/** Whether a schema describes an object and nothing else: by its type, by the fields it names, or in every branch of a union. */
function describesObject(root: JsonSchemaObject, node: unknown, depth = 0): boolean {
  if (!node || typeof node !== 'object' || depth > 8) return false;
  const schema = referencedSchema(root, node as JsonSchemaObject);
  const { type, properties, required, anyOf, oneOf, allOf } = schema;
  if (type !== undefined) return type === 'object';
  // A value the schema lists decides before the fields it names: `{ properties: {}, const: [1] }` takes a list alone.
  const listed = 'const' in schema ? [schema.const] : Array.isArray(schema.enum) ? schema.enum : undefined;
  if (listed) return listed.every((value) => Object.prototype.toString.call(value) === '[object Object]');
  if (properties !== undefined || required !== undefined) return true;
  const describes = (each: unknown) => describesObject(root, each, depth + 1);
  return [anyOf, oneOf].some((union) => Array.isArray(union) && union.length > 0 && union.every(describes))
    || (Array.isArray(allOf) && allOf.some(describes));
}

/**
 * The stored JSON Schema of an object call, compiled before anything is sent, or undefined when its schema is Zod's.
 *
 * JSON mode answers with an object. A schema that does not describe one is asked for as the one field of an object,
 * whose value is then checked. The schema stands beside that object in the prompt and not inside a schema of it, where its
 * references to itself (`#/definitions/...`) would point elsewhere.
 *
 * @throws {TypeError} For a schema that is neither kind, holds Zod schemas, says nothing about a value, or does not compile.
 */
export function storedSchemaOf(
  opts: {
    schema: ZodType | JsonSchemaObject;
    schemaName?: string;
    schemaDescription?: string;
    system?: string | SystemContentBlock[];
    schemaCacheTtl?: '5m' | '1h';
  },
  caller: 'generateObject' | 'streamObject',
): StoredSchema | undefined {
  if (isZodSchema(opts.schema)) return undefined;
  const schema = schemaDocumentOf(opts.schema);
  if (!schema || holdsZod(schema)) {
    throw new TypeError(`${caller} requires a Zod 4 schema or a JSON Schema object.`);
  }
  const words = Object.keys(schema);
  if (words.length > 0 && !words.some((word) => DESCRIBING.has(word))) {
    throw new TypeError(`${caller}: the schema has no JSON Schema keyword that describes a value (${words.slice(0, 5).join(', ')}). Any value passes \`{}\`.`);
  }
  let compiled: CompiledJsonSchema;
  try {
    compiled = compileJsonSchema(schema);
  } catch (error) {
    throw new TypeError(`${caller}: the schema is not a valid JSON Schema: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { jsonSchema } = compiled;
  const name = opts.schemaName ?? 'response';
  const field = describesObject(jsonSchema, jsonSchema)
    ? undefined
    : referencedSchema(jsonSchema, jsonSchema).type === 'array' ? 'items' : 'value';
  const instruction = field === undefined
    ? buildSchemaInstructionText(jsonSchema, name, opts.schemaDescription)
    : [
        `You MUST respond with ONLY a valid JSON object of the form {"${field}": ...} — no markdown, no code fences, no explanation.`,
        `The value of "${field}" should be a "${name}".`,
        ...(opts.schemaDescription ? [opts.schemaDescription] : []),
        '',
        `The value of "${field}" MUST conform to this JSON Schema:`,
        JSON.stringify(jsonSchema, null, 2),
      ].join('\n');
  const isObject = (answer: unknown): answer is JsonSchemaObject => answer !== null && typeof answer === 'object' && !Array.isArray(answer);
  // An answer without the field is taken as it is, and the check decides.
  const unwrap = (answer: unknown): unknown =>
    field !== undefined && isObject(answer) && Object.prototype.hasOwnProperty.call(answer, field) ? answer[field] : answer;
  return {
    name,
    jsonSchema,
    system: buildSchemaSystemPrompt(opts.system, instruction, opts.schemaCacheTtl),
    unwrap,
    check: (answer) => {
      const value = unwrap(answer);
      const checked = compiled.checkValue(value);
      // An object with another key: "must be array" would tell the model to break the form it was asked for.
      return !checked.ok && field !== undefined && value === answer && isObject(answer)
        ? { ...checked, issues: [`- <root>: the answer must be {"${field}": ...}`] }
        : checked;
    },
  };
}

/**
 * The system prompt of an object call: the caller's, then the schema's instruction. Blocks keep their cache flags, and
 * the schema's block is marked for caching, with the lifetime the call names; with none named, the provider checks it
 * against the shortest prefix its model caches. A string stays a string unless a lifetime is named.
 */
export function buildSchemaSystemPrompt(
  userSystem: string | SystemContentBlock[] | undefined,
  schemaText: string,
  schemaCacheTtl?: '5m' | '1h',
): string | SystemContentBlock[] {
  if (!Array.isArray(userSystem) && schemaCacheTtl === undefined) {
    return userSystem ? `${userSystem}\n\n${schemaText}` : schemaText;
  }
  const blocks = Array.isArray(userSystem) ? userSystem : userSystem ? [{ text: userSystem }] : [];
  return [
    ...blocks,
    {
      text: schemaText,
      cacheBreakpoint: true,
      ...(schemaCacheTtl === undefined ? { _autoCacheFloor: true } : {}),
      // The schema's bytes are stable per call site, so a site whose calls come more than five minutes apart asks for an hour.
      ...(schemaCacheTtl === '1h' ? { cacheTtl: '1h' as const } : {}),
    },
  ];
}
