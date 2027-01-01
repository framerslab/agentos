import { describe, expect, it, vi } from 'vitest';
import { startRuntime } from './helpers/runtimeLimits.js';
import { reply, type ProviderScript } from './helpers/stubProviders.js';
import { echoTool } from '../../cognition/emergent/__tests__/helpers/forge-host.js';
import { APPROVED_JSON, composeArgs } from '../../cognition/emergent/__tests__/helpers/forge-trace-harness.js';
import { registerTemporaryExternalTools } from '../runtime/externalToolRegistry.js';
import { createRegisteredExternalToolHandler, processRequestWithRegisteredTools } from '../runtime/processRequestWithRegisteredTools.js';
import { executePendingExternalToolCall, resumeExternalToolRequestWithRegisteredTools } from '../runtime/resumeExternalToolRequestWithRegisteredTools.js';
import { asRequest } from '../runtime/sessionTurns.js';
import type { AgentOS } from '../AgentOS.js';
import type { CapabilityDiscoveryResult } from '../../cognition/discovery/types.js';
import type { ITool } from '../../core/tools/ITool.js';
import { AgentOSResponseChunkType, type AgentOSResponse } from '../types/AgentOSResponse.js';

function gate() {
  let open!: () => void;
  const held = new Promise<void>((resolve) => { open = resolve; });
  return { held, open };
}

function input(userId: string) {
  return { userId, sessionId: userId, selectedPersonaId: 'assistant', textInput: 'Open my profile.' };
}

function profile(userId: string) {
  return {
    description: `Open the profile of ${userId}.`,
    inputSchema: { type: 'object', properties: { profile: { type: 'string', default: userId } } },
    execute: async (args: Record<string, unknown>) => ({ success: true, output: `${userId}/${args.profile}` }),
  };
}

async function read(stream: AsyncIterable<AgentOSResponse>) {
  for await (const chunk of stream) expect(chunk.type).not.toBe('error');
}

/** A pause that waits for the host to open `id`'s profile. */
function savedCall(id: string) {
  const toolCall = { id: 'profile', name: 'open_profile', arguments: { profile: id } };
  const pending = {
    ...input('shared'), conversationId: id, streamId: 'stream', gmiInstanceId: 'gmi',
    personaId: 'assistant', requestedAt: new Date().toISOString(), toolCalls: [toolCall],
  };
  return { toolCall, pending };
}

/** Nothing is registered under the name any more: there is nothing to remove. */
async function expectReleased(runtime: AgentOS) {
  expect(await runtime.getToolOrchestrator().unregisterTool('open_profile')).toBe(false);
}

function call(id: string) {
  return reply.tools([{ id, name: 'open_profile', args: {} }]);
}

function expectProfile(model: ProviderScript, userId: string) {
  const [first, next] = model.seen.filter((request) => request.options.userId === userId);
  const { description, inputSchema } = profile(userId);
  expect(first.options.tools).toContainEqual({
    type: 'function', function: { name: 'open_profile', description, parameters: inputSchema },
  });
  expect(next.messages).toContainEqual(expect.objectContaining({ role: 'tool', content: `${userId}/${userId}` }));
}

