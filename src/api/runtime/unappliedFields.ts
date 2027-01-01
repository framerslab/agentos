import type { AgentOSConfig } from '../AgentOS.js';
import type { AgentOSInput, ProcessingOptions } from '../types/AgentOSInput.js';

const noEffect = 'it has no effect';
const labelsOnly = 'set languageConfig, which adds the language to metadata.language; the reply itself is not translated';

/** Each request field is read or has an explanation for the host. */
export const inputFields = {
  userId: 'read',
  organizationId: 'read',
  sessionId: 'read',
  textInput: 'read',
  visionInputs: 'read',
  audioInput: 'read',
  selectedPersonaId: 'read',
  languageHint: 'read',
  detectedLanguages: 'read',
  targetLanguage: 'read',
  userApiKeys: "the host's configured provider key serves the turn",
  userFeedback: 'read',
  conversationId: 'read',
  memoryControl: 'read',
  workflowRequest: 'read',
  agencyRequest: 'use agency(), or launch_agency',
  options: 'read',
  operationId: 'read',
  userContextOverride: 'read',
  skillPromptContext: 'the runtime fills it from the skills enabled in the session',
  applicationNote: 'read',
  disabledSessionSkillIds: 'the runtime fills it from the skills disabled in the session',
} as const satisfies Record<keyof AgentOSInput, string>;

/** The decision for three of them on a runtime without a `languageConfig`, where nothing reads them. */
export const languageFields = {
  languageHint: labelsOnly,
  detectedLanguages: labelsOnly,
  targetLanguage: labelsOnly,
} as const satisfies Partial<Record<keyof AgentOSInput, string>>;

/** The same decision for every field under `options`. */
export const processingFields = {
  streamUICommands: noEffect,
  abortSignal: 'read',
  maxToolCallIterations: 'read',
  preferredModelId: 'read',
  preferredProviderId: 'read',
  temperature: 'read',
  topP: 'read',
  maxTokens: 'read',
  responseFormat: 'read',
  disableAdaptation: noEffect,
  debugMode: noEffect,
  forceNewConversation: 'send a new sessionId',
  customFlags: 'read',
  structuredReply: 'read',
} as const satisfies Record<keyof ProcessingOptions, string>;

/** Names and explanations only. A host can set a field to false or zero; null leaves it unset. */
export function unappliedSettings(config: AgentOSConfig) {
  const tools = config.toolOrchestratorConfig;
  const registry = tools.toolRegistrySettings;
  return [
    ['toolOrchestratorConfig.maxConcurrentToolCalls', "a GMI runs a step's calls one at a time", tools.maxConcurrentToolCalls != null],
    ['toolOrchestratorConfig.toolRegistrySettings.persistRegistry', noEffect, registry?.persistRegistry != null],
    ['toolOrchestratorConfig.toolRegistrySettings.persistencePath', noEffect, registry?.persistencePath != null],
    ['conversationManagerConfig.inactivityTimeoutMs', 'no conversation is closed on a timer; GMIManager.cleanupInactiveGMIs() frees the agents of idle sessions', config.conversationManagerConfig.inactivityTimeoutMs != null],
    ['streamingManagerConfig.defaultStreamInactivityTimeoutMs', 'no stream is closed on a timer', config.streamingManagerConfig.defaultStreamInactivityTimeoutMs != null],
    ['gmiManagerConfig.defaultWorkingMemoryType', noEffect, config.gmiManagerConfig.defaultWorkingMemoryType != null],
  ] as const;
}
