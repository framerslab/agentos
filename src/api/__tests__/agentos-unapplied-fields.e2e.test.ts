import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgentOS, type AgentOSConfig } from '../AgentOS.js';
import type { AgentOSInput } from '../types/AgentOSInput.js';
import type { AgentOSResponse } from '../types/AgentOSResponse.js';
import { createAgentOSConfig, gmiModelDefaultsFor } from '../../core/config/AgentOSConfig.js';
import type { ILogger } from '../../core/logging/ILogger.js';
import { GMIError, GMIErrorCode } from '../../core/utils/errors.js';
import { ReasoningEntryType } from '../../cognition/substrate/IGMI.js';
import { reply, script } from './helpers/stubProviders.js';

vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({
  OpenAIProvider: (await import('./helpers/stubProviders.js')).stubProviderClass('openai'),
}));

const apiKey = 'request-fields';
const providers = [{ providerId: 'openai', enabled: true, isDefault: true, config: { apiKey } }];
const config = {
  modelProviderManagerConfig: { providers },
  turnPlanning: { enabled: false },
  personas: [{
    id: 'assistant', name: 'Assistant', description: 'Answers questions.', version: '1.0.0',
    baseSystemPrompt: 'Answer briefly.',
  }],
} satisfies Partial<AgentOSConfig>;

function capture() {
  const lines: string[] = [];
  const warnings: string[] = [];
  const record = (message: string, fields?: Record<string, unknown>) => { lines.push(JSON.stringify([message, fields])); };
  const logger: ILogger = {
    debug: record, info: record, error: record, fatal: record,
    warn(message, fields) { warnings.push(message); record(message, fields); },
  };
  return { logger, lines, warnings };
}

