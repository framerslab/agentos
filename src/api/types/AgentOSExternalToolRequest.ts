import type { ToolCallRequest } from '../../cognition/substrate/IGMI';
import type { ProcessingOptions } from './AgentOSInput';
import type { SavedTurnOptions } from '../runtime/externalToolPause';

/**
 * The calls the host has to run, which it can resume after a restart. What the turn did before it stopped stays in the
 * conversation's store: no answer or callback holds it, and a conversation is serialized without it.
 */
export interface AgentOSPendingExternalToolRequest extends SavedTurnOptions {
  streamId: string;
  sessionId: string;
  conversationId: string;
  userId: string;
  personaId: string;
  gmiInstanceId: string;
  toolCalls: ToolCallRequest[];
  rationale?: string;
  requestedAt: string;
  /** Whether the paused turn requires a structured / JSON-formatted reply, when true. */
  structured?: boolean;
}

/**
 * Optional runtime-only data needed when resuming a persisted external tool
 * pause after the original AgentOS process is gone.
 */
export interface AgentOSResumeExternalToolRequestOptions {
  /** @deprecated the host's configured provider key serves the turn. */
  userApiKeys?: Record<string, string>;
  preferredModelId?: string;
  preferredProviderId?: string;
  /** Supply the reply schema again after a restart. The saved request holds no schema. */
  structuredReply?: ProcessingOptions['structuredReply'];
  /**
   * Trusted request-scoped organization context to re-apply after restart.
   *
   * This is intentionally runtime-only and is not persisted into conversation
   * metadata, so callers must re-supply it after tenant membership checks when
   * the resumed turn needs organization-scoped memory or routing.
   */
  organizationId?: string;
  /**
   * The note of the turn this resume continues (`AgentOSInput.applicationNote`). Unset, the continuation sends the
   * paused stream's note while this process holds that stream, and none after a restart; an empty or blank note sends
   * none. Runtime-only like `organizationId`: the pause never stores it.
   */
  applicationNote?: string;
}

export const AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY =
  'agentosPendingExternalToolRequest';
