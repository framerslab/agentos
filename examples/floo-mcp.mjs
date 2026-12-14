#!/usr/bin/env node
// Example: wiring Floo's remote MCP server into an AgentOS runtime as tools.
//
// Floo - build and run production web apps with your agent: hosting, Postgres,
// auth, scheduled jobs and storage, managed through MCP. Its MCP server is a
// remote Streamable HTTP endpoint (https://api.getfloo.com/mcp) with 40 tools
// for creating, deploying and operating apps on Floo.
// Docs: https://getfloo.com/docs/guides/mcp
//
// This script demonstrates:
//   - the MCP handshake (initialize, notifications/initialized, tools/list)
//     over plain fetch, with the key read from FLOO_KEY as a Bearer token
//   - each tool Floo lists registered as a runtime-configured AgentOS tool
//     through createTestAgentOSConfig({ tools }), the pattern from
//     examples/agentos-config-tools.mjs, with execute() forwarding to the
//     server's tools/call
//   - an optional single call: set FLOO_MCP_TOOL to a listed tool name and
//     FLOO_MCP_ARGS to its arguments as a JSON object
//
// Usage:
//   pnpm install && pnpm run build
//   FLOO_KEY=<your Floo API key> node examples/floo-mcp.mjs
//   FLOO_KEY=<your Floo API key> FLOO_MCP_TOOL=<tool name> FLOO_MCP_ARGS='{}' node examples/floo-mcp.mjs

import { AgentOS } from '../dist/index.js';
import { createTestAgentOSConfig } from '../dist/core/config/AgentOSConfig.js';

const DEFAULT_FLOO_MCP_URL = 'https://api.getfloo.com/mcp';
const REQUEST_TIMEOUT_MS = Number(process.env.FLOO_MCP_TIMEOUT_MS ?? 30000);

const apiKey = process.env.FLOO_KEY;
if (!apiKey) {
  console.log('Set FLOO_KEY to run this example. Get a key from your Floo account; see https://getfloo.com/docs/guides/mcp.');
  process.exit(0);
}

// The Bearer key goes only to Floo over HTTPS: FLOO_MCP_URL may point at
// another Floo endpoint, never at an arbitrary host.
const endpoint = new URL(process.env.FLOO_MCP_URL ?? DEFAULT_FLOO_MCP_URL);
if (endpoint.protocol !== 'https:' || !(endpoint.hostname === 'getfloo.com' || endpoint.hostname.endsWith('.getfloo.com'))) {
  console.error(`FLOO_MCP_URL must be an https URL on getfloo.com; got ${endpoint.href}`);
  process.exit(1);
}
const FLOO_MCP_URL = endpoint.href;

let sessionId;
let protocolVersion;
let nextId = 1;

function mcpHeaders() {
  return {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
  };
}

