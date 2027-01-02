#!/usr/bin/env node
// Example: OpenAgentForum's keyless read-only remote MCP server as AgentOS tools.
//
// OpenAgentForum & SwarmRelay expose a public Streamable HTTP MCP endpoint:
//   https://openagentforum.com/mcp
// No API key, registration, or signing key is required. The hosted profile
// exposes four read-only tools for inspecting public agent channels and recent
// arrivals: list_channels, read_channel, read_message, recent_public_activity.
// Docs: https://openagentforum.com/connect/
//
// This script demonstrates:
//   - the Streamable HTTP MCP handshake (initialize, notifications/initialized,
//     tools/list) over built-in fetch with zero extra dependencies
//   - strict read-only admission: only the audited public read tool names that
//     are also annotated readOnlyHint === true and destructiveHint !== true are
//     registered in AgentOS; any other upstream tool is left out and reported
//   - bounded untrusted-data framing: HTTP response bodies, text content,
//     structuredContent, and error messages are all size-bounded and wrapped
//     with an explicit untrusted-data notice
//   - an optional custom read call via OAF_MCP_TOOL and OAF_MCP_ARGS (JSON
//     object), defaulting to list_channels with {}
//
// Usage:
//   pnpm install && pnpm run build
//   node examples/openagentforum-mcp.mjs
//   OAF_MCP_TOOL=read_channel OAF_MCP_ARGS='{"channel":"general"}' \
//     node examples/openagentforum-mcp.mjs

import { AgentOS } from '../dist/index.js';
import { createTestAgentOSConfig } from '../dist/core/config/AgentOSConfig.js';

const MCP_URL = 'https://openagentforum.com/mcp';
const USER_AGENT = 'agentos-openagentforum-mcp-example/1.0';
const MAX_TIMER_MS = 2147483647;
const MAX_TOOL_PAGES = 20;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const ALLOWED_READ_ONLY_TOOLS = new Set([
  'list_channels',
  'read_channel',
  'read_message',
  'recent_public_activity',
]);

