/** Schema preparation shared by generateObject and streamObject. */
import type { ZodType } from 'zod';
import type { SystemContentBlock } from '../generateText.js';
import { jsonModeNeedsObject } from './responseFormatForProvider.js';
import { referencedSchema } from './schemaTokenEstimate.js';
import { isZodSchema, resolveStructuredReply, type JsonSchemaObject } from './structuredReply.js';

/** Compile a stored schema once, before resolving a provider or starting a stream. */
export function prepareObjectSchema(
  opts: {
    schema: ZodType | JsonSchemaObject;
    schemaName?: string;
    schemaDescription?: string;
    system?: string | SystemContentBlock[];
    schemaCacheTtl?: '5m' | '1h';
    elements?: string;
  },
  caller: 'generateObject' | 'streamObject',
) {
  const { schema, schemaName, schemaDescription } = opts;
  if (isZodSchema(schema)) return { zod: schema };
  if (caller === 'streamObject' && opts.elements !== undefined) {
    throw new TypeError('streamObject(): elements requires a Zod 4 schema.');
  }
  if (schema && Object.values(schema).some(isZodSchema)) {
    throw new TypeError(`${caller} requires a Zod 4 schema.`);
  }
  const reply = resolveStructuredReply({ schema, name: schemaName, description: schemaDescription })!;
  const array = referencedSchema(reply.jsonSchema, reply.jsonSchema).type === 'array';
  const system = buildSchemaSystemPrompt(opts.system, reply.instruction, opts.schemaCacheTtl);
  // Keep the schema a document in its own right. Nesting it under properties.items would break local refs.
  const envelope = array && buildSchemaSystemPrompt(opts.system, [
    'Return ONLY a JSON object of the form {"items": [...]}.',
    `The "items" array must match the JSON Schema for "${reply.name}" below.`,
    schemaDescription,
    JSON.stringify(reply.jsonSchema, null, 2),
  ].filter(Boolean).join('\n'), opts.schemaCacheTtl);
  return {
    raw: {
      ...reply,
      system,
      systemForProvider: envelope ? (id: string) => jsonModeNeedsObject(id) ? envelope : system : undefined,
      // During streaming previews the provider is still pending. The final check knows which hop answered.
      unwrap(value: unknown, provider?: string): unknown {
        if (!array || (provider && !jsonModeNeedsObject(provider))) return value;
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        return (value as JsonSchemaObject).items;
      },
    },
  };
}

/** Append one schema block, preserving caller cache markers and any explicit schema TTL. */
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
      // With no explicit TTL, the provider decides whether this prefix is long enough to cache.
      ...(schemaCacheTtl === undefined ? { _autoCacheFloor: true } : {}),
      ...(schemaCacheTtl === '1h' ? { cacheTtl: '1h' as const } : {}),
    },
  ];
}
