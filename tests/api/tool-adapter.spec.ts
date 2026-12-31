// packages/agentos/tests/api/tool-adapter.spec.ts
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';
import { adaptTools, adaptToolsToMap, mergeAdaptableTools } from '../../src/api/toolAdapter.js';

describe('adaptTools', () => {
  it('adapts JSON Schema tool', () => {
    const tools = adaptTools({
      search: {
        description: 'Search the web',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
        execute: async ({ query }: any) => ({ results: [query] }),
      },
    });
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('search');
    expect(tools[0].description).toBe('Search the web');
    expect(tools[0].inputSchema.type).toBe('object');
  });

  it('gives the model a Zod schema as JSON Schema, with its descriptions and limits', () => {
    const [tool] = adaptTools({
      forecast: {
        parameters: z.object({
          city: z.string().describe('City name'),
          days: z.number().int().min(1).max(14).default(3),
          unit: z.enum(['c', 'f']).optional(),
          from: z.date().optional(),
        }),
        execute: async () => 'sunny',
      },
    });
    expect(tool.inputSchema).toEqual({
      type: 'object',
      properties: {
        city: { type: 'string', description: 'City name' },
        days: { type: 'integer', minimum: 1, maximum: 14, default: 3 },
        unit: { type: 'string', enum: ['c', 'f'] },
        from: {},
      },
      required: ['city'],
    });
  });

  it('refuses a Zod 3 schema, naming the tool', () => {
    expect(() => adaptTools({ forecast: { parameters: z3.object({ city: z3.string() }) } })).toThrow(/"forecast".*Zod 3/);
  });

  it('keeps what the host says of side effects, and says nothing for a host that did not', () => {
    const execute = async () => 'done';
    const flags = (entry: object) =>
      adaptTools({ named: { ...entry, parameters: {} }, external: { ...entry, execute } } as never).map((tool) => tool.hasSideEffects);
    expect(flags({ hasSideEffects: true })).toEqual([true, true]);
    expect(flags({ hasSideEffects: false })).toEqual([false, false]);
    expect(flags({})).toEqual([undefined, undefined]);
  });

  it('passes through ITool instances', () => {
    const tool = {
      id: 'test-v1',
      name: 'test',
      displayName: 'Test',
      description: 'A test',
      inputSchema: { type: 'object', properties: {} },
      hasSideEffects: false,
      execute: async () => ({ success: true, output: 'ok' }),
    };
    const tools = adaptTools({ test: tool as any });
    expect(tools).toHaveLength(1);
    expect(tools[0].id).toBe('test-v1');
  });

  it('returns empty array for undefined', () => {
    expect(adaptTools(undefined)).toEqual([]);
  });

  it('adapts external tool registries provided as Map entries', async () => {
    const tools = adaptTools(
      new Map([
        [
          'open_profile',
          {
            description: 'Load a saved profile record by ID.',
            inputSchema: {
              type: 'object',
              properties: { profileId: { type: 'string' } },
              required: ['profileId'],
            },
            execute: async (_args: any) => ({
              success: true,
              output: { profile: { id: 'profile-1' } },
            }),
          },
        ],
      ])
    );

    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe('open_profile');
    expect(tools[0]?.inputSchema.required).toEqual(['profileId']);
    await expect(tools[0]?.execute({ profileId: 'profile-1' }, {} as any)).resolves.toMatchObject({
      success: true,
      output: { profile: { id: 'profile-1' } },
    });
  });

  it('adapts ToolDefinitionForLLM arrays as prompt-only tools', async () => {
    const tools = adaptTools([
      {
        name: 'open_profile',
        description: 'Load a saved profile record by ID.',
        inputSchema: {
          type: 'object',
          properties: { profileId: { type: 'string' } },
          required: ['profileId'],
        },
      },
    ]);

    expect(tools).toHaveLength(1);
    await expect(tools[0]?.execute({ profileId: 'profile-1' }, {} as any)).resolves.toMatchObject({
      success: false,
      error: 'No executor configured for prompt-only tool "open_profile".',
    });
  });

  it('converts adaptable tool inputs into a named tool map', () => {
    const tools = adaptToolsToMap([
      {
        name: 'open_profile',
        description: 'Load a saved profile record by ID.',
        inputSchema: {
          type: 'object',
          properties: { profileId: { type: 'string' } },
          required: ['profileId'],
        },
      },
    ]);

    expect(Object.keys(tools)).toEqual(['open_profile']);
    expect(tools.open_profile).toMatchObject({
      name: 'open_profile',
      description: 'Load a saved profile record by ID.',
    });
  });

  it('preserves a tool named __proto__ when adapting and merging definitions', () => {
    const tools = adaptToolsToMap({ ['__proto__']: { description: 'Read a draft' } });
    expect(Object.keys(tools)).toEqual(['__proto__']);
    const merged = mergeAdaptableTools(tools, { ['__proto__']: { description: 'Read a note' } });
    expect(Object.keys(merged!)).toEqual(['__proto__']);
    expect(merged!['__proto__'].description).toBe('Read a note');
    expect(Object.getPrototypeOf(merged!)).toBe(Object.prototype);
  });

  it('merges adaptable tool inputs with later inputs winning by name', () => {
    const merged = mergeAdaptableTools(
      new Map([
        [
          'search',
          {
            description: 'Shared search tool.',
            inputSchema: { type: 'object', properties: {} },
            execute: async () => ({ success: true, output: 'shared' }),
          },
        ],
      ]),
      {
        search: {
          description: 'Agent-specific search tool.',
          parameters: { type: 'object', properties: {} },
          execute: async () => ({ success: true, output: 'agent' }),
        },
      }
    );

    expect(Object.keys(merged ?? {})).toEqual(['search']);
    expect(merged?.search).toMatchObject({
      name: 'search',
      description: 'Agent-specific search tool.',
    });
  });
});
