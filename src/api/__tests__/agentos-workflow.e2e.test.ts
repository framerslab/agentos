import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStorageAdapter } from '@framers/sql-storage-adapter';
import { AgentOS, type AgentOSConfig } from '../AgentOS';
import type { AgentOSInput } from '../types/AgentOSInput';
import { AgentOSResponseChunkType, type AgentOSResponse } from '../types/AgentOSResponse';
import type { ILogger } from '../../core/logging/ILogger';
import type { ITool } from '../../core/tools/ITool';
import type { IRetrievalAugmentor } from '../../cognition/rag/IRetrievalAugmentor';
import { GMIErrorCode } from '../../core/utils/errors';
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
      error: { code: GMIErrorCode.LLM_PROVIDER_ERROR, message: failure },
    });
    expect(workflow.agencyState?.seats.draft.metadata?.status).toBe('failed');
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
        status: 'cancelled', tasks: { draft: { status: 'in_progress' }, revise: { status: 'pending' } },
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
    expect(updates.every((chunk) => !chunk.isFinal)).toBe(true);
    expect(chunks.at(-1)).toMatchObject({ type: AgentOSResponseChunkType.FINAL_RESPONSE, finalResponseText: 'The whole reply.' });
    if (block) expect(JSON.stringify(chunks)).not.toContain('Draft.');
  });
});

describe('Workflow delivery and storage', () => {
  it("keeps a step off another user's stream in the target conversation", async () => {
    const step = gate();
    const turn = gate();
    const { os, provider } = await boot([draft], [
      reply.hold([], step.held, reply.text('Private draft.')),
      reply.hold([], turn.held, reply.text('Hello.')),
    ]);
    const { workflowId } = await os.startWorkflow('report', input, { conversationId: 'target' });
    await vi.waitFor(() => expect(provider.seen).toHaveLength(1));
    const other = chat(os, { userId: 'bob', sessionId: 'other', conversationId: 'target' });
    try {
      await vi.waitFor(() => expect(provider.seen).toHaveLength(2));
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
      await vi.waitFor(() => expect(provider.seen).toHaveLength(2));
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
    const { os, provider } = await boot([draft], [reply.text('Withheld draft.')], {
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
        async evaluateOutput({ chunk, ragSources }) {
          if (chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE) return null;
          judged.push({ chunk: chunk.ragSources, ragSources });
          return { action: GuardrailAction.BLOCK, reason: 'Withheld.' };
        },
      },
    });
    const { workflowId } = await os.startWorkflow('report', input);
    const workflow = await waitForWorkflow(os, workflowId, WorkflowStatus.ERRORED);
    expect(provider.seen).toHaveLength(1);
    expect(judged).toEqual([{ chunk: [source], ragSources: [source] }]);
    expect(retrieveContext).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ forUserId: undefined }));
    expect(ingestDocuments).not.toHaveBeenCalled();
    expect(memory).not.toHaveBeenCalled();
    expect(await os.getConversationHistory(`workflow:${workflowId}:draft`, input.userId)).toBeNull();
    expect(await os.getConversationHistory(input.sessionId, input.userId)).toBeNull();
    expect(JSON.stringify(workflow)).not.toContain('Withheld draft.');
  });

  it('keeps the chat in a one-conversation cache and reserves workflow sessions for steps', async () => {
    const { os, provider } = await boot([draft], [reply.text('Keep this.'), reply.text('Draft.')], {
      conversationManagerConfig: { persistenceEnabled: false, maxActiveConversationsInMemory: 1 },
      orchestratorConfig: { enableConversationalPersistence: true },
    });
    const refused = await chat(os, { sessionId: 'workflow:weekly:draft' });
    expect(refused.at(-1)).toMatchObject({ type: AgentOSResponseChunkType.ERROR, code: GMIErrorCode.PERMISSION_DENIED });
    await chat(os);
    const history = (await os.getConversationHistory('chat', input.userId))?.getHistory();
    expect(JSON.stringify(history)).toContain('Keep this.');
    const { workflowId } = await os.startWorkflow('report', input, { workflowId: 'weekly' });
    await waitForWorkflow(os, workflowId, WorkflowStatus.COMPLETED);
    expect((await os.getConversationHistory('chat', input.userId))?.getHistory()).toEqual(history);
    expect(provider.seen).toHaveLength(2);
    expect(JSON.stringify(provider.seen[1].messages)).not.toContain('Keep this.');
    await vi.waitFor(() => expect(os.getGMIManager().activeGMIs.size).toBe(1));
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

  it('releases the new GMI when saving its seat fails before the first call', async () => {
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
    const { os, provider } = await boot([draft], [], { workflowStore });
    const { workflowId } = await os.startWorkflow('report', input);
    await waitForWorkflow(os, workflowId, WorkflowStatus.ERRORED);
    expect(refused).toBe(true);
    expect(provider.seen).toHaveLength(0);
    expect(os.getGMIManager().activeGMIs.size).toBe(0);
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
      await vi.waitFor(() => expect(provider.seen).toHaveLength(1));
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
      await vi.waitFor(() => expect(os.getGMIManager().activeGMIs.size).toBe(1));
    } finally {
      turn.release();
    }
    const chunks = progress(await pending);
    expect(JSON.stringify(chunks)).toContain(failure);
    expect(JSON.stringify(chunks)).not.toContain(canary);
  });
});

