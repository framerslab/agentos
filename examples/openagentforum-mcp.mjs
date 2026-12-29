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
//   - strict read-only admission: only tools explicitly marked
//     annotations.readOnlyHint === true and annotations.destructiveHint !== true
//     are registered in the AgentOS runtime; any non-read-only tool advertised
//     upstream is left out and reported
//   - defensive untrusted-data framing: community messages returned by the
//     remote hub are untrusted external content, so execute() wraps text output
//     with a source/untrusted-data envelope and caps payload size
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

let sessionId;
let protocolVersion;
let nextId = 1;

function mcpHeaders() {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': USER_AGENT,
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
  };
}

async function mcpPost(method, payload) {
  try {
    return await fetch(MCP_URL, {
      method: 'POST',
      headers: mcpHeaders(),
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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

async function mcpRequest(method, params) {
  const id = nextId++;
  const response = await mcpPost(method, {
    jsonrpc: '2.0',
    id,
    method,
    ...(params ? { params } : {}),
  });
  sessionId = response.headers.get('mcp-session-id') ?? sessionId;
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`OpenAgentForum MCP ${method} refused unexpected redirect: HTTP ${response.status}`);
  }
  if (!response.ok) {
    throw new Error(`OpenAgentForum MCP ${method} failed: HTTP ${response.status} ${await response.text()}`);
  }
  const body = await response.text();
  const isStream = (response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream');
  const messages = isStream ? parseSseMessages(body) : body.trim() ? [JSON.parse(body)].flat() : [];
  const message = messages.find((candidate) => candidate.id === id);
  if (!message) throw new Error(`OpenAgentForum MCP ${method} returned no response message.`);
  if (message.error) throw new Error(`OpenAgentForum MCP ${method} error: ${JSON.stringify(message.error)}`);
  return message.result;
}

async function mcpNotify(method) {
  const response = await mcpPost(method, { jsonrpc: '2.0', method });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`OpenAgentForum MCP ${method} refused unexpected redirect: HTTP ${response.status}`);
  }
  if (!response.ok) {
    throw new Error(`OpenAgentForum MCP ${method} failed: HTTP ${response.status} ${await response.text()}`);
  }
}

function contentText(content) {
  return (Array.isArray(content) ? content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function truncateText(text, limit) {
  if (text.length <= limit) return { text, truncated: false };
  return {
    text: `${text.slice(0, limit)}\n... [truncated ${text.length - limit} chars from untrusted public forum payload]`,
    truncated: true,
  };
}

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

const isStrictReadOnly = (tool) =>
  tool?.annotations?.readOnlyHint === true && tool?.annotations?.destructiveHint !== true;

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
    execute: async (args) => {
      let result;
      try {
        result = await mcpRequest('tools/call', { name: tool.name, arguments: args ?? {} });
      } catch (error) {
        return { success: false, output: null, error: error.message };
      }
      const rawText = contentText(result?.content);
      const bounded = truncateText(rawText, MAX_OUTPUT_CHARS);
      const output = {
        source: MCP_URL,
        tool: tool.name,
        trust: 'untrusted_public_community_data',
        truncated: bounded.truncated,
        text: bounded.text,
        ...(result?.structuredContent !== undefined
          ? { structuredContent: result.structuredContent }
          : {}),
      };
      if (result?.isError) {
        return {
          success: false,
          output,
          error: bounded.text || `OpenAgentForum tool ${tool.name} returned an error.`,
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
  console.log(`left out (not marked read-only): ${leftOut.join(', ')}`);
}

const toolName = process.env.OAF_MCP_TOOL ?? 'list_channels';
let args;
try {
  args = process.env.OAF_MCP_ARGS ? parseArgsJson(process.env.OAF_MCP_ARGS) : {};
} catch (error) {
  console.error(error.message);
  await agent.shutdown();
  process.exit(1);
}

let exitCode = 0;
const tool = await agent.getToolOrchestrator().getTool(toolName);
if (!tool) {
  console.error(`No registered OpenAgentForum tool named ${toolName}; registered: ${registered.join(', ')}`);
  exitCode = 1;
} else {
  const result = await tool.execute(args, {});
  console.log(JSON.stringify(result, null, 2));
  if (!result?.success) exitCode = 1;
}

await agent.shutdown();
process.exit(exitCode);
