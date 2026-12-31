import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentOS, type AgentOSConfig } from '../AgentOS';
import { AgentOSResponseChunkType, type AgentOSResponse } from '../types/AgentOSResponse';
import { GMIErrorCode } from '../../core/utils/errors';
import { WorkflowStatus, WorkflowTaskStatus, type WorkflowTaskDefinition } from '../../orchestration/workflows/WorkflowTypes';
import { GuardrailAction } from '../../safety/guardrails/IGuardrailService';
import { reply, script, scripts, type ProviderScript } from './helpers/stubProviders';

vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({
  OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai'),
}));

const input = { userId: 'ana', sessionId: 'chat', selectedPersonaId: 'editor', textInput: 'Hello.' };
const draft: WorkflowTaskDefinition = {
  id: 'draft', name: 'Draft',
  executor: { type: 'gmi', roleId: 'author', personaId: 'writer', instructions: 'Write a draft.' },
};
const revise: WorkflowTaskDefinition = {
  id: 'revise', name: 'Revision', dependsOn: ['draft'],
  executor: { ...draft.executor, instructions: 'Revise the draft.' },
};
const review: WorkflowTaskDefinition = { id: 'review', name: 'Review', executor: { type: 'human' } };
const unavailable = [{ isFinal: true, choices: [], error: { message: 'Draft service unavailable.' } }];

let runtime: AgentOS | undefined;

async function boot(tasks: WorkflowTaskDefinition[], replies: ProviderScript['replies'], config: Partial<AgentOSConfig> = {}) {
  const provider = script('openai', 'workflow-test', { replies });
  const os = await AgentOS.create({
    modelProviderManagerConfig: {
      providers: [{ providerId: 'openai', enabled: true, isDefault: true, config: { apiKey: 'workflow-test' } }],
    },
    turnPlanning: { enabled: false },
    personas: ['editor', 'writer'].map((id) => ({
      id, name: id, description: id, version: '1.0.0', baseSystemPrompt: 'You are the ' + id + '.',
      defaultProviderId: 'openai', defaultModelId: 'stub-model',
    })),
    ...config,
  });
  runtime = os;
  const definition = { id: 'report', displayName: 'Report', tasks };
  await os.getExtensionManager().loadPackFromFactory({
    name: 'reports',
    descriptors: [{ kind: 'workflow', id: definition.id, payload: { definition } }],
  });
  return { os, provider };
}

afterEach(async () => {
  await runtime?.shutdown();
  runtime = undefined;
  scripts.clear();
});

async function waitForWorkflow(os: AgentOS, id: string, status: WorkflowStatus) {
  return vi.waitFor(async () => {
    const workflow = await os.getWorkflow(id);
    expect(workflow?.status).toBe(status);
    return workflow!;
  }, { timeout: 5000 });
}

async function chat(os: AgentOS, workflowRequest?: { definitionId: string; workflowId: string }) {
  const chunks: AgentOSResponse[] = [];
  for await (const chunk of os.processRequest({ ...input, workflowRequest })) chunks.push(chunk);
  return chunks;
}