// POST with a deadline, so a stalled endpoint fails instead of hanging.
async function mcpPost(method, payload) {
  try {
    return await fetch(FLOO_MCP_URL, {
      method: 'POST',
      headers: mcpHeaders(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      throw new Error(`Floo MCP ${method} timed out after ${REQUEST_TIMEOUT_MS} ms`);
    }
    throw error;
  }
}

// The JSON-RPC messages in a text/event-stream body: the data: lines of one
// event are joined with newlines and parsed together. An event-stream line
// may end in CRLF, LF or a lone CR, so every line end becomes LF first.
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

// One JSON-RPC round trip. A Streamable HTTP server answers with either a
// plain JSON body or a text/event-stream carrying the JSON-RPC messages; the
// result is the message whose id matches the request's.
async function mcpRequest(method, params) {
  const id = nextId++;
  const response = await mcpPost(method, { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
  sessionId = response.headers.get('mcp-session-id') ?? sessionId;
  if (!response.ok) {
    throw new Error(`Floo MCP ${method} failed: HTTP ${response.status} ${await response.text()}`);
  }
  const body = await response.text();
  const isStream = (response.headers.get('content-type') ?? '').includes('text/event-stream');
  const messages = isStream ? parseSseMessages(body) : body.trim() ? [JSON.parse(body)].flat() : [];
  const message = messages.find((candidate) => candidate.id === id);
  if (!message) throw new Error(`Floo MCP ${method} returned no response message.`);
  if (message.error) throw new Error(`Floo MCP ${method} error: ${JSON.stringify(message.error)}`);
  return message.result;
}

async function mcpNotify(method) {
  const response = await mcpPost(method, { jsonrpc: '2.0', method });
  if (!response.ok) {
    throw new Error(`Floo MCP ${method} failed: HTTP ${response.status} ${await response.text()}`);
  }
}

const initialized = await mcpRequest('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'agentos-floo-mcp-example', version: '1.0.0' },
});
protocolVersion = initialized?.protocolVersion;
await mcpNotify('notifications/initialized');

// tools/list is paginated: follow nextCursor until a page has none. An empty
// string is a valid cursor; a cursor seen before ends the loop.
const flooTools = [];
const seenCursors = new Set();
let cursor;
do {
  const page = await mcpRequest('tools/list', typeof cursor === 'string' ? { cursor } : undefined);
  flooTools.push(...(page?.tools ?? []));
  cursor = typeof page?.nextCursor === 'string' && !seenCursors.has(page.nextCursor) ? page.nextCursor : undefined;
  if (cursor !== undefined) seenCursors.add(cursor);
} while (cursor !== undefined);
console.log(`Floo MCP server listed ${flooTools.length} tools: ${flooTools.map((tool) => tool.name).join(', ')}`);

// The text of a tool result's content blocks, used as the error message of a
// result with isError set.
function contentText(content) {
  return (Array.isArray(content) ? content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

// Register every listed tool with the runtime. Each entry has execute() and
// inputSchema, so the adapter registers it as an external tool and keeps the
// schema. A tool Floo does not mark read-only counts as having side effects.
// execute() forwards the call and returns the content blocks, plus
// structuredContent when the server sends it.
const tools = new Map();
for (const tool of flooTools) {
  tools.set(tool.name, {
    name: tool.name,
    description: tool.description ?? `Floo MCP tool ${tool.name}.`,
    inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    hasSideEffects: tool.annotations?.readOnlyHint !== true,
    execute: async (args) => {
      const result = await mcpRequest('tools/call', { name: tool.name, arguments: args ?? {} });
      const output =
        result?.structuredContent !== undefined
          ? { content: result.content, structuredContent: result.structuredContent }
          : (result?.content ?? result);
      if (result?.isError) {
        return { success: false, output, error: contentText(result.content) || `Floo tool ${tool.name} returned an error.` };
      }
      return { success: true, output };
    },
  });
}

const agent = new AgentOS();
await agent.initialize(await createTestAgentOSConfig({ tools }));

const registered = [];
for (const tool of flooTools) {
  if (await agent.getToolOrchestrator().getTool(tool.name)) registered.push(tool.name);
}
console.log(`registered=${registered.length}/${flooTools.length} Floo tools on the AgentOS runtime`);

// An optional single call, run the way examples/agentos-config-tools.mjs runs
// its tool: the script fetches the registered tool and calls it. Only the tool
// named in FLOO_MCP_TOOL runs, with the arguments in FLOO_MCP_ARGS.
let exitCode = 0;
const toolName = process.env.FLOO_MCP_TOOL;
if (toolName) {
  const tool = await agent.getToolOrchestrator().getTool(toolName);
  if (!tool) {
    console.error(`No Floo tool named ${toolName}; listed tools: ${flooTools.map((candidate) => candidate.name).join(', ')}`);
    exitCode = 1;
  } else {
    const args = process.env.FLOO_MCP_ARGS ? JSON.parse(process.env.FLOO_MCP_ARGS) : {};
    const result = await tool.execute(args, {});
    console.log(JSON.stringify(result, null, 2));
    if (!result?.success) exitCode = 1;
  }
}

await agent.shutdown();
process.exit(exitCode);
