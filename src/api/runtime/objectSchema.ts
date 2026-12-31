/** What `generateObject()` and `streamObject()` share: the schema in the system prompt, and a stored JSON Schema. */
import type { ZodType } from 'zod';
import type { SystemContentBlock } from '../generateText.js';
import { referencedSchema } from './schemaTokenEstimate.js';
import { buildSchemaInstructionText, compileJsonSchema, isZodSchema, type CompiledJsonSchema, type JsonSchemaObject } from './structuredReply.js';

/** A stored JSON Schema, as an object call sends it and checks the answer. */
export interface StoredSchema extends CompiledJsonSchema {
  name: string;
  /** The caller's system prompt and the schema. */
  system: string | SystemContentBlock[];
  /** The value in an answer, or in as much of one as has come. */
  unwrap(answer: unknown): unknown;
}

/**
 * The stored JSON Schema of an object call, compiled before anything is sent, or undefined when its schema is Zod's.
 *
 * JSON mode answers with an object. A schema for anything else is asked for as the one field of an object, whose value
 * is then checked. The schema stands beside that object in the prompt and not inside a schema of it, where its
 * references to itself (`#/definitions/...`) would point elsewhere.
 *
 * @throws {TypeError} For a schema that is neither kind, holds Zod schemas as an object's fields, or does not compile.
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
  const { schema } = opts;
  if (isZodSchema(schema)) return undefined;
  if (Object.prototype.toString.call(schema) !== '[object Object]' || Object.values(schema).some(isZodSchema)) {
    throw new TypeError(`${caller} requires a Zod 4 schema or a JSON Schema object.`);
  }
  let compiled: CompiledJsonSchema;
  try {
    compiled = compileJsonSchema(schema);
  } catch (error) {
    throw new TypeError(`${caller}: the schema is not a valid JSON Schema: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { jsonSchema } = compiled;
  const name = opts.schemaName ?? 'response';
  const root = referencedSchema(jsonSchema, jsonSchema);
  const types = root.type === undefined && Array.isArray(root.enum) ? root.enum.map((value) => typeof value) : [root.type].flat();
  const field = types[0] === undefined || types.includes('object') ? undefined : root.type === 'array' ? 'items' : 'value';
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
  return {
    ...compiled,
    name,
    system: buildSchemaSystemPrompt(opts.system, instruction, opts.schemaCacheTtl),
    // An answer that came without the object is taken as it is: no object fits such a schema.
    unwrap: (answer) =>
      field !== undefined && answer !== null && typeof answer === 'object' && !Array.isArray(answer)
        ? (answer as JsonSchemaObject)[field]
        : answer,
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
