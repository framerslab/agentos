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

const FLOO_MCP_URL = process.env.FLOO_MCP_URL ?? 'https://api.getfloo.com/mcp';

const apiKey = process.env.FLOO_KEY;
if (!apiKey) {
  console.log('Set FLOO_KEY to run this example. Get a key from your Floo account; see https://getfloo.com/docs/guides/mcp.');
  process.exit(0);
}

let sessionId;
let nextId = 1;

// One JSON-RPC round trip. A Streamable HTTP server answers with either a
// plain JSON body or a text/event-stream whose data: lines carry the JSON-RPC
// messages; the result is the message whose id matches the request's.
async function mcpRequest(method, params) {
  const id = nextId++;
  const response = await fetch(FLOO_MCP_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
  });
  sessionId = response.headers.get('mcp-session-id') ?? sessionId;
  if (!response.ok) {
    throw new Error(`Floo MCP ${method} failed: HTTP ${response.status} ${await response.text()}`);
  }
  const body = await response.text();
  const messages = body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  if (messages.length === 0 && body.trim()) messages.push(JSON.parse(body));
  const message = messages.find((candidate) => candidate.id === id) ?? messages[0];
  if (!message) throw new Error(`Floo MCP ${method} returned no response message.`);
  if (message.error) throw new Error(`Floo MCP ${method} error: ${JSON.stringify(message.error)}`);
  return message.result;
}

async function mcpNotify(method) {
  await fetch(FLOO_MCP_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', method }),
  });
}

await mcpRequest('initialize', {
  protocolVersion: '2025-03-26',
  capabilities: {},
  clientInfo: { name: 'agentos-floo-mcp-example', version: '1.0.0' },
});
await mcpNotify('notifications/initialized');

const { tools: flooTools } = await mcpRequest('tools/list');
console.log(`Floo MCP server listed ${flooTools.length} tools: ${flooTools.map((tool) => tool.name).join(', ')}`);

// Register every listed tool with the runtime. execute() forwards the call
// and returns the MCP content blocks as the tool output.
const tools = {};
for (const tool of flooTools) {
  tools[tool.name] = {
    description: tool.description ?? `Floo MCP tool ${tool.name}.`,
    inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    execute: async (args) => {
      const result = await mcpRequest('tools/call', { name: tool.name, arguments: args ?? {} });
      return { success: !result?.isError, output: result?.content ?? result };
    },
  };
}

const agent = new AgentOS();
await agent.initialize(await createTestAgentOSConfig({ tools }));

const registered = [];
for (const tool of flooTools) {
  if (await agent.getToolOrchestrator().getTool(tool.name)) registered.push(tool.name);
}
console.log(`registered=${registered.length}/${flooTools.length} Floo tools on the AgentOS runtime`);

const toolName = process.env.FLOO_MCP_TOOL;
if (toolName) {
  const tool = await agent.getToolOrchestrator().getTool(toolName);
  if (!tool) {
    console.error(`No Floo tool named ${toolName}; listed tools: ${flooTools.map((candidate) => candidate.name).join(', ')}`);
    await agent.shutdown();
    process.exit(1);
  }
  const args = process.env.FLOO_MCP_ARGS ? JSON.parse(process.env.FLOO_MCP_ARGS) : {};
  console.log(JSON.stringify(await tool.execute(args, {}), null, 2));
}

await agent.shutdown();
process.exit(0);
