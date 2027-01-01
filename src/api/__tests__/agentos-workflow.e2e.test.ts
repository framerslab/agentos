import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStorageAdapter } from '@framers/sql-storage-adapter';
import { AgentOS, type AgentOSConfig } from '../AgentOS';
import type { AgentOSInput } from '../types/AgentOSInput';
import { AgentOSResponseChunkType, type AgentOSResponse } from '../types/AgentOSResponse';
import type { ILogger } from '../../core/logging/ILogger';
import type { ITool } from '../../core/tools/ITool';
import type { IRetrievalAugmentor } from '../../cognition/rag/IRetrievalAugmentor';
import { GMIErrorCode } from '../../core/utils/errors';
import type { WorkflowExtensionExecutor } from '../../extensions/types';
import { InMemoryWorkflowStore } from '../../orchestration/workflows/storage/InMemoryWorkflowStore';
import { SqlSpendMeter } from '../../safety/runtime/SqlSpendMeter';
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
const send: WorkflowTaskDefinition = { id: 'send', name: 'Send', executor: { type: 'tool', extensionId: 'send_report' } };
const unavailable = [{ isFinal: true, choices: [], error: { message: 'Draft service unavailable.' } }];
const failure = 'Workflow step failed.';
const canary = 'sk-CANARY-7272';
const requested = { definitionId: 'report', workflowId: 'requested' };

let runtime: AgentOS | undefined;

/** Holds a provider or extension until the test has made the competing change. */
function gate() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  return { held, release };
}

/** Starts the full runtime with the workflow supplied by a pack. */
async function boot(tasks: WorkflowTaskDefinition[], replies: ProviderScript['replies'], config: Partial<AgentOSConfig> = {}, logger?: ILogger) {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network request')));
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
  }, logger);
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
  vi.unstubAllGlobals();
});

async function waitForWorkflow(os: AgentOS, id: string, status: WorkflowStatus) {
  return vi.waitFor(async () => {
    const workflow = await os.getWorkflow(id);
    expect(workflow?.status).toBe(status);
    return workflow!;
  }, { timeout: 5000, interval: 5 });
}

async function chat(os: AgentOS, options: Partial<AgentOSInput> = {}) {
  const chunks: AgentOSResponse[] = [];
  for await (const chunk of os.processRequest({ ...input, ...options })) chunks.push(chunk);
  return chunks;
}

/** Progress that arrived on a chat stream, including seat previews. */
function progress(chunks: AgentOSResponse[]) {
  return chunks.filter(({ type }) => type === AgentOSResponseChunkType.WORKFLOW_UPDATE || type === AgentOSResponseChunkType.AGENCY_UPDATE);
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
    await vi.waitFor(() => expect(os.listAgencies()).toEqual([]), { timeout: 5000 });
  });

  it('records the failed turn, skips its dependent and frees the place for another workflow', async () => {
    const { os, provider } = await boot([draft, revise], [unavailable, reply.text('Draft.'), reply.text('Revised.')], {
      workflowEngineConfig: { maxConcurrentWorkflows: 1 },
    });
    const { workflowId } = await os.startWorkflow('report', input);
    const workflow = await waitForWorkflow(os, workflowId, WorkflowStatus.ERRORED);
    expect(workflow.tasks.draft).toMatchObject({
      status: 'failed',
      error: { code: GMIErrorCode.LLM_PROVIDER_ERROR, message: failure },
    });
    expect(workflow.agencyState?.seats.draft.metadata?.status).toBe('failed');
    expect(workflow.tasks.draft.output).toBeUndefined();
    expect(workflow.tasks.revise).toMatchObject({ status: 'skipped', metadata: { skippedBecause: 'draft' } });
    expect(provider.seen).toHaveLength(1);
    const next = await os.startWorkflow('report', input);
    await waitForWorkflow(os, next.workflowId, WorkflowStatus.COMPLETED);
  });

  it('holds a model step to the number of model calls the host set', async () => {
    const call = reply.tools([{ id: 'look-1', name: 'look', args: {} }]);
    const { os, provider } = await boot([draft], [call, call, reply.text('Draft.')], {
      orchestratorConfig: { maxToolCallIterations: 2 },
      tools: { look: { description: 'Look.', execute: async () => 'Seen.' } },
    });
    const { workflowId } = await os.startWorkflow('report', input);
    await vi.waitFor(async () => {
      expect(['completed', 'errored']).toContain((await os.getWorkflow(workflowId))?.status);
    }, { timeout: 5000, interval: 5 });
    expect(provider.seen).toHaveLength(2);
  });

  it('names the time limit that cut a tool step', async () => {
    const wait = { ...send, executor: { type: 'tool' as const, extensionId: 'wait' } };
    const { os } = await boot([wait], [], {
      toolOrchestratorConfig: { defaultToolCallTimeoutMs: 50 },
      tools: { wait: { description: 'Wait.', execute: () => new Promise<string>(() => {}) } },
    });
    const { workflowId } = await os.startWorkflow('report', input);
    const workflow = await waitForWorkflow(os, workflowId, WorkflowStatus.ERRORED);
    expect(workflow.tasks.send).toMatchObject({ status: 'failed', error: { code: GMIErrorCode.TIMEOUT, message: failure } });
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
        status: 'cancelled', tasks: { draft: { status: 'in_progress' }, revise: { status: 'pending' } },
      });
      expect(os.listAgencies()).toEqual([]);
    }, { timeout: 5000 });
    expect(provider.seen).toHaveLength(1);
  });

  it('runs an interrupted step once when the host sends ready after a restart', async () => {
    const workflowStore = new InMemoryWorkflowStore();
    const { os, provider } = await boot([draft], [reply.hold([], new Promise<void>(() => {}))], { workflowStore });
    const { workflowId } = await os.startWorkflow('report', input);
    await vi.waitFor(() => expect(provider.seen).toHaveLength(1), { timeout: 5000 });
    await os.shutdown();
    runtime = undefined;
    expect(provider.aborts).toBe(1);
    const restarted = await boot([draft], [reply.text('Resumed.')], { workflowStore });
    expect((await restarted.os.getWorkflow(workflowId))?.tasks.draft.status).toBe('ready');
    const ready = { taskId: 'draft', status: WorkflowTaskStatus.READY };
    await restarted.os.applyWorkflowTaskUpdates(workflowId, [ready, ready]);
    const workflow = await waitForWorkflow(restarted.os, workflowId, WorkflowStatus.COMPLETED);
    expect(workflow.tasks.draft.output).toEqual({ text: 'Resumed.' });
    expect(restarted.provider.seen).toHaveLength(1);
    expect(await restarted.os.applyWorkflowTaskUpdates(workflowId, [ready])).toEqual(workflow);
  });

  it('finishes both the chat reply and the workflow requested with it', async () => {
    const { os, provider } = await boot([draft], [reply.text('All done.'), reply.text('All done.')]);
    const chunks = await chat(os, { workflowRequest: requested });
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
            return { action: GuardrailAction.BLOCK, reason: 'Draft withheld.', reasonCode: 'DRAFT_POLICY' };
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
        expect(workflow.tasks.draft.error).toEqual({ message: failure, code: 'GUARDRAIL_BLOCKED' });
        expect(JSON.stringify(workflow)).not.toContain('Draft.');
      }
    } finally {
      release();
    }
    const chunks = await pending;
    expect(chunks).toContainEqual(expect.objectContaining({ type: AgentOSResponseChunkType.WORKFLOW_UPDATE, isFinal: false }));
    const updates = chunks.filter((chunk) => chunk.type === AgentOSResponseChunkType.AGENCY_UPDATE);
    expect(updates).toContainEqual(expect.objectContaining({ agency: expect.objectContaining({ conversationId: input.sessionId }) }));
    expect(updates[0]).toMatchObject({ agency: { seats: [
      { taskId: 'draft', roleId: 'author', metadata: { lastTaskId: 'draft' } },
    ] } });
    expect(updates.every((chunk) => !chunk.isFinal)).toBe(true);
    expect(chunks.at(-1)).toMatchObject({ type: AgentOSResponseChunkType.FINAL_RESPONSE, finalResponseText: 'The whole reply.' });
    if (block) expect(JSON.stringify(chunks)).not.toContain('Draft.');
  });
});

