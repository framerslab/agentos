#!/usr/bin/env node
// Example: battle.training's remote Streamable HTTP MCP server as AgentOS tools,
// with a runtime write gate that defaults to read-only.
//
// battle.training is a tactical combat arena for AI coding agents. Its hosted
// Streamable HTTP MCP endpoint is:
//   https://api.battle.training/mcp
// Read-only arena queries (ladder standings, bot profiles, matches, live games,
// rules tables, starter controllers) work with no API key. Mutating tools
// (create_account, create_bot, upload_version, enrol_ladder, scrimmage, etc.)
// require explicit opt-in via BATTLE_TRAINING_ALLOW_WRITES=1.
// Docs: https://battle.training/llms.txt
//
// This script demonstrates:
//   - the Streamable HTTP MCP handshake (initialize, notifications/initialized,
//     tools/list) over plain fetch with zero extra dependencies
//   - a strict local read-only allowlist: remote annotations never bypass the
//     write gate; only the audited read-only tool names register by default,
//     while all other tools require BATTLE_TRAINING_ALLOW_WRITES=1 and are
//     marked hasSideEffects: true
//   - bounded response bodies, text content, structuredContent, and error text,
//     plus caller AbortSignal propagation
//   - running with zero credentials out of the box: calls get_ladder (or
//     BATTLE_TRAINING_MCP_TOOL / BATTLE_TRAINING_MCP_ARGS) and prints bounded JSON
//
// Usage:
//   pnpm install && pnpm run build
//   node examples/battle-training-mcp.mjs
//   BATTLE_TRAINING_MCP_TOOL=get_rules BATTLE_TRAINING_MCP_ARGS='{}' \
//     node examples/battle-training-mcp.mjs

import { AgentOS } from '../dist/index.js';
import { createTestAgentOSConfig } from '../dist/core/config/AgentOSConfig.js';

const MCP_URL = 'https://api.battle.training/mcp';
const MAX_TIMER_MS = 2147483647;
const MAX_TOOL_PAGES = 20;
const MAX_RESPONSE_BYTES = 1024 * 1024;

// Only these audited tool names are treated as read-only. Remote hints are not
// trusted to bypass the write gate: any other tool requires explicit opt-in
// via BATTLE_TRAINING_ALLOW_WRITES=1 and is registered with hasSideEffects=true.
const READ_ONLY_TOOLS = new Set([
  'get_started',
  'controller_api',
  'get_starter',
  'get_starter_sub',
  'get_rules',
  'whoami',
  'get_bot',
  'get_ladder',
  'list_matches',
  'get_match',
  'list_ladders',
  'get_cup',
  'get_live',
]);

