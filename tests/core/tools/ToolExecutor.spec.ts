import { describe, it, expect, vi } from 'vitest';
import { ToolExecutor } from '../../../src/core/tools/ToolExecutor';
import { ExtensionRegistry } from '../../../src/extensions/ExtensionRegistry';
import { ITool, ToolExecutionContext, ToolExecutionResult } from '../../../src/core/tools/ITool';
import { ToolCallRequest, UserContext } from '../../../src/cognition/substrate/IGMI.js';
import * as publicApi from '../../../src/index';
import * as toolsApi from '../../../src/core/tools/index';

const userContext: UserContext = { userId: 'u-1' };

const makeTool = (overrides?: Partial<ITool>): ITool => ({
  id: 'echo-tool',
  name: 'echo',
  displayName: 'Echo',
  description: 'Echoes text',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  execute: async (args: any): Promise<ToolExecutionResult> => ({
    success: true,
    output: { text: args.text },
  }),
  ...overrides,
});

const makeRequest = (name: string, args: Record<string, any> = { text: 'hi' }): ToolCallRequest => ({
  id: 'call-1',
  name,
  arguments: args,
});

describe('ToolExecutor', () => {
  it('keeps the date tool by default but omits it when builtInTools is false', async () => {
    const normal = new ToolExecutor();
    const explicit = new ToolExecutor(undefined, undefined, undefined, { builtInTools: false } as any);
    try {
      expect(normal.getTool('getCurrentDateTime')).toBeDefined();
      expect(explicit.getTool('getCurrentDateTime')).toBeUndefined();
    } finally { await normal.shutdownAllTools(); await explicit.shutdownAllTools(); }
  });

  it('exports one date factory on both public paths and executes its original schema', async () => {
    const factory = (publicApi as unknown as Record<string, any>).createCurrentDateTimeTool;
    expect(factory, 'createCurrentDateTimeTool root export').toBeTypeOf('function');
    expect((toolsApi as unknown as Record<string, any>).createCurrentDateTimeTool).toBe(factory);
    const tool = factory();
    expect(tool.id).toBe('system-current-time-tool-v1.1');
    expect(tool.name).toBe('getCurrentDateTime');
    const executor = new ToolExecutor(undefined, undefined, undefined, { builtInTools: false } as any);
    try {
      await executor.registerTool(tool);
      const result = await executor.executeTool({
        toolCallRequest: makeRequest('getCurrentDateTime', { timezone: 'UTC' }),
        gmiId: 'gmi-1', personaId: 'persona-1', personaCapabilities: [], userContext,
      });
      expect(result.success).toBe(true);
      expect(result.output).toMatchObject({ timezoneUsed: 'UTC', isoTimestamp: expect.any(String), currentTime: expect.any(String) });
      expect(Number.isFinite(Date.parse((result.output as any).isoTimestamp))).toBe(true);
    } finally { await executor.shutdownAllTools(); }
  });

  it('registers and executes a tool successfully', async () => {
    const executor = new ToolExecutor();
    const tool = makeTool();
    await executor.registerTool(tool);

    const result = await executor.executeTool({
      toolCallRequest: makeRequest('echo', { text: 'hello' }),
      gmiId: 'gmi-1',
      personaId: 'persona-1',
      personaCapabilities: [],
      userContext,
    });

    expect(result.success).toBe(true);
    expect(result.output).toEqual({ text: 'hello' });
  });

  it('forgets a tool it has unregistered, also when the one below it fails to come back', async () => {
    const registry = new ExtensionRegistry<ITool>('tool');
    const onActivate = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('did not come back'));
    await registry.register({ id: 'echo', kind: 'tool', payload: makeTool(), onActivate });
    const executor = new ToolExecutor(undefined, undefined, registry);
    await executor.registerTool(makeTool());

    await expect(executor.unregisterTool('echo')).rejects.toThrow('did not come back');
    // A tool of the same name another pack brings is not the executor's to take away.
    await registry.register({ id: 'echo', kind: 'tool', payload: makeTool({ id: 'from-a-pack' }) });
    expect(await executor.unregisterTool('echo')).toBe(false);
    expect(executor.getTool('echo')?.id).toBe('from-a-pack');
    await executor.shutdownAllTools();
  });

  it('fails when tool not found', async () => {
    const executor = new ToolExecutor();
    const result = await executor.executeTool({
      toolCallRequest: makeRequest('missing'),
      gmiId: 'gmi-1',
      personaId: 'persona-1',
      personaCapabilities: [],
      userContext,
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('not found');
  });

  it('rejects missing required capabilities', async () => {
    const executor = new ToolExecutor();
    const guardedTool = makeTool({ requiredCapabilities: ['can-run'] });
    await executor.registerTool(guardedTool);

    const result = await executor.executeTool({
      toolCallRequest: makeRequest('echo', { text: 'hi' }),
      gmiId: 'gmi-1',
      personaId: 'persona-1',
      personaCapabilities: ['other-cap'],
      userContext,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('lacks capabilities');
  });

  it('returns error when arguments fail JSON parsing', async () => {
    const executor = new ToolExecutor();
    await executor.registerTool(makeTool());

    const result = await executor.executeTool({
      toolCallRequest: { ...makeRequest('echo'), arguments: 'not-json' },
      gmiId: 'gmi-1',
      personaId: 'persona-1',
      personaCapabilities: [],
      userContext,
    });

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('Failed to parse arguments');
  });

  it('returns validation errors when required args missing', async () => {
    const executor = new ToolExecutor();
    await executor.registerTool(makeTool());

    const result = await executor.executeTool({
      toolCallRequest: makeRequest('echo', {}),
      gmiId: 'gmi-1',
      personaId: 'persona-1',
      personaCapabilities: [],
      userContext,
    });

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('Invalid arguments');
  });

  const callOf = (executor: ToolExecutor) => (name: string, args: Record<string, any> = { text: 'hi' }) =>
    executor.executeTool({ toolCallRequest: makeRequest(name, args), gmiId: 'gmi-1', personaId: 'persona-1', personaCapabilities: [], userContext });

  it('checks the arguments of a tool registered again with a new copy of its schema under the same $id', async () => {
    // A tool rebuilt from its schema file brings a new copy of the schema, under the same $id.
    const schemaFor = () => ({ $id: 'urn:example:text-args', type: 'object', properties: { text: { type: 'string' } }, required: ['text'] });
    const executor = new ToolExecutor();
    const call = callOf(executor);
    for (let registration = 1; registration <= 2; registration += 1) {
      await executor.registerTool(makeTool({ inputSchema: schemaFor() }));
      expect((await call('echo', { text: 'hi' })).output).toEqual({ text: 'hi' });
      expect(String((await call('echo', {})).error)).toContain('Invalid arguments');
    }
  });

  it('passes over a keyword Ajv does not know in an input schema, and answers a failed result for one that does not compile', async () => {
    const executor = new ToolExecutor();
    // `example` is no JSON Schema keyword, which JSON Schema says to pass over; 'nonsense' is no JSON Schema type.
    await executor.registerTool(
      makeTool({ id: 'noted-tool', name: 'noted', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], example: { text: 'hi' } } }),
    );
    const execute = vi.fn(async (): Promise<ToolExecutionResult> => ({ success: true, output: {} }));
    await executor.registerTool(makeTool({ id: 'broken-tool', name: 'broken', inputSchema: { type: 'object', properties: { text: { type: 'nonsense' } } }, execute }));
    const call = callOf(executor);
    expect((await call('noted')).output).toEqual({ text: 'hi' });
    expect(String((await call('noted', {})).error)).toContain('Invalid arguments');
    const broken = await call('broken');
    expect(broken.success).toBe(false);
    expect(String(broken.error)).toContain("The input schema of tool 'broken' does not compile");
    expect(execute).not.toHaveBeenCalled();
  });

  it('answers an output its output schema coerced, the output itself as well as a value inside it', async () => {
    const executor = new ToolExecutor();
    await executor.registerTool(makeTool({ id: 'tally-tool', name: 'tally', outputSchema: { type: 'object', properties: { n: { type: 'integer' } } }, execute: async () => ({ success: true, output: { n: '7' } }) }));
    await executor.registerTool(makeTool({ id: 'count-tool', name: 'count', outputSchema: { type: 'integer' }, execute: async () => ({ success: true, output: '7' }) }));
    const call = callOf(executor);
    expect((await call('tally')).output).toEqual({ n: 7 });
    expect((await call('count')).output).toBe(7);
  });

  it('answers a failed result naming the error of an output schema that does not compile, with the output the tool gave', async () => {
    const executor = new ToolExecutor();
    await executor.registerTool(makeTool({ id: 'odd-tool', name: 'odd', outputSchema: { type: 'nonsense' }, execute: async () => ({ success: true, output: { text: 'hi' } }) }));
    const result = await callOf(executor)('odd');
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("The output schema of tool 'odd' does not compile");
    expect(result.output).toEqual({ text: 'hi' });
  });

  it('forwards sessionData into the tool execution context', async () => {
    let observedContext: ToolExecutionContext | undefined;
    const executor = new ToolExecutor();
    await executor.registerTool(
      makeTool({
        execute: async (_args: any, context: ToolExecutionContext): Promise<ToolExecutionResult> => {
          observedContext = context;
          return { success: true, output: { ok: true } };
        },
      }),
    );

    const result = await executor.executeTool({
      toolCallRequest: makeRequest('echo', { text: 'hello' }),
      gmiId: 'gmi-1',
      personaId: 'persona-1',
      personaCapabilities: [],
      userContext,
      sessionData: {
        sessionId: 'session-1',
        conversationId: 'conv-1',
        organizationId: 'org-1',
      },
    });

    expect(result.success).toBe(true);
    expect(observedContext?.sessionData).toEqual({
      sessionId: 'session-1',
      conversationId: 'conv-1',
      organizationId: 'org-1',
    });
  });

  describe('the console lines', () => {
    const words = 'the words of the person';
    const request = (args: unknown = { text: words }) => ({
      toolCallRequest: makeRequest('echo', args as Record<string, any>),
      gmiId: 'gmi-1',
      personaId: 'persona-1',
      personaCapabilities: [] as string[],
      userContext,
    });
    const spies = () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      // an Error is printed as the console prints it, its stack with its message, since JSON writes one as {}
      const printed = () =>
        [...log.mock.calls, ...warn.mock.calls, ...error.mock.calls]
          .map((call) =>
            call
              .map((part) =>
                typeof part === 'string' ? part : part instanceof Error ? String(part.stack ?? `${part.name}: ${part.message}`) : JSON.stringify(part),
              )
              .join(' '),
          )
          .join('\n');
      const clear = () => { log.mockClear(); warn.mockClear(); error.mockClear(); };
      const restore = () => { log.mockRestore(); warn.mockRestore(); error.mockRestore(); };
      return { printed, clear, restore };
    };

    it("keeps a tool's arguments and output out of the console unless tool-call logging is on", async () => {
      const { printed, clear, restore } = spies();
      try {
        const quiet = new ToolExecutor();
        await quiet.registerTool(makeTool());
        expect((await quiet.executeTool(request())).success).toBe(true);
        expect(printed()).toContain('Tool execution successful');
        expect(printed()).not.toContain(words);

        clear();
        const loud = new ToolExecutor(undefined, undefined, undefined, { logToolCalls: true });
        await loud.registerTool(makeTool());
        await loud.executeTool(request());
        expect(printed()).toContain('Output preview');
        expect(printed()).toContain(words);

        clear();
        quiet.setLogToolCalls(true);
        await quiet.executeTool(request());
        expect(printed()).toContain(words);
        quiet.setLogToolCalls(false);
        clear();
        await quiet.executeTool(request());
        expect(printed()).not.toContain(words);

        // a call's own setting wins over the executor's
        clear();
        await quiet.executeTool({ ...request(), logToolCalls: true });
        expect(printed()).toContain(words);
        clear();
        await loud.executeTool({ ...request(), logToolCalls: false });
        expect(printed()).not.toContain(words);
      } finally {
        restore();
      }
    });

    it("keeps a failure's details and unparsable arguments out of the console when logging is off", async () => {
      const { printed, clear, restore } = spies();
      try {
        const quiet = new ToolExecutor();
        await quiet.registerTool(
          makeTool({
            execute: async (): Promise<ToolExecutionResult> => ({ success: false, error: 'refused', details: { text: words } }),
          }),
        );
        // only what the call prints is read
        clear();
        const failed = await quiet.executeTool(request());
        expect(failed.success).toBe(false);
        // the result keeps the tool's error text; the line leaves it out
        expect(failed.error).toBe('refused');
        expect(printed()).toContain('reported failure');
        // the tool's error text stays out too: it can quote what the tool was given
        expect(printed()).not.toContain('refused');
        expect(printed()).not.toContain(words);

        clear();
        const unparsable = await quiet.executeTool(request(`not json: ${words}`));
        expect(unparsable.success).toBe(false);
        expect(printed()).toContain('Argument parsing failed');
        expect(printed()).not.toContain(words);

        // an unexpected property's name comes from the input: it stays out of the validation errors when logging is off
        clear();
        const strict = new ToolExecutor();
        await strict.registerTool(
          makeTool({ name: 'strict', id: 'strict', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false } }),
        );
        const extra = await strict.executeTool({ ...request({ text: 'hi', the_persons_own_key: 1 }), toolCallRequest: makeRequest('strict', { text: 'hi', the_persons_own_key: 1 }) });
        expect(extra.success).toBe(false);
        expect(printed()).toContain('Argument schema validation failed');
        expect(printed()).not.toContain('the_persons_own_key');
      } finally {
        restore();
      }
    });

    const thrower = () =>
      makeTool({
        id: 'thrower-tool',
        name: 'thrower',
        execute: async (): Promise<ToolExecutionResult> => {
          throw new TypeError('MARKER-thrown');
        },
      });

    it("a thrown tool's quiet line names its listed error type, never its message", async () => {
      const { printed, clear, restore } = spies();
      try {
        const quiet = new ToolExecutor(undefined, undefined, undefined, { builtInTools: false });
        await quiet.registerTool(thrower());
        // only what the call prints is read: the registration's own line names the tool too
        clear();
        const thrown = await quiet.executeTool({ ...request(), toolCallRequest: makeRequest('thrower', { text: 'hi' }) });
        expect(thrown.success).toBe(false);
        // the tool's result keeps the message, as before
        expect(thrown.error).toContain('MARKER-thrown');
        // one line names the tool, its id and the error's type
        const line = printed()
          .split('\n')
          .find((printedLine) => printedLine.includes('thrower-tool') && printedLine.includes('TypeError'));
        expect(line).toBeDefined();
        expect(line).toContain('thrower');
        expect(printed()).not.toContain('MARKER-thrown');
      } finally {
        restore();
      }
    });

    it("a thrown tool's line keeps its message when logToolCalls is on", async () => {
      const { printed, clear, restore } = spies();
      try {
        const loud = new ToolExecutor(undefined, undefined, undefined, { logToolCalls: true, builtInTools: false });
        await loud.registerTool(thrower());
        clear();
        const thrown = await loud.executeTool({ ...request(), toolCallRequest: makeRequest('thrower', { text: 'hi' }) });
        expect(thrown.success).toBe(false);
        expect(printed()).toContain('MARKER-thrown');
      } finally {
        restore();
      }
    });
  });
});
