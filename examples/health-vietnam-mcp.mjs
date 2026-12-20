#!/usr/bin/env node
// Example: wiring Health Vietnam's zero-auth remote MCP server into an AgentOS runtime as tools.
//
// Health Vietnam (https://github.com/healthvietnam/healthvietnam.com) provides a
// public, zero-auth Streamable HTTP MCP server (https://healthvietnam.com/mcp)
// exposing 12 read-only tools for evidence-based medical guide search across
// 8 live languages, ICD-10/ATC hub lookups, knowledge graphs, and 41 validated
// clinical/nutrition calculators (WHO Asia-Pacific BMI/TDEE, CKD-EPI 2021 eGFR,
// FIB-4, ADAG HbA1c, lipids, HOMA-IR).
//
// This script demonstrates:
//   - the MCP handshake (initialize, notifications/initialized, tools/list)
//     over plain fetch with no API key or OAuth setup required
//   - registering each listed read-only tool on an AgentOS runtime via
//     createTestAgentOSConfig({ tools }) with execute() forwarding to tools/call
//   - an optional single read-only call via HEALTH_VIETNAM_TOOL and
//     HEALTH_VIETNAM_ARGS (never send PHI/PII; outputs are non-diagnostic)
//
// Usage:
//   pnpm install && pnpm run build
//   node examples/health-vietnam-mcp.mjs
//   HEALTH_VIETNAM_TOOL=calculate_health_metric \
//     HEALTH_VIETNAM_ARGS='{"tool":"bmi","inputs":{"sex":"male","age":35,"heightCm":170,"weightKg":68}}' \
//     node examples/health-vietnam-mcp.mjs

import { AgentOS } from '../dist/index.js';
import { createTestAgentOSConfig } from '../dist/core/config/AgentOSConfig.js';

const DEFAULT_HEALTH_VIETNAM_MCP_URL = 'https://healthvietnam.com/mcp';
const REQUEST_TIMEOUT_MS = Number(process.env.HEALTH_VIETNAM_MCP_TIMEOUT_MS ?? 30000);

const endpoint = new URL(process.env.HEALTH_VIETNAM_MCP_URL ?? DEFAULT_HEALTH_VIETNAM_MCP_URL);
if (
  endpoint.protocol !== 'https:' ||
  !(endpoint.hostname === 'healthvietnam.com' || endpoint.hostname.endsWith('.healthvietnam.com'))
) {
  console.error(`HEALTH_VIETNAM_MCP_URL must be an https URL on healthvietnam.com; got ${endpoint.href}`);
  process.exit(1);
}
const HEALTH_VIETNAM_MCP_URL = endpoint.href;

let sessionId;
let protocolVersion;
let nextId = 1;

function mcpHeaders() {
  return {
    'User-Agent': 'agentos-health-vietnam-example/1.0',
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
  };
}

async function mcpPost(method, payload) {
  try {
    return await fetch(HEALTH_VIETNAM_MCP_URL, {
      method: 'POST',
      headers: mcpHeaders(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      throw new Error(`Health Vietnam MCP ${method} timed out after ${REQUEST_TIMEOUT_MS} ms`);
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
  const response = await mcpPost(method, { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
  sessionId = response.headers.get('mcp-session-id') ?? sessionId;
  if (!response.ok) {
    throw new Error(`Health Vietnam MCP ${method} failed: HTTP ${response.status} ${await response.text()}`);
  }
  const body = await response.text();
  const isStream = (response.headers.get('content-type') ?? '').includes('text/event-stream');
  const messages = isStream ? parseSseMessages(body) : body.trim() ? [JSON.parse(body)].flat() : [];
  const message = messages.find((candidate) => candidate.id === id);
  if (!message) throw new Error(`Health Vietnam MCP ${method} returned no response message.`);
  if (message.error) throw new Error(`Health Vietnam MCP ${method} error: ${JSON.stringify(message.error)}`);
  return message.result;
}

async function mcpNotify(method) {
  const response = await mcpPost(method, { jsonrpc: '2.0', method });
  if (!response.ok) {
    throw new Error(`Health Vietnam MCP ${method} failed: HTTP ${response.status} ${await response.text()}`);
  }
}

const initialized = await mcpRequest('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'agentos-health-vietnam-example', version: '1.0.0' },
});
protocolVersion = initialized?.protocolVersion;
await mcpNotify('notifications/initialized');

const remoteTools = [];
const seenCursors = new Set();
let cursor;
do {
  const page = await mcpRequest('tools/list', typeof cursor === 'string' ? { cursor } : undefined);
  remoteTools.push(...(page?.tools ?? []));
  cursor = typeof page?.nextCursor === 'string' && !seenCursors.has(page.nextCursor) ? page.nextCursor : undefined;
  if (cursor !== undefined) seenCursors.add(cursor);
} while (cursor !== undefined);
console.log(`Health Vietnam MCP server listed ${remoteTools.length} tools: ${remoteTools.map((tool) => tool.name).join(', ')}`);

function contentText(content) {
  return (Array.isArray(content) ? content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

const tools = new Map();
for (const tool of remoteTools) {
  tools.set(tool.name, {
    name: tool.name,
    description: tool.description ?? `Health Vietnam MCP tool ${tool.name}.`,
    inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    hasSideEffects: tool.annotations?.readOnlyHint !== true,
    execute: async (args) => {
      const result = await mcpRequest('tools/call', { name: tool.name, arguments: args ?? {} });
      const output =
        result?.structuredContent !== undefined
          ? { content: result.content, structuredContent: result.structuredContent }
          : (result?.content ?? result);
      if (result?.isError) {
        return { success: false, output, error: contentText(result.content) || `Health Vietnam tool ${tool.name} returned an error.` };
      }
      return { success: true, output };
    },
  });
}

const agent = new AgentOS();
await agent.initialize(await createTestAgentOSConfig({ tools }));

const registered = [];
for (const tool of remoteTools) {
  if (await agent.getToolOrchestrator().getTool(tool.name)) registered.push(tool.name);
}
console.log(`registered=${registered.length}/${remoteTools.length} Health Vietnam tools on the AgentOS runtime`);

let exitCode = 0;
const toolName = process.env.HEALTH_VIETNAM_TOOL;
if (toolName) {
  const tool = await agent.getToolOrchestrator().getTool(toolName);
  if (!tool) {
    console.error(`No Health Vietnam tool named ${toolName}; listed tools: ${remoteTools.map((candidate) => candidate.name).join(', ')}`);
    exitCode = 1;
  } else {
    const args = process.env.HEALTH_VIETNAM_ARGS ? JSON.parse(process.env.HEALTH_VIETNAM_ARGS) : {};
    const result = await tool.execute(args, {});
    console.log(JSON.stringify(result, null, 2));
    if (!result?.success) exitCode = 1;
  }
}

await agent.shutdown();
process.exit(exitCode);