describe('Workflow steps on the full runtime', () => {
  it('runs the next step with the workflow context and the first answer without the end marker', async () => {
    const { os, provider } = await boot([draft, revise], [reply.text('Draft.'), reply.text('Revised.')]);
    const started = await os.startWorkflow('report', input, { context: { topic: 'Weather' } });
    expect(started).toMatchObject({ status: 'running', tasks: { draft: { status: 'ready' }, revise: { status: 'pending' } } });
    const workflow = await waitForWorkflow(os, started.workflowId, WorkflowStatus.COMPLETED);
    expect(workflow.tasks.draft.output).toEqual({ text: 'Draft.' });
    expect(workflow.tasks.draft.metadata?.usage).toMatchObject({ totalTokens: 15 });
    expect(workflow.tasks.revise.output).toEqual({ text: 'Revised.' });
    expect(provider.seen).toHaveLength(2);
    const prompt = provider.seen[1].messages.filter((message) => message.role === 'user').flatMap(({ content }) =>
      Array.isArray(content) ? content.map((part) => 'text' in part ? part.text : '') : [content]
    ).join('\n');
    expect(prompt).toContain('Workflow context:');
    expect(prompt).toContain('{"topic":"Weather"}');
    expect(prompt).toContain('Result of "Draft":');
    expect(prompt).toContain('Draft.');
    await vi.waitFor(() => expect(os.listAgencies()).toEqual([]));
  });

  it('records the failed turn, skips its dependent and frees the place for another workflow', async () => {
    const { os, provider } = await boot([draft, revise], [unavailable, reply.text('Draft.'), reply.text('Revised.')], {
      workflowEngineConfig: { maxConcurrentWorkflows: 1 },
    });
    const { workflowId } = await os.startWorkflow('report', input);
    const workflow = await waitForWorkflow(os, workflowId, WorkflowStatus.ERRORED);
    expect(workflow.tasks.draft).toMatchObject({
      status: 'failed',
      error: { code: GMIErrorCode.LLM_PROVIDER_ERROR, message: expect.stringContaining('Draft service unavailable.') },
    });
    expect(workflow.agencyState?.seats.author.metadata?.status).toBe('failed');
    expect(workflow.tasks.draft.output).toBeUndefined();
    expect(workflow.tasks.revise).toMatchObject({ status: 'skipped', metadata: { skippedBecause: 'draft' } });
    expect(provider.seen).toHaveLength(1);
    const next = await os.startWorkflow('report', input);
    await waitForWorkflow(os, next.workflowId, WorkflowStatus.COMPLETED);
  });

  it('waits for the host to complete the human step before sending its answer to the next step', async () => {
    const { os, provider } = await boot([
      draft, { ...review, dependsOn: ['draft'] }, { ...revise, dependsOn: ['review'] },
    ], [reply.text('Draft.'), reply.text('Revised.')]);
    const { workflowId } = await os.startWorkflow('report', input);
    const waiting = await waitForWorkflow(os, workflowId, WorkflowStatus.AWAITING_INPUT);
    expect(waiting.tasks.review).toMatchObject({ status: 'blocked', startedAt: expect.any(String) });
    expect(provider.seen).toHaveLength(1);
    const output = { comment: 'Shorten the title.' };
    const answered = await os.applyWorkflowTaskUpdates(workflowId, [
      { taskId: 'review', status: WorkflowTaskStatus.COMPLETED, output },
    ]);
    expect(answered?.tasks.review).toMatchObject({ status: 'completed', output });
    await waitForWorkflow(os, workflowId, WorkflowStatus.COMPLETED);
    expect(JSON.stringify(provider.seen[1].messages)).toContain(output.comment);
  });

  it('aborts the first step on cancellation and leaves the next one unstarted', async () => {
    const { os, provider } = await boot([draft, revise], [reply.hold([], new Promise<void>(() => {}))]);
    const { workflowId } = await os.startWorkflow('report', input);
    await vi.waitFor(() => expect(provider.seen).toHaveLength(1), { timeout: 5000 });
    await os.updateWorkflowStatus(workflowId, WorkflowStatus.CANCELLED);
    await vi.waitFor(async () => {
      expect(provider.aborts).toBe(1);
      expect(await os.getWorkflow(workflowId)).toMatchObject({
        status: 'cancelled', tasks: { draft: { status: 'failed' }, revise: { status: 'pending' } },
      });
      expect(os.listAgencies()).toEqual([]);
    });
    expect(provider.seen).toHaveLength(1);
  });

  it('shuts down while a workflow waits for a model reply', async () => {
    const { os, provider } = await boot([draft], [reply.hold([], new Promise<void>(() => {}))]);
    await os.startWorkflow('report', input);
    await vi.waitFor(() => expect(provider.seen).toHaveLength(1), { timeout: 5000 });
    await os.shutdown();
    runtime = undefined;
    expect(provider.aborts).toBe(1);
  });

  it('finishes both the chat reply and the workflow requested with it', async () => {
    const { os, provider } = await boot([draft], [reply.text('All done.'), reply.text('All done.')]);
    const chunks = await chat(os, { definitionId: 'report', workflowId: 'requested' });
    expect(chunks.at(-1)).toMatchObject({ type: AgentOSResponseChunkType.FINAL_RESPONSE, finalResponseText: 'All done.' });
    const workflow = await waitForWorkflow(os, 'requested', WorkflowStatus.COMPLETED);
    expect(workflow.tasks.draft.output).toEqual({ text: 'All done.' });
    expect(provider.seen).toHaveLength(2);
  });

  it.each([
    { name: 'sends agency progress while another persona answers the chat in full', block: false },
    { name: 'keeps a blocked draft out of the workflow and every chat chunk', block: true },
  ])('$name', async ({ block }) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { os, provider } = await boot([draft], [
      reply.hold([], held, reply.text('The whole reply.')), reply.text('Draft.'),
    ], {
      guardrailService: {
        id: 'draft-policy',
        async evaluateOutput({ chunk }) {
          if (block && chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE && chunk.finalResponseText === 'Draft.') {
            return { action: GuardrailAction.BLOCK, reason: 'Draft withheld.' };
          }
          return null;
        },
      },
    });
    const pending = chat(os);
    try {
      await vi.waitFor(() => expect(provider.seen).toHaveLength(1), { timeout: 5000 });
      const { workflowId } = await os.startWorkflow('report', input);
      const workflow = await waitForWorkflow(os, workflowId, block ? WorkflowStatus.ERRORED : WorkflowStatus.COMPLETED);
      if (block) {
        expect(workflow.tasks.draft.error?.message).toBe('Draft withheld.');
        expect(JSON.stringify(workflow)).not.toContain('Draft.');
      }
    } finally {
      release();
    }
    const chunks = await pending;
    expect(chunks).toContainEqual(expect.objectContaining({ type: AgentOSResponseChunkType.WORKFLOW_UPDATE, isFinal: false }));
    const updates = chunks.filter((chunk) => chunk.type === AgentOSResponseChunkType.AGENCY_UPDATE);
    expect(updates).toContainEqual(expect.objectContaining({ agency: expect.objectContaining({ conversationId: input.sessionId }) }));
    expect(updates.every((chunk) => !chunk.isFinal)).toBe(true);
    expect(chunks.at(-1)).toMatchObject({ type: AgentOSResponseChunkType.FINAL_RESPONSE, finalResponseText: 'The whole reply.' });
    if (block) expect(JSON.stringify(chunks)).not.toContain('Draft.');
  });
});