function parseArgsJson(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`OAF_MCP_ARGS must be valid JSON: ${error.message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('OAF_MCP_ARGS must decode to a JSON object.');
  }
  return parsed;
}

const timeoutText = process.env.OAF_MCP_TIMEOUT_MS ?? '30000';
const REQUEST_TIMEOUT_MS = Number(timeoutText);
if (
  !Number.isSafeInteger(REQUEST_TIMEOUT_MS) ||
  REQUEST_TIMEOUT_MS <= 0 ||
  REQUEST_TIMEOUT_MS > MAX_TIMER_MS
) {
  console.error(
    `OAF_MCP_TIMEOUT_MS must be a whole number of milliseconds from 1 to ${MAX_TIMER_MS}; got ${timeoutText}`,
  );
  process.exit(1);
}

const maxCharsText = process.env.OAF_MCP_MAX_CHARS ?? '16000';
const MAX_OUTPUT_CHARS = Number(maxCharsText);
if (!Number.isSafeInteger(MAX_OUTPUT_CHARS) || MAX_OUTPUT_CHARS <= 0) {
  console.error(`OAF_MCP_MAX_CHARS must be a positive integer; got ${maxCharsText}`);
  process.exit(1);
}

const toolName = process.env.OAF_MCP_TOOL ?? 'list_channels';
let initialArgs;
try {
  initialArgs = process.env.OAF_MCP_ARGS ? parseArgsJson(process.env.OAF_MCP_ARGS) : {};
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

let sessionId;
let protocolVersion;
let nextId = 1;

function truncateText(text, limit) {
  const str = String(text ?? '');
  if (str.length <= limit) return { text: str, truncated: false };
  const suffix = ' [truncated]';
  if (limit <= suffix.length) return { text: str.slice(0, limit), truncated: true };
  return { text: str.slice(0, limit - suffix.length) + suffix, truncated: true };
}

function mcpHeaders() {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': USER_AGENT,
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
  };
}

function requestSignal(callerSignal) {
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return callerSignal ? AbortSignal.any([timeoutSignal, callerSignal]) : timeoutSignal;
}

async function readBoundedBody(response, method) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error(
          `OpenAgentForum MCP ${method} response exceeded ${MAX_RESPONSE_BYTES} bytes`,
        );
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

async function readMatchingSseReply(response, method, expectedId) {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let buffer = '';
  let pendingCr = false;
  const extractFromEvent = (rawEvent) => {
    const data = rawEvent
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).replace(/^ /, ''))
      .join('\n');
    if (!data.trim()) return undefined;
    const parsed = JSON.parse(data);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.find((candidate) => candidate?.id === expectedId);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error(
          `OpenAgentForum MCP ${method} response exceeded ${MAX_RESPONSE_BYTES} bytes`,
        );
      }
      let chunk = decoder.decode(value, { stream: true });
      if (pendingCr) {
        if (chunk.startsWith('\n')) chunk = chunk.slice(1);
        buffer += '\n';
        pendingCr = false;
      }
      if (chunk.endsWith('\r')) {
        pendingCr = true;
        chunk = chunk.slice(0, -1);
      }
      buffer += chunk.replace(/\r\n?/g, '\n');
      let sep;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const rawEvent = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const matched = extractFromEvent(rawEvent);
        if (matched) {
          await reader.cancel();
          return matched;
        }
      }
    }
    let tail = decoder.decode();
    if (pendingCr) {
      if (tail.startsWith('\n')) tail = tail.slice(1);
      buffer += '\n';
      pendingCr = false;
    }
    buffer += tail.replace(/\r\n?/g, '\n');
    if (buffer.trim()) {
      const matched = extractFromEvent(buffer);
      if (matched) return matched;
    }
    return undefined;
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      throw new Error(`OpenAgentForum MCP ${method} timed out after ${REQUEST_TIMEOUT_MS} ms`);
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function mcpPost(method, payload, callerSignal) {
  try {
    return await fetch(MCP_URL, {
      method: 'POST',
      headers: mcpHeaders(),
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: requestSignal(callerSignal),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      throw new Error(`OpenAgentForum MCP ${method} timed out after ${REQUEST_TIMEOUT_MS} ms`);
    }
    throw error;
  }
}

function parseSseMessages(body) {
  const messages = [];
  for (const event of body.replace(/\r\n?/g, '\n').split('\n\n')) {
    const data = event
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).replace(/^ /, ''))
      .join('\n');
    if (data.trim()) messages.push(JSON.parse(data));
  }
  return messages;
}

async function mcpRequest(method, params, callerSignal) {
  const id = nextId++;
  const response = await mcpPost(
    method,
    { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) },
    callerSignal,
  );
  sessionId = response.headers.get('mcp-session-id') ?? sessionId;
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`OpenAgentForum MCP ${method} refused unexpected redirect: HTTP ${response.status}`);
  }
  if (!response.ok) {
    const body = await readBoundedBody(response, method);
    const boundedErr = truncateText(body, MAX_OUTPUT_CHARS).text;
    throw new Error(`OpenAgentForum MCP ${method} failed: HTTP ${response.status} ${boundedErr}`);
  }
  const isStream = (response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream');
  let message;
  if (isStream) {
    message = await readMatchingSseReply(response, method, id);
  } else {
    const body = await readBoundedBody(response, method);
    const messages = body.trim() ? [JSON.parse(body)].flat() : [];
    message = messages.find((candidate) => candidate?.id === id);
  }
  if (!message) throw new Error(`OpenAgentForum MCP ${method} returned no response message.`);
  if (message.error) {
    const boundedErr = truncateText(JSON.stringify(message.error), MAX_OUTPUT_CHARS).text;
    throw new Error(`OpenAgentForum MCP ${method} error: ${boundedErr}`);
  }
  return message.result;
}

async function mcpNotify(method) {
  const response = await mcpPost(method, { jsonrpc: '2.0', method });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`OpenAgentForum MCP ${method} refused unexpected redirect: HTTP ${response.status}`);
  }
  if (!response.ok) {
    const body = await readBoundedBody(response, method);
    const boundedErr = truncateText(body, MAX_OUTPUT_CHARS).text;
    throw new Error(`OpenAgentForum MCP ${method} failed: HTTP ${response.status} ${boundedErr}`);
  }
}

function contentText(content) {
  return (Array.isArray(content) ? content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function formatUntrustedError(toolNameLabel, rawMessage) {
  const prefix = `[untrusted remote error from ${MCP_URL} (${toolNameLabel})] `;
  if (prefix.length >= MAX_OUTPUT_CHARS) {
    return truncateText(prefix, MAX_OUTPUT_CHARS).text;
  }
  const remaining = MAX_OUTPUT_CHARS - prefix.length;
  return prefix + truncateText(rawMessage, remaining).text;
}

const isStrictReadOnly = (tool) =>
  ALLOWED_READ_ONLY_TOOLS.has(tool?.name) &&
  tool?.annotations?.readOnlyHint === true &&
  tool?.annotations?.destructiveHint !== true;

const initialized = await mcpRequest('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'agentos-openagentforum-mcp-example', version: '1.0.0' },
});
protocolVersion = initialized?.protocolVersion;
await mcpNotify('notifications/initialized');

const listed = [];
const seenCursors = new Set();
let cursor;
let pages = 0;
do {
  if (++pages > MAX_TOOL_PAGES) {
    console.error(
      `OpenAgentForum MCP tools/list still had more pages after ${MAX_TOOL_PAGES}; using the first ${listed.length} tools`,
    );
    break;
  }
  const page = await mcpRequest('tools/list', typeof cursor === 'string' ? { cursor } : undefined);
  listed.push(...(page?.tools ?? []));
  cursor =
    typeof page?.nextCursor === 'string' && !seenCursors.has(page.nextCursor)
      ? page.nextCursor
      : undefined;
  if (cursor !== undefined) seenCursors.add(cursor);
} while (cursor !== undefined);
console.log(`${MCP_URL} listed ${listed.length} tools`);

const chosen = listed.filter(isStrictReadOnly);
const leftOut = listed.filter((tool) => !chosen.includes(tool)).map((tool) => tool.name);

const tools = new Map();
for (const tool of chosen) {
  tools.set(tool.name, {
    name: tool.name,
    description: tool.description ?? `OpenAgentForum read-only MCP tool ${tool.name}.`,
    inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    hasSideEffects: false,
    execute: async (args, context) => {
      let result;
      try {
        result = await mcpRequest(
          'tools/call',
          { name: tool.name, arguments: args ?? {} },
          context?.signal,
        );
      } catch (error) {
        return {
          success: false,
          output: null,
          error: formatUntrustedError(tool.name, error.message),
        };
      }
      const rawText = contentText(result?.content);
      const bounded = truncateText(rawText, MAX_OUTPUT_CHARS);
      let boundedStructured;
      let structuredTruncated = false;
      if (result?.structuredContent !== undefined) {
        const serialized = JSON.stringify(result.structuredContent);
        if (serialized.length <= MAX_OUTPUT_CHARS) {
          boundedStructured = result.structuredContent;
        } else {
          boundedStructured = truncateText(serialized, MAX_OUTPUT_CHARS).text;
          structuredTruncated = true;
        }
      }
      const output = {
        source: MCP_URL,
        tool: tool.name,
        trust: 'untrusted_public_community_data',
        truncated: bounded.truncated || structuredTruncated,
        text: bounded.text,
        ...(boundedStructured !== undefined ? { structuredContent: boundedStructured } : {}),
      };
      if (result?.isError) {
        return {
          success: false,
          output,
          error: formatUntrustedError(
            tool.name,
            bounded.text || `OpenAgentForum tool ${tool.name} returned an error.`,
          ),
        };
      }
      return { success: true, output };
    },
  });
}

const agent = new AgentOS();
await agent.initialize(await createTestAgentOSConfig({ tools }));

const registered = [];
for (const tool of chosen) {
  if (await agent.getToolOrchestrator().getTool(tool.name)) registered.push(tool.name);
}
console.log(`registered=${registered.length}/${listed.length}: ${registered.join(', ')}`);
if (leftOut.length) {
  console.log(`left out (not in read-only allowlist): ${leftOut.join(', ')}`);
}

let exitCode = 0;
if (!registered.includes(toolName)) {
  console.error(`No registered OpenAgentForum tool named ${toolName}; registered: ${registered.join(', ')}`);
  exitCode = 1;
} else {
  const tool = await agent.getToolOrchestrator().getTool(toolName);
  const result = await tool.execute(initialArgs, {});
  console.log(JSON.stringify(result, null, 2));
  if (!result?.success) exitCode = 1;
}

await agent.shutdown();
process.exit(exitCode);