describe('Workflow step ownership', () => {
  it('starts no workflow for a refused organization and delivers the first human step to an accepted request', async () => {
    const turn = gate();
    const { os, provider } = await boot([review], [reply.hold([], turn.held, reply.text('Review requested.'))], {
      orchestratorConfig: { tenantRouting: { mode: 'single_tenant', defaultOrganizationId: 'one', strictOrganizationIsolation: true } },
    });
    const refused = await chat(os, { organizationId: 'two', workflowRequest: requested });
    expect(refused.some(({ type }) => type === AgentOSResponseChunkType.ERROR)).toBe(true);
    expect(await os.getWorkflow(requested.workflowId)).toBeNull();
    expect(provider.seen).toHaveLength(0);
    const pending = chat(os, { organizationId: 'one', workflowRequest: requested });
    try {
      await waitForWorkflow(os, requested.workflowId, WorkflowStatus.AWAITING_INPUT);
    } finally {
      turn.release();
    }
    const chunks = await pending;
    expect(chunks.some((chunk) => chunk.type === AgentOSResponseChunkType.WORKFLOW_UPDATE &&
      chunk.workflow.workflow.tasks.review.status === WorkflowTaskStatus.BLOCKED)).toBe(true);
    expect(chunks.at(-1)).toMatchObject({ finalResponseText: 'Review requested.' });
  });

  it('ignores a second ready after a tool ran and keeps a tool failure out of the record', async () => {
    const { os } = await boot([send, review], []);
    const execute = vi.fn<ITool['execute']>().mockResolvedValueOnce({ success: true, output: 'Sent.' })
      .mockResolvedValue({ success: false, error: `upstream refused key ${canary}` });
    await os.getToolOrchestrator().registerTool({
      id: 'host-send', name: 'send_report', displayName: 'Send', description: 'Send report.',
      inputSchema: { type: 'object', properties: {} }, hasSideEffects: false, execute,
    });
    const { workflowId } = await os.startWorkflow('report', input);
    const waiting = await waitForWorkflow(os, workflowId, WorkflowStatus.AWAITING_INPUT);
    expect(waiting.tasks.send.status).toBe('completed');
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

  it('keeps a host completion after the last model call ends late', async () => {
    const step = gate();
    const { os, provider } = await boot([draft], [reply.stall([], step.held, reply.text('Late.'))]);
    const { workflowId } = await os.startWorkflow('report', input);
    await vi.waitFor(() => expect(provider.seen).toHaveLength(1));
    const closed = await os.applyWorkflowTaskUpdates(workflowId, [
      { taskId: 'draft', status: WorkflowTaskStatus.COMPLETED, output: { text: 'Host draft.' } },
    ]);
    step.release();
    await vi.waitFor(() => expect(os.getGMIManager().activeGMIs.size).toBe(0));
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
        await vi.waitFor(() => expect(provider.seen).toHaveLength(2));
        const seats = os.listAgencies()[0].seats;
        expect(Object.keys(seats).sort()).toEqual(['draft', 'second']);
        expect(seats.draft.gmiInstanceId).not.toBe(seats.second.gmiInstanceId);
        await os.applyWorkflowTaskUpdates(workflowId, [
          manual, { taskId: 'second', metadata: { edited: true } },
        ]);
        await vi.waitFor(() => expect(provider.aborts).toBe(1));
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

  it('fails a pack task with no executor and skips the dependent', async () => {
    const { os } = await boot([{ id: 'draft', name: 'Draft' } as WorkflowTaskDefinition, revise], []);
    const { workflowId } = await os.startWorkflow('report', input);
    const workflow = await waitForWorkflow(os, workflowId, WorkflowStatus.ERRORED);
    expect(workflow.tasks.draft).toMatchObject({ status: 'failed', error: { message: "Workflow task 'draft' has no executor." } });
    expect(workflow.tasks.revise.status).toBe('skipped');
  });

  it('returns interrupted steps to ready and drops an extension result after the shutdown bound', async () => {
    const workflowStore = new InMemoryWorkflowStore();
    const held = gate();
    const run = vi.fn(async () => {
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
    });
    vi.useFakeTimers();
    let stopped = false;
    const stop = os.shutdown().then(() => { stopped = true; });
    try {
      await vi.advanceTimersByTimeAsync(45);
      expect(stopped).toBe(true);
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