async function boot() {
  script('openai', apiKey, { replies: [reply.text('First.'), reply.text('Second.')] });
  const log = capture();
  const runtime = new AgentOS(log.logger);
  const base = await createAgentOSConfig();
  await runtime.initialize({
    ...base, ...config,
    gmiManagerConfig: { ...base.gmiManagerConfig, defaultGMIBaseConfigDefaults: gmiModelDefaultsFor(providers) },
  });
  onTestFinished(async () => { await runtime.shutdown(); });
  async function send(textInput: string, fields: Partial<AgentOSInput> = {}) {
    const chunks: AgentOSResponse[] = [];
    for await (const chunk of runtime.processRequest({
      userId: 'user', sessionId: 'session', selectedPersonaId: 'assistant', textInput, ...fields,
    })) chunks.push(chunk);
    expect(chunks.at(-1)).toMatchObject({ type: 'final_response' });
  }
  return { ...log, runtime, send };
}

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('feedback and unapplied fields on the full runtime', () => {
  it('records a correction before the next turn starts', async () => {
    const { runtime, send } = await boot();
    await send('First question.');
    await send('Next question.', { userFeedback: { rating: 'negative', correctedContent: 'Tuesday.' } });
    const { gmi } = await runtime.getGMIManager().getOrCreateGMIForSession('user', 'session', 'assistant');
    const entries = gmi.getReasoningTrace().entries;
    const correction = entries.findIndex(entry => entry.details?.correctedContent === 'Tuesday.');
    const next = entries.findIndex(entry => entry.type === ReasoningEntryType.INTERACTION_START
      && entry.details?.inputPreview === 'Next question.');
    expect(correction).toBeGreaterThanOrEqual(0);
    expect(entries[correction].details).toMatchObject({ polarity: 'negative' });
    expect(next).toBeGreaterThan(correction);
  });

  it('records a correction for a session whose agent is no longer in memory', async () => {
    const { runtime, send } = await boot();
    await send('First question.');
    await runtime.getGMIManager().deactivateGMIForSession('session');
    await send('Next question.', { userFeedback: { rating: 'negative', correctedContent: 'Tuesday.' } });
    const { gmi } = await runtime.getGMIManager().getOrCreateGMIForSession('user', 'session', 'assistant');
    expect(gmi.getReasoningTrace().entries.map(entry => entry.details?.correctedContent)).toContain('Tuesday.');
  });

  it('logs only the failure code when feedback cannot be read and still answers', async () => {
    const { send, lines } = await boot();
    const warn = vi.spyOn(console, 'warn');
    await send('First question.');
    await send('Next question.', {
      userFeedback: {
        get rating(): 'negative' { throw new GMIError('Private correction.', GMIErrorCode.DATABASE_ERROR); },
      },
    });
    const printed = JSON.stringify(warn.mock.calls);
    expect(printed).toContain(GMIErrorCode.DATABASE_ERROR);
    expect(printed).not.toContain('Private correction.');
    expect(lines.join('\n')).not.toContain('Private correction.');
  });

  it("ends a turn at the caller's stop while its feedback is still being stored", async () => {
    const { runtime, send } = await boot();
    await send('First question.');
    const started = vi.spyOn(runtime, 'startWorkflow');
    const caller = new AbortController();
    vi.spyOn(runtime.getGMIManager(), 'processUserFeedback').mockImplementation(() => {
      caller.abort(new GMIError('The page was closed.', GMIErrorCode.TIMEOUT));
      return new Promise<void>(() => undefined);
    });
    const chunks: AgentOSResponse[] = [];
    for await (const chunk of runtime.processRequest({
      userId: 'user', sessionId: 'session', selectedPersonaId: 'assistant', textInput: 'Next question.',
      userFeedback: { rating: 'negative' }, options: { abortSignal: caller.signal },
      workflowRequest: { definitionId: 'follow-up' },
    })) chunks.push(chunk);
    expect(chunks.at(-1)).toMatchObject({ type: 'error', code: 'SYS_TIMEOUT', isFinal: true });
    expect(started).not.toHaveBeenCalled();
  });

  it('warns once about userApiKeys without logging the value', async () => {
    const { send, lines, warnings } = await boot();
    const consoleCalls = (['debug', 'log', 'info', 'warn', 'error'] as const).map(level => vi.spyOn(console, level));
    const fields = { userApiKeys: { openai: 'sk-person' } };
    await send('First question.', fields);
    await send('Next question.', fields);
    expect(warnings.filter(line => line.includes('userApiKeys'))).toEqual([
      expect.stringContaining("the host's configured provider key serves the turn"),
    ]);
    expect(lines.join('\n')).not.toContain('sk-person');
    for (const spy of consoleCalls) expect(JSON.stringify(spy.mock.calls)).not.toContain('sk-person');
  });

  it('names the settings supplied by the host and none from the factory', async () => {
    vi.stubEnv('ENABLE_PERSISTENCE', 'false');
    script('openai', apiKey);
    const defaults = capture();
    const runtime = await AgentOS.create(config, defaults.logger);
    onTestFinished(async () => { await runtime.shutdown(); });
    expect(defaults.warnings).toEqual([]);

    const host = capture();
    const configured = await AgentOS.create({
      ...config,
      toolOrchestratorConfig: {
        maxConcurrentToolCalls: 2, toolRegistrySettings: { persistRegistry: false, persistencePath: 'unused-path' },
      },
      conversationManagerConfig: { inactivityTimeoutMs: 0 },
      streamingManagerConfig: { defaultStreamInactivityTimeoutMs: 500 },
      gmiManagerConfig: { ...(await createAgentOSConfig()).gmiManagerConfig, defaultWorkingMemoryType: 'in_memory' },
    }, host.logger);
    onTestFinished(async () => { await configured.shutdown(); });
    for (const name of [
      'maxConcurrentToolCalls', 'persistRegistry', 'persistencePath', 'inactivityTimeoutMs',
      'defaultStreamInactivityTimeoutMs', 'defaultWorkingMemoryType',
    ]) expect(host.warnings.filter(line => line.includes(name))).toHaveLength(1);
    expect(host.warnings.join('\n')).not.toContain('unused-path');
  });

  it('names the language fields without a languageConfig, and no field that is null', async () => {
    const { send, warnings } = await boot();
    await send('First question.', {
      languageHint: 'fr', detectedLanguages: [{ code: 'fr', confidence: 1 }], targetLanguage: 'fr',
      userApiKeys: null as unknown as undefined,
    });
    for (const name of ['languageHint', 'detectedLanguages', 'targetLanguage']) {
      expect(warnings.filter(line => line.includes(name))).toEqual([expect.stringContaining('languageConfig')]);
    }
    expect(warnings.filter(line => line.includes('userApiKeys'))).toHaveLength(0);
  });

  it('names each unused request option once even when set to false', async () => {
    const { send, warnings } = await boot();
    const fields: Partial<AgentOSInput> = {
      agencyRequest: { goal: 'Review.' },
      options: { forceNewConversation: true, streamUICommands: false, debugMode: true, disableAdaptation: true },
    };
    await send('First question.', fields);
    await send('Next question.', fields);
    for (const name of ['agencyRequest', 'forceNewConversation', 'streamUICommands', 'debugMode', 'disableAdaptation']) {
      expect(warnings.filter(line => line.includes(name))).toHaveLength(1);
    }
  });
});