describe('Workflow delivery and storage', () => {
  it('runs the first and dependent steps even when their ready events cannot be saved', async () => {
    const workflowStore = new InMemoryWorkflowStore();
    const append = workflowStore.appendEvents.bind(workflowStore);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    vi.spyOn(workflowStore, 'appendEvents').mockImplementation(async (events) => {
      if (events.some((event) => event.payload?.status === 'ready')) throw new Error('Event store unavailable.');
      await append(events);
    });
    const { os, provider } = await boot([draft, revise], [reply.text('Draft.'), reply.text('Revised.')], { workflowStore }, logger);
    const workflowId = 'weekly';
    const started = await os.startWorkflow('report', input, { workflowId });
    expect(started.status).toBe(WorkflowStatus.RUNNING);
    await expect(os.startWorkflow('report', input, { workflowId })).rejects.toMatchObject({ code: GMIErrorCode.ALREADY_EXISTS });
    const workflow = await waitForWorkflow(os, workflowId, WorkflowStatus.COMPLETED);
    expect(workflow.tasks.revise.output).toEqual({ text: 'Revised.' });
    expect(provider.seen).toHaveLength(2);
    expect(logger.error.mock.calls.filter(([message]) => message === 'Could not append workflow events')).toHaveLength(2);
  });

  it("keeps a step off another user's stream in the target conversation", async () => {
    const step = gate();
    const turn = gate();
    const { os, provider } = await boot([draft], [
      reply.hold([], step.held, reply.text('Private draft.')),
      reply.hold([], turn.held, reply.text('Hello.')),
    ]);
    const { workflowId } = await os.startWorkflow('report', input, { conversationId: 'target' });
    await vi.waitFor(() => expect(provider.seen).toHaveLength(1), { timeout: 5000 });
    const other = chat(os, { userId: 'bob', sessionId: 'other', conversationId: 'target' });
    try {
      await vi.waitFor(() => expect(provider.seen).toHaveLength(2), { timeout: 5000 });
      step.release();
      await waitForWorkflow(os, workflowId, WorkflowStatus.COMPLETED);
    } finally {
      turn.release();
    }
    const chunks = await other;
    expect(chunks.at(-1)).toMatchObject({ finalResponseText: 'Hello.' });
    expect(progress(chunks)).toEqual([]);
  });

  it('sends a single snapshot per batch to the matching conversation alone', async () => {
    const turn = gate();
    const { os, provider } = await boot([review, { ...review, id: 'approve' }], [
      reply.hold([], turn.held, reply.text('Hello.')), reply.hold([], turn.held, reply.text('Hi.')),
    ]);
    const first = chat(os);
    const other = chat(os, { sessionId: 'another' });
    try {
      await vi.waitFor(() => expect(provider.seen).toHaveLength(2), { timeout: 5000 });
      const { workflowId } = await os.startWorkflow('report', input);
      await waitForWorkflow(os, workflowId, WorkflowStatus.AWAITING_INPUT);
      await os.applyWorkflowTaskUpdates(workflowId, ['review', 'approve'].map((taskId) => ({
        taskId, status: WorkflowTaskStatus.COMPLETED, output: 'Yes.',
      })));
      const detached = await os.startWorkflow('report', { ...input, sessionId: '' });
      await waitForWorkflow(os, detached.workflowId, WorkflowStatus.AWAITING_INPUT);
    } finally {
      turn.release();
    }
    const snapshots = (await first).flatMap((chunk) =>
      chunk.type === AgentOSResponseChunkType.WORKFLOW_UPDATE ? [chunk.workflow] : []
    );
    expect(snapshots.every(({ workflow }) => workflow.conversationId === input.sessionId)).toBe(true);
    expect(snapshots.filter(({ workflow }) => Object.values(workflow.tasks).every((task) => task.status === 'ready'))).toHaveLength(1);
    const finished = snapshots.filter(({ workflow }) => Object.values(workflow.tasks).every((task) => task.status === 'completed'));
    expect(finished).toHaveLength(1);
    expect(finished[0].recentEvents?.filter((event) => event.payload?.status === 'completed' && event.taskId)).toHaveLength(2);
    expect(progress(await other)).toEqual([]);
  });

  it('keeps a blocked reply out of history and turn ingestion and judges it with the retrieved source', async () => {
    const source = { id: 'guide', originalDocumentId: 'book', content: 'Source material.', metadata: {} };
    const ingestDocuments = vi.fn(async () => ({ ingestedIds: [], failedCount: 0, errors: [] }));
    const retrieveContext = vi.fn<IRetrievalAugmentor['retrieveContext']>(async (queryText) => ({
      queryText, augmentedContext: source.content, retrievedChunks: [source],
    }));
    const memory = vi.fn(() => undefined);
    const judged: unknown[] = [];
    const { os, provider } = await boot([{ ...draft, id: 'draft:copy' }], [reply.text('Withheld draft.')], {
      personas: [{
        id: 'writer', name: 'Writer', description: 'Writer', version: '1.0.0', baseSystemPrompt: 'Write.',
        defaultProviderId: 'openai', defaultModelId: 'stub-model',
        memoryConfig: { enabled: true, ragConfig: {
          enabled: true, retrievalTriggers: { onUserQuery: true }, ingestionTriggers: { onTurnSummary: true },
          ingestionProcessing: { summarization: { enabled: false } },
        } },
      }],
      gmiManagerConfig: { personaLoaderConfig: { personaSource: './personas' }, cognitiveMemoryFactory: memory },
      retrievalAugmentor: { retrieveContext, ingestDocuments, checkHealth: async () => ({ isHealthy: true }), shutdown: async () => undefined } as unknown as IRetrievalAugmentor,
      guardrailService: {
        id: 'sources',
        async evaluateOutput({ chunk, ragSources, context }) {
          if (chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE) return null;
          judged.push({ chunk: chunk.ragSources, ragSources, sessionId: context.sessionId });
          return { action: GuardrailAction.BLOCK, reason: 'Withheld.' };
        },
      },
    });
    const { workflowId } = await os.startWorkflow('report', input, { workflowId: 'weekly:edition' });
    const workflow = await waitForWorkflow(os, workflowId, WorkflowStatus.ERRORED);
    expect(provider.seen).toHaveLength(1);
    const sessionId = 'workflow:weekly%3Aedition:draft%3Acopy';
    expect(judged).toEqual([{ chunk: [source], ragSources: [source], sessionId }]);
    expect(workflow.tasks['draft:copy'].error).toEqual({ message: failure, code: 'GUARDRAIL_BLOCKED' });
    expect(retrieveContext).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ forUserId: '', userId: undefined }));
    expect(ingestDocuments).not.toHaveBeenCalled();
    expect(memory).not.toHaveBeenCalled();
    expect(await os.getConversationHistory(sessionId, input.userId)).toBeNull();
    expect(await os.getConversationHistory(input.sessionId, input.userId)).toBeNull();
    expect(JSON.stringify(workflow)).not.toContain('Withheld draft.');
  });

  it('keeps the chat in a one-conversation cache and reserves workflow sessions for steps', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const { os, provider } = await boot([draft], [reply.text('Keep this.'), reply.text('Draft.')], {
      conversationManagerConfig: { persistenceEnabled: false, maxActiveConversationsInMemory: 1 },
      orchestratorConfig: { enableConversationalPersistence: true },
    }, logger);
    const refused = await chat(os, { sessionId: 'workflow:weekly:draft' });
    expect(refused.at(-1)).toMatchObject({ type: AgentOSResponseChunkType.ERROR, code: GMIErrorCode.PERMISSION_DENIED });
    expect(logger.warn).toHaveBeenCalledWith('A request on a session reserved for workflow steps was refused');
    await chat(os);
    const history = (await os.getConversationHistory('chat', input.userId))?.getHistory();
    expect(JSON.stringify(history)).toContain('Keep this.');
    const { workflowId } = await os.startWorkflow('report', input, { workflowId: 'weekly' });
    await waitForWorkflow(os, workflowId, WorkflowStatus.COMPLETED);
    expect((await os.getConversationHistory('chat', input.userId))?.getHistory()).toEqual(history);
    expect(provider.seen).toHaveLength(2);
    expect(JSON.stringify(provider.seen[1].messages)).not.toContain('Keep this.');
    await vi.waitFor(() => expect(os.getGMIManager().activeGMIs.size).toBe(1), { timeout: 5000 });
  });

  it('persists neither a step conversation nor a session or conversation owner', async () => {
    const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3', 'sqljs'], quiet: true });
    try {
      const { os } = await boot([draft], [reply.text('Draft.')], {
        storageAdapter: db, conversationManagerConfig: { persistenceEnabled: true, tablePrefix: 'wf_' },
      });
      const { workflowId } = await os.startWorkflow('report', input);
      await waitForWorkflow(os, workflowId, WorkflowStatus.COMPLETED);
      await os.shutdown();
      runtime = undefined;
      expect(await db.all("SELECT id FROM wf_conversation_owners WHERE id LIKE 'workflow:%'")).toEqual([]);
      expect(await db.all("SELECT id FROM wf_conversations WHERE id LIKE 'workflow:%'")).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it('saves the seat again after a failed write and then calls the model', async () => {
    const workflowStore = new InMemoryWorkflowStore();
    const save = workflowStore.updateInstance.bind(workflowStore);
    let refused = false;
    vi.spyOn(workflowStore, 'updateInstance').mockImplementation(async (id, patch) => {
      if (patch.agencyState && !refused) {
        refused = true;
        throw new Error('Could not record the seat.');
      }
      return save(id, patch);
    });
    const { os, provider } = await boot([draft], [reply.text('Draft.')], { workflowStore });
    const { workflowId } = await os.startWorkflow('report', input);
    const workflow = await waitForWorkflow(os, workflowId, WorkflowStatus.COMPLETED);
    expect(refused).toBe(true);
    expect(workflow.tasks.draft.output).toEqual({ text: 'Draft.' });
    expect(provider.seen).toHaveLength(1);
  });

  it('releases the new GMI when the workflow is cancelled before its seat is saved', async () => {
    const workflowStore = new InMemoryWorkflowStore();
    const save = workflowStore.updateInstance.bind(workflowStore);
    let refused = 0;
    vi.spyOn(workflowStore, 'updateInstance').mockImplementation(async (id, patch) => {
      if (!patch.agencyState) return save(id, patch);
      refused++;
      throw new Error('Could not record the seat.');
    });
    const { os, provider } = await boot([draft], [], { workflowStore });
    const { workflowId } = await os.startWorkflow('report', input);
    await vi.waitFor(() => expect(refused).toBe(1), { timeout: 5000 });
    expect(os.getGMIManager().activeGMIs.size).toBe(1);
    await os.updateWorkflowStatus(workflowId, WorkflowStatus.CANCELLED);
    await vi.waitFor(() => expect(os.getGMIManager().activeGMIs.size).toBe(0), { timeout: 5000 });
    expect(provider.seen).toHaveLength(0);
  });

  it('records the completed step and runs its dependent when saving the finished seat fails', async () => {
    const workflowStore = new InMemoryWorkflowStore();
    const save = workflowStore.updateInstance.bind(workflowStore);
    let attempts = 0;
    vi.spyOn(workflowStore, 'updateInstance').mockImplementation(async (id, patch) => {
      if (patch.agencyState?.seats.draft?.metadata?.status === 'completed' && !patch.agencyState.seats.revise) {
        attempts++;
        if (attempts === 1) throw new Error('Could not save the finished seat.');
      }
      return save(id, patch);
    });
    const { os, provider } = await boot([draft, revise], [reply.text('Draft.'), reply.text('Revised.')], { workflowStore });
    const { workflowId } = await os.startWorkflow('report', input);
    const workflow = await waitForWorkflow(os, workflowId, WorkflowStatus.COMPLETED);
    expect(attempts).toBe(2);
    expect(workflow.agencyState?.seats.draft.metadata?.status).toBe('completed');
    expect(workflow.tasks.revise.output).toEqual({ text: 'Revised.' });
    expect(provider.seen).toHaveLength(2);
    const events = (await os.getWorkflowProgress(workflowId, new Date(0).toISOString()))?.recentEvents ?? [];
    expect(events.filter((event) => event.taskId === 'draft' && event.payload?.status === 'completed')).toHaveLength(1);
    expect(events.filter((event) => event.taskId === 'draft' && event.type === 'task_output_emitted')).toHaveLength(1);
    expect(events.filter((event) => event.taskId === 'revise' && event.payload?.status === 'ready')).toHaveLength(1);
  });

  it('logs only the workflow and task IDs after both seat writes fail and still advances', async () => {
    const workflowStore = new InMemoryWorkflowStore();
    const save = workflowStore.updateInstance.bind(workflowStore);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    let attempts = 0;
    vi.spyOn(workflowStore, 'updateInstance').mockImplementation(async (id, patch) => {
      if (patch.agencyState?.seats.draft?.metadata?.status === 'completed') {
        attempts++;
        throw new Error('Seat unavailable.');
      }
      return save(id, patch);
    });
    const { os } = await boot([draft, { ...review, dependsOn: ['draft'] }], [reply.text('Draft.')], { workflowStore }, logger);
    const { workflowId } = await os.startWorkflow('report', input);
    const waiting = await waitForWorkflow(os, workflowId, WorkflowStatus.AWAITING_INPUT);
    expect(attempts).toBe(2);
    expect(logger.error).toHaveBeenCalledWith('Could not save workflow seat', { workflowId, taskId: 'draft' });
    expect(waiting.tasks.draft.status).toBe(WorkflowTaskStatus.COMPLETED);
    expect(waiting.tasks.review.status).toBe(WorkflowTaskStatus.BLOCKED);
  });

  it('publishes a fixed failure and code for a provider error and logs only the listed fields', async () => {
    const turn = gate();
    const logger = {
      info: vi.fn(), warn: vi.fn(), debug: vi.fn(),
      error: vi.fn<ILogger['error']>((message) => {
        if (message === 'WorkflowRuntime: task execution error') throw new Error('Log unavailable.');
      }),
    };
    const { os, provider } = await boot([draft], [
      reply.hold([], turn.held, reply.text('Hello.')),
      Object.assign(new Error(`upstream refused key ${canary}`), { name: 'ProviderError', code: 'E_UPSTREAM' }),
    ], {}, logger);
    const pending = chat(os);
    try {
      await vi.waitFor(() => expect(provider.seen).toHaveLength(1), { timeout: 5000 });
      const { workflowId } = await os.startWorkflow('report', input);
      const workflow = await waitForWorkflow(os, workflowId, WorkflowStatus.ERRORED);
      expect(workflow.tasks.draft.error).toEqual({ message: failure, code: GMIErrorCode.GMI_PROCESSING_ERROR });
      expect(Object.values(workflow.agencyState!.seats)[0].metadata).toMatchObject({
        status: 'failed', lastOutputPreview: failure, errorCode: GMIErrorCode.GMI_PROCESSING_ERROR,
      });
      expect(JSON.stringify(await os.getWorkflowProgress(workflowId))).not.toContain(canary);
      expect(logger.error).toHaveBeenCalledWith('WorkflowRuntime: task execution error', {
        workflowId, taskId: 'draft', type: 'GMIError', code: GMIErrorCode.GMI_PROCESSING_ERROR,
      });
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain(canary);
      await vi.waitFor(() => expect(os.getGMIManager().activeGMIs.size).toBe(1), { timeout: 5000 });
    } finally {
      turn.release();
    }
    const chunks = progress(await pending);
    expect(JSON.stringify(chunks)).toContain(failure);
    expect(JSON.stringify(chunks)).not.toContain(canary);
  });
});

describe('Workflow step ownership', () => {
  it('logs which requested start reused an id and which exceeded capacity', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const { os } = await boot([review], [reply.text('Hello.'), reply.text('Hello.')], {
      workflowEngineConfig: { maxConcurrentWorkflows: 1 },
    }, logger);
    await os.startWorkflow('report', input, { workflowId: requested.workflowId });
    await chat(os, { workflowRequest: requested });
    await chat(os, { workflowRequest: { ...requested, workflowId: 'another' } });
    const message = 'Failed to start workflow from request payload';
    expect(logger.error).toHaveBeenCalledWith(message, expect.objectContaining({ code: GMIErrorCode.ALREADY_EXISTS }));
    expect(logger.error).toHaveBeenCalledWith(message, expect.objectContaining({ code: 'WORKFLOW_CAPACITY_EXCEEDED' }));
  });

  it('starts no workflow for a refused organization and delivers the first human step to an accepted request', async () => {
    const turn = gate();
    const { os, provider } = await boot([review], [reply.hold([], turn.held, reply.text('Review requested.'))], {
      orchestratorConfig: { tenantRouting: { mode: 'single_tenant', defaultOrganizationId: 'one', strictOrganizationIsolation: true } },
    });
    const refused = await chat(os, { organizationId: 'two', workflowRequest: requested });
    expect(refused.some(({ type }) => type === AgentOSResponseChunkType.ERROR)).toBe(true);
    expect(await os.getWorkflow(requested.workflowId)).toBeNull();
    expect(provider.seen).toHaveLength(0);
    const pending = chat(os, { workflowRequest: requested });
    try {
      const waiting = await waitForWorkflow(os, requested.workflowId, WorkflowStatus.AWAITING_INPUT);
      expect(waiting.organizationId).toBe('one');
    } finally {
      turn.release();
    }
    const chunks = await pending;
    expect(chunks.some((chunk) => chunk.type === AgentOSResponseChunkType.WORKFLOW_UPDATE &&
      chunk.workflow.workflow.tasks.review.status === WorkflowTaskStatus.BLOCKED)).toBe(true);
    expect(chunks.at(-1)).toMatchObject({ finalResponseText: 'Review requested.' });
  });

  it('applies the chat organization rules before storing a direct start', async () => {
    const { os } = await boot([review], [], {
      orchestratorConfig: { tenantRouting: { mode: 'single_tenant', defaultOrganizationId: 'one', strictOrganizationIsolation: true } },
    });
    const workflowId = 'direct';
    await expect(os.startWorkflow('report', input, { workflowId, organizationId: 'two' }))
      .rejects.toMatchObject({ code: GMIErrorCode.VALIDATION_ERROR });
    await expect(os.startWorkflow('report', { ...input, organizationId: 'two' }, { workflowId }))
      .rejects.toMatchObject({ code: GMIErrorCode.VALIDATION_ERROR });
    expect(await os.getWorkflow(workflowId)).toBeNull();
    await os.startWorkflow('report', input, { workflowId });
    expect((await os.getWorkflow(workflowId))?.organizationId).toBe('one');
    const explicit = await os.startWorkflow('report', { ...input, organizationId: 'two' }, { organizationId: 'one' });
    expect(explicit.organizationId).toBe('one');
  });

  it('uses the stored organization for both a model call to a tool and a direct tool step', async () => {
    const execute = vi.fn<ITool['execute']>().mockResolvedValue({ success: true, output: 'Sent.' });
    const judged: unknown[] = [];
    const { os } = await boot([draft, { ...send, dependsOn: ['draft'] }], [
      reply.tools([{ id: 'first', name: 'send_report', args: {} }]), reply.text('Draft.'),
    ], {
      tools: { send_report: {
        id: 'host-send', name: 'send_report', displayName: 'Send', description: 'Send report.',
        inputSchema: { type: 'object', properties: {} }, hasSideEffects: false, execute,
      } },
      guardrailService: {
        id: 'organization', config: { evaluateToolCalls: true },
        async evaluateOutput({ chunk }) {
          if (chunk.type === AgentOSResponseChunkType.TOOL_CALL_REQUEST) judged.push(chunk.metadata?.organizationId);
          return null;
        },
      },
    });
    const { workflowId } = await os.startWorkflow('report', { ...input, organizationId: 'two' }, { organizationId: 'one' });
    const done = await waitForWorkflow(os, workflowId, WorkflowStatus.COMPLETED);
    expect(done.organizationId).toBe('one');
    expect(judged).toEqual(['one']);
    expect(execute).toHaveBeenCalledTimes(2);
    for (const [, context] of execute.mock.calls) expect(context.sessionData?.organizationId).toBe('one');
    expect(execute.mock.calls[1][1].userContext).toMatchObject({ userId: input.userId, organizationId: 'one' });
  });

  it('ignores a second ready after a tool ran and keeps a tool failure out of the record', async () => {
    const { os } = await boot([send, review], []);
    const execute = vi.fn<ITool['execute']>().mockResolvedValueOnce({ success: true, output: 'Sent.' })
      .mockResolvedValue({ success: false, error: `upstream refused key ${canary}` });
    await os.getToolOrchestrator().registerTool({
      id: 'host-send', name: 'send_report', displayName: 'Send', description: 'Send report.',
      inputSchema: { type: 'object', properties: {} }, hasSideEffects: false, execute,
    });
    const { workflowId } = await os.startWorkflow('report', { ...input, organizationId: 'two' });
    const waiting = await waitForWorkflow(os, workflowId, WorkflowStatus.AWAITING_INPUT);
    expect(waiting.tasks.send.status).toBe('completed');
    expect(execute.mock.calls[0][1].sessionData?.organizationId).toBe('two');
    expect(await os.applyWorkflowTaskUpdates(workflowId, [{ taskId: 'send', status: WorkflowTaskStatus.READY }])).toEqual(waiting);
    await os.applyWorkflowTaskUpdates(workflowId, [{ taskId: 'review', status: WorkflowTaskStatus.COMPLETED }]);
    expect(execute).toHaveBeenCalledTimes(1);
    const next = await os.startWorkflow('report', input);
    const failed = await waitForWorkflow(os, next.workflowId, WorkflowStatus.AWAITING_INPUT);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(failed.tasks.send.error?.message).toBe(failure);
    expect(failed.tasks.send.output).toBeUndefined();
    expect(JSON.stringify(await os.getWorkflowProgress(next.workflowId))).not.toContain(canary);
  });

  it('keeps a failed extension result and lets the host retry it while the workflow is open', async () => {
    const { os } = await boot([
      { id: 'check', name: 'Check', executor: { type: 'extension', extensionId: 'check' } },
      { ...revise, dependsOn: ['check'] }, review,
    ], []);
    const failed = { status: WorkflowTaskStatus.FAILED, output: { reason: 'quota' }, metadata: { remaining: 0 } };
    const run = vi.fn<WorkflowExtensionExecutor>().mockResolvedValueOnce(failed).mockResolvedValue({ output: 'Done.' });
    await os.getExtensionManager().loadPackFromFactory({
      name: 'checks', descriptors: [{ kind: 'workflow-executor', id: 'check', payload: run }],
    });
    const { workflowId } = await os.startWorkflow('report', input);
    const waiting = await waitForWorkflow(os, workflowId, WorkflowStatus.AWAITING_INPUT);
    expect(waiting.tasks.check).toMatchObject({ ...failed, error: { message: failure, code: 'WORKFLOW_EXTENSION_FAILED' } });
    const ready = { taskId: 'check', status: WorkflowTaskStatus.READY };
    const retried = await os.applyWorkflowTaskUpdates(workflowId, [
      ready, { ...ready, taskId: 'review' }, { ...ready, taskId: 'revise' },
    ]);
    expect(retried?.tasks.review.status).toBe('blocked');
    expect(retried?.tasks.revise.status).toBe('skipped');
    expect(retried?.tasks.check.status).toBe('ready');
    const done = await waitForWorkflow(os, workflowId, WorkflowStatus.AWAITING_INPUT);
    expect(done.tasks.check).toMatchObject({ status: 'completed', output: 'Done.' });
    expect(done.tasks.check.error).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('waits for the first call to finish before retrying a step the host failed', async () => {
    const held = gate();
    const { os, provider } = await boot([draft, { ...review, dependsOn: ['draft'] }], [
      reply.stall([], held.held), reply.text('Retry.'),
    ]);
    const { workflowId } = await os.startWorkflow('report', input);
    const ready = { taskId: 'draft', status: WorkflowTaskStatus.READY };
    try {
      await vi.waitFor(() => expect(provider.seen).toHaveLength(1), { timeout: 5000 });
      const early = await os.applyWorkflowTaskUpdates(workflowId, [ready, { ...ready, taskId: 'review' }]);
      expect(early?.tasks.draft.status).toBe('in_progress');
      expect(early?.tasks.review.status).toBe('ready');
      await os.applyWorkflowTaskUpdates(workflowId, [{ taskId: 'draft', status: WorkflowTaskStatus.FAILED }]);
      await os.applyWorkflowTaskUpdates(workflowId, [ready]);
    } finally {
      held.release();
    }
    const done = await waitForWorkflow(os, workflowId, WorkflowStatus.AWAITING_INPUT);
    expect(done.tasks.draft.output).toEqual({ text: 'Retry.' });
    expect(provider.seen).toHaveLength(2);
  });

  it('sends the host decision for the last running seat to the workflow owner', async () => {
    const turn = gate();
    const { os, provider } = await boot([draft], [
      reply.hold([], turn.held, reply.text('Hello.')), reply.hold([], turn.held, reply.text('Late.')),
    ]);
    const pending = chat(os, { conversationId: 'target' });
    try {
      await vi.waitFor(() => expect(provider.seen).toHaveLength(1), { timeout: 5000 });
      const { workflowId } = await os.startWorkflow('report', { ...input, userId: 'host' }, {
        createdByUserId: input.userId, conversationId: 'target',
      });
      await vi.waitFor(() => expect(provider.seen).toHaveLength(2), { timeout: 5000 });
      await os.applyWorkflowTaskUpdates(workflowId, [{ taskId: 'draft', status: WorkflowTaskStatus.SKIPPED }]);
    } finally {
      turn.release();
    }
    const seats = (await pending).flatMap((chunk) =>
      chunk.type === AgentOSResponseChunkType.AGENCY_UPDATE && chunk.agency.conversationId === 'target'
        ? chunk.agency.seats : []
    );
    expect(seats.map((seat) => [seat.taskId, seat.metadata?.status])).toEqual([['draft', 'running'], ['draft', 'skipped']]);
  });

  it('keeps a host completion after the last model call ends late', async () => {
    const step = gate();
    const { os, provider } = await boot([draft], [reply.stall([], step.held, reply.text('Late.'))]);
    const { workflowId } = await os.startWorkflow('report', input);
    await vi.waitFor(() => expect(provider.seen).toHaveLength(1), { timeout: 5000 });
    const closed = await os.applyWorkflowTaskUpdates(workflowId, [
      { taskId: 'draft', status: WorkflowTaskStatus.COMPLETED, output: { text: 'Host draft.' } },
    ]);
    step.release();
    await vi.waitFor(() => expect(os.getGMIManager().activeGMIs.size).toBe(0), { timeout: 5000 });
    expect(closed).toMatchObject({ status: 'completed', tasks: { draft: { status: 'completed', output: { text: 'Host draft.' } } } });
    expect(await os.getWorkflow(workflowId)).toEqual(closed);
  });

  it.each([WorkflowTaskStatus.COMPLETED, WorkflowTaskStatus.FAILED, WorkflowTaskStatus.SKIPPED])(
    'keeps the host result when the host marks one of two running steps %s', async (status) => {
      const turn = gate();
      const { os, provider } = await boot([draft, { ...draft, id: 'second' }], [
        reply.hold([], turn.held, reply.text('From the model.')), reply.hold([], turn.held, reply.text('From the model.')),
      ]);
      const { workflowId } = await os.startWorkflow('report', input);
      const manual = { taskId: 'draft', status, output: { text: 'From the host.' } };
      try {
        await vi.waitFor(() => expect(provider.seen).toHaveLength(2), { timeout: 5000 });
        const seats = os.listAgencies()[0].seats;
        expect(Object.keys(seats).sort()).toEqual(['draft', 'second']);
        expect(seats.draft.gmiInstanceId).not.toBe(seats.second.gmiInstanceId);
        await os.applyWorkflowTaskUpdates(workflowId, [
          manual, { taskId: 'second', metadata: { edited: true } },
        ]);
        await vi.waitFor(() => expect(provider.aborts).toBe(1), { timeout: 5000 });
      } finally {
        turn.release();
      }
      const workflow = await waitForWorkflow(os, workflowId,
        status === WorkflowTaskStatus.FAILED ? WorkflowStatus.ERRORED : WorkflowStatus.COMPLETED);
      expect(workflow.tasks.draft).toMatchObject({ status, output: manual.output });
      expect(workflow.agencyState?.seats.draft.metadata?.status).toBe(status);
      expect(workflow.tasks.second).toMatchObject({
        status: 'completed', output: { text: 'From the model.' }, metadata: { edited: true, usage: { totalTokens: 15 } },
      });
      expect(workflow.agencyState?.seats.second).toMatchObject({
        roleId: 'author', metadata: { lastTaskId: 'second', lastOutputPreview: 'From the model.' },
      });
    },
  );

  it.each([true, false])('fails the step only for a guard refusal (blocked = %s)', async (block) => {
    const execute = vi.fn<ITool['execute']>().mockResolvedValue({ success: false, error: 'Unavailable.' });
    const { os, provider } = await boot([draft, revise], [
      reply.tools([{ id: 'call', name: 'lookup', args: {} }]), reply.text('Draft.'), reply.text('Revised.'),
    ], {
      tools: { lookup: {
        id: 'lookup', name: 'lookup', displayName: 'Lookup', description: 'Look up a report.',
        inputSchema: { type: 'object', properties: {} }, hasSideEffects: false, execute,
      } },
      guardrailService: {
        id: 'calls', config: { evaluateToolCalls: true },
        async evaluateOutput({ chunk }) {
          return block && chunk.type === AgentOSResponseChunkType.TOOL_CALL_REQUEST
            ? { action: GuardrailAction.BLOCK, reason: 'Refused.' } : null;
        },
      },
    });
    const { workflowId } = await os.startWorkflow('report', input);
    const workflow = await waitForWorkflow(os, workflowId, block ? WorkflowStatus.ERRORED : WorkflowStatus.COMPLETED);
    if (block) {
      expect(execute).not.toHaveBeenCalled();
      expect(workflow.tasks.draft).toMatchObject({ status: 'failed', error: { code: 'GUARDRAIL_BLOCKED' } });
      expect(workflow.tasks.draft.output).toBeUndefined();
      expect(workflow.tasks.revise).toMatchObject({ status: 'skipped', metadata: { skippedBecause: 'draft' } });
      expect(provider.seen).toHaveLength(2);
    } else {
      expect(execute).toHaveBeenCalledTimes(1);
      expect(workflow.tasks.revise.output).toEqual({ text: 'Revised.' });
    }
  });

  it('fails a block with replacement text and never sends the refusal to the next step', async () => {
    const { os, provider } = await boot([draft, revise], [reply.text('Draft.')], {
      guardrailService: {
        id: 'replace',
        async evaluateOutput() {
          return { action: GuardrailAction.BLOCK, reason: 'Withheld.', replacementText: 'Fixed refusal.' };
        },
      },
    });
    const { workflowId } = await os.startWorkflow('report', input);
    const workflow = await waitForWorkflow(os, workflowId, WorkflowStatus.ERRORED);
    expect(workflow.tasks.draft).toMatchObject({ status: 'failed', error: { code: 'GUARDRAIL_BLOCKED' } });
    expect(workflow.tasks.revise.status).toBe('skipped');
    expect(provider.seen).toHaveLength(1);
    expect(JSON.stringify(workflow)).not.toContain('Fixed refusal.');
  });

  it.each([false, true])('handles a throwing guard with failClosed set to %s', async (failClosed) => {
    const evaluateOutput = vi.fn(async () => { throw new Error('Unavailable.'); });
    const { os } = await boot([draft], [reply.text('Draft.')], {
      guardrailService: { id: 'unavailable', config: { failClosed }, evaluateOutput },
    });
    const { workflowId } = await os.startWorkflow('report', input);
    const workflow = await waitForWorkflow(os, workflowId, failClosed ? WorkflowStatus.ERRORED : WorkflowStatus.COMPLETED);
    expect(evaluateOutput).toHaveBeenCalled();
    expect(workflow.tasks.draft.status).toBe(failClosed ? 'failed' : 'completed');
  });

  it.each(['blocked', 'failed'])('returns the workflow units on a %s chat while the workflow continues', async (outcome) => {
    const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3', 'sqljs'], quiet: true });
    try {
      const meter = new SqlSpendMeter({ db, allowanceFor: () => 5, periodOf: () => 'today', requireShared: false });
      const { os } = await boot([review], [outcome === 'blocked' ? reply.text('Withheld.') : unavailable], {
        spendMeter: { meter, unitsOf: (turn) => turn.workflowRequest ? 4 : 1 },
        guardrailService: {
          config: { evaluateStreamingChunks: false },
          async evaluateOutput({ chunk }) {
            return chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE ? { action: GuardrailAction.BLOCK } : null;
          },
        },
      });
      const chunks = await chat(os, { operationId: 'report', workflowRequest: requested });
      expect(chunks.some(({ type }) => type === AgentOSResponseChunkType.ERROR)).toBe(true);
      await waitForWorkflow(os, requested.workflowId, WorkflowStatus.AWAITING_INPUT);
      const row = await db.get<{ units: number; state: string }>(
        'SELECT units, state FROM agentos_spend_reservations WHERE operation_id = ?', ['report'],
      );
      expect(row).toMatchObject({ units: 4, state: 'released' });
      const ended = await os.applyWorkflowTaskUpdates(requested.workflowId, [{ taskId: 'review', status: WorkflowTaskStatus.COMPLETED }]);
      expect(ended?.status).toBe(WorkflowStatus.COMPLETED);
    } finally {
      await db.close();
    }
  });

  it('distinguishes missing executor settings and skips the dependent of a failed step', async () => {
    const { os } = await boot([
      { id: 'draft', name: 'Draft' } as WorkflowTaskDefinition, revise,
      { id: 'role', name: 'Role', executor: { type: 'gmi', personaId: 'writer' } },
      { id: 'persona', name: 'Persona', executor: { type: 'gmi', roleId: 'author' } },
      { id: 'tool', name: 'Tool', executor: { type: 'tool' } },
      { id: 'missing', name: 'Missing', executor: { type: 'extension' } },
      { id: 'extension', name: 'Extension', executor: { type: 'extension', extensionId: 'absent' } },
    ], []);
    const { workflowId } = await os.startWorkflow('report', input);
    const workflow = await waitForWorkflow(os, workflowId, WorkflowStatus.ERRORED);
    expect(workflow.tasks.draft).toMatchObject({
      status: 'failed', error: { message: "Workflow task 'draft' has no executor.", code: 'WORKFLOW_EXECUTOR_MISSING' },
    });
    expect(workflow.tasks.role.error).toEqual({ message: failure, code: 'WORKFLOW_ROLE_MISSING' });
    expect(workflow.tasks.persona.error).toEqual({ message: failure, code: 'WORKFLOW_PERSONA_MISSING' });
    expect(workflow.tasks.tool.error).toEqual({ message: failure, code: 'WORKFLOW_TOOL_NAME_MISSING' });
    expect(workflow.tasks.missing.error).toEqual({ message: failure, code: 'WORKFLOW_EXTENSION_ID_MISSING' });
    expect(workflow.tasks.extension.error).toEqual({ message: failure, code: 'WORKFLOW_EXTENSION_NOT_FOUND' });
    expect(workflow.tasks.revise.status).toBe('skipped');
  });

  it('returns interrupted steps to ready and drops an extension result after the shutdown bound', async () => {
    const workflowStore = new InMemoryWorkflowStore();
    const held = gate();
    const run = vi.fn<WorkflowExtensionExecutor>(async () => {
      await held.held;
      return { output: 'Late.' };
    });
    const { os, provider } = await boot([
      { id: 'hold', name: 'Hold', executor: { type: 'extension', extensionId: 'hold' } },
      ...['a', 'b', 'c', 'queued'].map((id) => ({ ...draft, id })),
      { ...review, dependsOn: ['hold'] },
    ], Array.from({ length: 4 }, () => reply.hold([], held.held)), {
      workflowStore, gmiManagerConfig: { personaLoaderConfig: { personaSource: './personas' }, shutdownTimeoutMs: 20 },
    });
    await os.getExtensionManager().loadPackFromFactory({
      name: 'wait', descriptors: [{ kind: 'workflow-executor', id: 'hold', payload: run }],
    });
    const { workflowId } = await os.startWorkflow('report', input);
    await vi.waitFor(() => {
      expect(run).toHaveBeenCalledTimes(1);
      expect(provider.seen).toHaveLength(3);
    }, { timeout: 5000 });
    vi.useFakeTimers();
    let stopped = false;
    const stop = os.shutdown().then(() => { stopped = true; });
    try {
      await vi.advanceTimersByTimeAsync(45);
      expect(stopped).toBe(true);
      expect(run.mock.calls[0][0].signal?.aborted).toBe(true);
      expect(provider.aborts).toBe(3);
      const stored = await workflowStore.getInstance(workflowId);
      expect(stored?.status).toBe('running');
      for (const id of ['hold', 'a', 'b', 'c', 'queued']) expect(stored?.tasks[id].status).toBe('ready');
      expect(stored?.agencyState?.seats.a.metadata?.status).toBe('ready');
      expect(stored?.tasks.review.status).toBe('pending');
      held.release();
      await vi.advanceTimersByTimeAsync(1);
      expect(await workflowStore.getInstance(workflowId)).toEqual(stored);
      expect(provider.seen).toHaveLength(3);
    } finally {
      held.release();
      vi.useRealTimers();
      await stop;
      runtime = undefined;
    }
  });
});