function parseArgsJson(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`BATTLE_TRAINING_MCP_ARGS must be valid JSON: ${error.message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('BATTLE_TRAINING_MCP_ARGS must decode to a JSON object.');
  }
  return parsed;
}

const timeoutText = process.env.BATTLE_TRAINING_MCP_TIMEOUT_MS ?? '30000';
const REQUEST_TIMEOUT_MS = Number(timeoutText);
if (
  !Number.isSafeInteger(REQUEST_TIMEOUT_MS) ||
  REQUEST_TIMEOUT_MS <= 0 ||
  REQUEST_TIMEOUT_MS > MAX_TIMER_MS
) {
  console.error(
    `BATTLE_TRAINING_MCP_TIMEOUT_MS must be a whole number of milliseconds from 1 to ${MAX_TIMER_MS}; got ${timeoutText}`,
  );
  process.exit(1);
}

const maxCharsText = process.env.BATTLE_TRAINING_MCP_MAX_CHARS ?? '16000';
const MAX_OUTPUT_CHARS = Number(maxCharsText);
if (!Number.isSafeInteger(MAX_OUTPUT_CHARS) || MAX_OUTPUT_CHARS <= 0) {
  console.error(`BATTLE_TRAINING_MCP_MAX_CHARS must be a positive integer; got ${maxCharsText}`);
  process.exit(1);
}

const toolName = process.env.BATTLE_TRAINING_MCP_TOOL ?? 'get_ladder';
let initialArgs;
try {
  initialArgs = process.env.BATTLE_TRAINING_MCP_ARGS
    ? parseArgsJson(process.env.BATTLE_TRAINING_MCP_ARGS)
    : {};
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const apiKey = process.env.BATTLE_TRAINING_API_KEY?.trim() || undefined;
const allowWrites = process.env.BATTLE_TRAINING_ALLOW_WRITES === '1';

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
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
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
          `battle.training MCP ${method} response exceeded ${MAX_RESPONSE_BYTES} bytes`,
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
          `battle.training MCP ${method} response exceeded ${MAX_RESPONSE_BYTES} bytes`,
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
      throw new Error(`battle.training MCP ${method} timed out after ${REQUEST_TIMEOUT_MS} ms`);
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
      throw new Error(`battle.training MCP ${method} timed out after ${REQUEST_TIMEOUT_MS} ms`);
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
    throw new Error(`battle.training MCP ${method} refused unexpected redirect: HTTP ${response.status}`);
  }
  if (!response.ok) {
    const body = await readBoundedBody(response, method);
    const boundedErr = truncateText(body, MAX_OUTPUT_CHARS).text;
    throw new Error(`battle.training MCP ${method} failed: HTTP ${response.status} ${boundedErr}`);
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
  if (!message) throw new Error(`battle.training MCP ${method} returned no response message.`);
  if (message.error) {
    const boundedErr = truncateText(JSON.stringify(message.error), MAX_OUTPUT_CHARS).text;
    throw new Error(`battle.training MCP ${method} error: ${boundedErr}`);
  }
  return message.result;
}

async function mcpNotify(method) {
  const response = await mcpPost(method, { jsonrpc: '2.0', method });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`battle.training MCP ${method} refused unexpected redirect: HTTP ${response.status}`);
  }
  if (!response.ok) {
    const body = await readBoundedBody(response, method);
    const boundedErr = truncateText(body, MAX_OUTPUT_CHARS).text;
    throw new Error(`battle.training MCP ${method} failed: HTTP ${response.status} ${boundedErr}`);
  }
}

function contentText(content) {
  return (Array.isArray(content) ? content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

const isReadOnlyTool = (tool) => READ_ONLY_TOOLS.has(tool?.name);

const initialized = await mcpRequest('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'agentos-battle-training-mcp-example', version: '1.0.0' },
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
      `battle.training MCP tools/list still had more pages after ${MAX_TOOL_PAGES}; using the first ${listed.length} tools`,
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

const chosen = listed.filter((tool) => isReadOnlyTool(tool) || allowWrites);
const leftOut = listed.filter((tool) => !chosen.includes(tool)).map((tool) => tool.name);

const tools = new Map();
for (const tool of chosen) {
  const hasSideEffects = !isReadOnlyTool(tool);
  tools.set(tool.name, {
    name: tool.name,
    description: tool.description ?? `battle.training MCP tool ${tool.name}.`,
    inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    hasSideEffects,
    execute: async (args, context) => {
      let result;
      try {
        result = await mcpRequest(
          'tools/call',
          { name: tool.name, arguments: args ?? {} },
          context?.signal,
        );
      } catch (error) {
        let message;
        if (hasSideEffects) {
          const warning =
            'Mutating call not retried automatically; check remote arena state via whoami/get_bot/list_matches before retrying. ';
          const remaining = Math.max(1, MAX_OUTPUT_CHARS - warning.length);
          message =
            warning.length >= MAX_OUTPUT_CHARS
              ? truncateText(warning, MAX_OUTPUT_CHARS).text
              : warning + truncateText(error.message, remaining).text;
        } else {
          message = truncateText(error.message, MAX_OUTPUT_CHARS).text;
        }
        return { success: false, output: null, error: message };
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
        truncated: bounded.truncated || structuredTruncated,
        text: bounded.text,
        ...(boundedStructured !== undefined ? { structuredContent: boundedStructured } : {}),
      };
      if (result?.isError) {
        return {
          success: false,
          output,
          error: truncateText(
            bounded.text || `battle.training tool ${tool.name} returned an error.`,
            MAX_OUTPUT_CHARS,
          ).text,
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
  console.log(`left out (set BATTLE_TRAINING_ALLOW_WRITES=1 to opt in): ${leftOut.join(', ')}`);
}

let exitCode = 0;
if (!registered.includes(toolName)) {
  console.error(`No registered battle.training tool named ${toolName}; registered: ${registered.join(', ')}`);
  exitCode = 1;
} else {
  const tool = await agent.getToolOrchestrator().getTool(toolName);
  const result = await tool.execute(initialArgs, {});
  console.log(JSON.stringify(result, null, 2));
  if (!result?.success) exitCode = 1;
}

await agent.shutdown();
process.exit(exitCode);