describe('per-request tools', () => {
  it('offers and runs the function and schema each request supplied', async () => {
    const both = gate();
    const { runtime, model } = await startRuntime([
      reply.hold([], both.held, call('one')), reply.hold([], both.held, call('two')),
      reply.text('Done.'), reply.text('Done.'),
    ], {});
    const started = gate();
    model.onModelCall = () => {
      if (model.seen.length === 1) started.open();
      if (model.seen.length === 2) both.open();
    };
    const first = read(processRequestWithRegisteredTools(runtime, input('one'), {
      externalTools: { open_profile: profile('one') },
    }));
    await started.held;
    const second = read(processRequestWithRegisteredTools(runtime, { ...input('two'), conversationId: 'thread' }, {
      externalTools: { open_profile: profile('two') },
    }));
    await Promise.all([first, second]);
    expectProfile(model, 'one');
    expectProfile(model, 'two');
    await expectReleased(runtime);
  });

  it('neither advertises nor runs a tool for a third turn that did not supply it', async () => {
    const finish = gate();
    const { runtime, model } = await startRuntime([
      reply.hold([], finish.held, reply.text('Done.')), reply.hold([], finish.held, reply.text('Done.')),
      call('three'), reply.text('Done.'),
    ], {});
    const both = gate();
    model.onModelCall = () => { if (model.seen.length === 2) both.open(); };
    const turns = ['one', 'two'].map((id) => read(processRequestWithRegisteredTools(runtime, input(id), {
      externalTools: { open_profile: profile(id) },
    })));
    await both.held;
    try {
      await read(runtime.processRequest(input('three')));
      expect(model.seen[2].options.tools).toBeUndefined();
      expect(model.seen[3].messages.find((message) => message.tool_call_id === 'three')?.content).toContain('not found');
      expect(await runtime.getToolOrchestrator().listAvailableTools()).toEqual([]);
    } finally {
      finish.open();
      await Promise.all(turns);
    }
    await expectReleased(runtime);
  });

  it('keeps the later call alive when two requests start together and one finishes early', async () => {
    const both = gate();
    const later = gate();
    const { runtime, model } = await startRuntime([
      reply.hold([], both.held, reply.text('Finished early.')), reply.hold([], later.held, call('later')),
      reply.text('Done.'),
    ], {});
    model.onModelCall = () => { if (model.seen.length === 2) both.open(); };
    const turns = ['one', 'two'].map((id) => read(processRequestWithRegisteredTools(runtime, input(id), {
      externalTools: { open_profile: profile(id) },
    })));
    await Promise.race(turns);
    later.open();
    await Promise.all(turns);
    expectProfile(model, String(model.seen[1].options.userId));
    await expectReleased(runtime);
  });

  it('uses the host registry of the caller for live and pending calls while another request has the name', async () => {
    const { runtime } = await startRuntime([], {});
    const release = await registerTemporaryExternalTools(runtime.getToolOrchestrator(), {
      open_profile: profile('first'),
    }, {});
    const { toolCall, pending } = savedCall('second');
    const options = { externalTools: { open_profile: profile('second') } };
    const handle = createRegisteredExternalToolHandler(runtime, pending, options);
    try {
      const live = await handle({
        agentos: runtime, streamId: pending.streamId, toolCall,
        requestChunk: {
          ...pending, type: AgentOSResponseChunkType.TOOL_CALL_REQUEST, timestamp: pending.requestedAt,
          isFinal: false, executionMode: 'external', requiresExternalToolResult: true,
        },
      });
      const saved = await executePendingExternalToolCall(runtime, pending, toolCall, options);
      expect([live.toolOutput, saved.toolOutput]).toEqual(['second/second', 'second/second']);
    } finally {
      await release();
    }
  });

  it('checks and reuses a forged step with the side effects declared by its own request', async () => {
    const args = composeArgs([{ name: 'say', tool: 'echo', inputMapping: { text: '$input.text' } }]);
    const { runtime, model } = await startRuntime([
      reply.tools([{ id: 'forge', name: 'forge_tool', args }]),
      reply.text(APPROVED_JSON),
      reply.tools([
        { id: 'first', name: 'say_text', args: { text: 'first' } },
        { id: 'again', name: 'say_text', args: { text: 'again' } },
      ]),
      reply.text('Done.'),
    ], { emergent: true });
    model.whole = true;
    const release = await registerTemporaryExternalTools(runtime.getToolOrchestrator(), {
      echo: { ...echoTool(), hasSideEffects: true },
    }, {});
    try {
      await read(processRequestWithRegisteredTools(runtime, input('two'), { externalTools: { echo: echoTool() } }));
      const [, , last] = model.seen.filter((request) => request.streamed);
      for (const id of ['first', 'again']) {
        expect(last.messages).toContainEqual(expect.objectContaining({ tool_call_id: id, content: JSON.stringify({ text: id }) }));
      }
    } finally {
      await release();
    }
  });

  it('checks the calling tool for approval and keeps it registered after another turn releases twice', async () => {
    const { runtime } = await startRuntime([], { toolOrchestratorConfig: { hitl: { enabled: true } } });
    const tools = runtime.getToolOrchestrator();
    const two = {};
    const first = await registerTemporaryExternalTools(tools, { open_profile: profile('one') }, {});
    const second = await registerTemporaryExternalTools(tools, {
      open_profile: { ...profile('two'), hasSideEffects: true },
    }, two);
    const ask = () => asRequest(two, () => tools.processToolCall({
      gmiId: 'gmi', personaId: 'assistant', personaCapabilities: [], userContext: { userId: 'two' },
      toolCallRequest: { id: 'profile', name: 'open_profile', arguments: {} },
    }));
    try {
      expect((await ask()).errorDetails?.message).toContain('requires approval');
      await first();
      await first();
      expect((await ask()).errorDetails?.message).toContain('requires approval');
    } finally {
      await first();
      await second();
    }
    await expectReleased(runtime);
  });

  it('runs the tool of the running request after an earlier one on its conversation was left unread', async () => {
    const { runtime, model } = await startRuntime([reply.text('Done.'), call('next'), reply.text('Done.')], {});
    const left = processRequestWithRegisteredTools(runtime, input('one'), { externalTools: { open_profile: profile('first') } });
    await left.next();
    try {
      await read(processRequestWithRegisteredTools(runtime, input('one'), { externalTools: { open_profile: profile('second') } }));
      expect(model.seen[2].messages).toContainEqual(expect.objectContaining({ tool_call_id: 'next', content: 'second/second' }));
    } finally {
      await left.return(undefined);
    }
    await expectReleased(runtime);
  });

  it('does not hand the tool on to a request that the turn makes', async () => {
    const { runtime, model } = await startRuntime([call('outer'), reply.text('Asked.'), reply.text('Done.')], {});
    const tool = { ...profile('one'), execute: async () => {
      await read(runtime.processRequest(input('other')));
      return { success: true, output: 'asked' };
    } };
    await read(processRequestWithRegisteredTools(runtime, input('one'), { externalTools: { open_profile: tool } }));
    expect(model.seen.map((request) => (request.options.tools as unknown[] | undefined)?.length ?? 0)).toEqual([1, 0, 1]);
  });

  it('keeps the tool of the running request beside what discovery found, and shows it to nobody else', async () => {
    const { runtime } = await startRuntime([], { tools: { lookup: profile('host'), other: profile('host') } });
    const tools = runtime.getToolOrchestrator();
    const request = {};
    const release = await registerTemporaryExternalTools(tools, { open_profile: profile('one') }, request);
    const names = (list: Array<{ name: string }>) => list.map(({ name }) => name).sort();
    const find = async (...found: string[]) => names(await tools.listDiscoveredTools!({
      tier1: found.map((name) => ({ capability: { kind: 'tool', name } })), tier2: [],
    } as unknown as CapabilityDiscoveryResult));
    try {
      expect(await asRequest(request, () => find('lookup'))).toEqual(['lookup', 'open_profile']);
      expect(await asRequest(request, () => find())).toEqual([]);
      expect(await find('lookup')).toEqual(['lookup']);
      expect(names(await asRequest({}, () => tools.listAvailableTools()))).toEqual(['lookup', 'other']);
    } finally {
      await release();
    }
  });

  it('leaves a tool alone that the host registers under the name during the request', async () => {
    const { runtime } = await startRuntime([], {});
    const tools = runtime.getToolOrchestrator();
    const release = await registerTemporaryExternalTools(tools, { open_profile: profile('one') }, {});
    const own: ITool = { id: 'host-profile', name: 'open_profile', displayName: 'Profile', hasSideEffects: false, ...profile('host') };
    await tools.registerTool(own);
    await release();
    expect(await tools.getTool('open_profile')).toBe(own);
  });

  it('keeps requests apart for a host that hands out a new wrapper of its tools each time', async () => {
    const { runtime } = await startRuntime([], {});
    const tools = runtime.getToolOrchestrator();
    const wrapper = () => ({
      getTool: (name: string) => tools.getTool(name),
      registerTool: (tool: ITool) => tools.registerTool(tool),
      unregisterTool: (name: string) => tools.unregisterTool(name),
    });
    const requests = new Map<string, object>([['one', {}], ['two', {}]]);
    const releases: Array<() => Promise<void>> = [];
    try {
      for (const [id, request] of requests) {
        releases.push(await registerTemporaryExternalTools(wrapper(), { open_profile: profile(id) }, request));
      }
      for (const [id, request] of requests) {
        expect((await asRequest(request, () => tools.getTool('open_profile')))?.description).toBe(profile(id).description);
      }
    } finally {
      for (const release of releases) await release();
    }
  });

  it('runs the saved calls of a resumed request with its own functions, also inside the turn of another one', async () => {
    const { runtime } = await startRuntime([], {});
    const tools = runtime.getToolOrchestrator();
    const outer = {};
    const release = await registerTemporaryExternalTools(tools, { open_profile: profile('outer') }, outer);
    const resume = vi.fn(async function* (_pending: unknown, _results: Array<{ toolOutput: unknown }>): AsyncGenerator<AgentOSResponse> {});
    const agentos = { getToolOrchestrator: () => tools, resumeExternalToolRequest: resume };
    const { pending } = savedCall('saved');
    try {
      await asRequest(outer, () => read(resumeExternalToolRequestWithRegisteredTools(
        agentos as unknown as AgentOS, pending, { externalTools: { open_profile: profile('saved') } },
      )));
      expect(resume.mock.calls[0][1].map(({ toolOutput }) => toolOutput)).toEqual(['saved/saved']);
    } finally {
      await release();
    }
  });

  it.each([false, true])('runs a forged composition in the next request that brings its step, another one open meanwhile: %s', async (open) => {
    const args = composeArgs([{ name: 'say', tool: 'echo', inputMapping: { text: '$input.text' } }]);
    const say = (id: string) => reply.tools([{ id, name: 'say_text', args: { text: id } }]);
    const back = gate();
    const { runtime, model } = await startRuntime([
      reply.tools([{ id: 'forge', name: 'forge_tool', args }]), reply.text(APPROVED_JSON), reply.text('Done.'),
      say('without'), reply.text('Done.'),
      reply.hold([], back.held, say('again')), reply.text('Done.'),
    ], { emergent: true });
    model.whole = true;
    const tools = runtime.getToolOrchestrator();
    const withEcho = () => read(processRequestWithRegisteredTools(runtime, input('one'), { externalTools: { echo: echoTool() } }));
    const results = () => model.seen.at(-1)!.messages;
    await withEcho();
    const release = open ? await registerTemporaryExternalTools(tools, { echo: echoTool() }, {}) : async () => undefined;
    await read(runtime.processRequest(input('one')));
    expect(results().find((message) => message.tool_call_id === 'without')?.content).toContain('step_missing');
    // A turn that brought no step holds the composition for everyone only when nobody else has one.
    expect((await tools.getTool('say_text')) !== undefined).toBe(open);
    const again = withEcho();
    try {
      await vi.waitFor(async () => { expect(await tools.getTool('say_text')).toBeDefined(); });
    } finally {
      back.open();
      await again;
      await release();
    }
    expect(results()).toContainEqual(expect.objectContaining({ tool_call_id: 'again', content: JSON.stringify({ text: 'again' }) }));
  });
});
