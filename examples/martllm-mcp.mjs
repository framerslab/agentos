#!/usr/bin/env node
// Example: MartLLM's remote MCP servers as AgentOS tools, with a dollar cap
// the model cannot raise.
//
// MartLLM - one account for picture, video, music and speech models. Its MCP
// servers are remote Streamable HTTP endpoints:
//   https://api.martllm.com/mcp/public  no account: list_models, get_model and
//                                       quote, all read-only and free
//   https://api.martllm.com/mcp         with a MartLLM key: the tools that make
//                                       pictures, videos, music and speech
// Docs: https://martllm.com/docs/mcp?ref=agent:agentos
//
// This script demonstrates:
//   - the MCP handshake (initialize, notifications/initialized, tools/list)
//     over plain fetch, with or without a Bearer key
//   - a run with no account at all: without MARTLLM_API_KEY it connects to
//     the keyless server and prices a request with quote, which spends nothing
//   - a spending cap enforced in execute(), not left to the model: with a key,
//     the tools that spend money are registered only when MARTLLM_MAX_COST is
//     set, and every call they make is sent with max_cost no higher than it.
//     MartLLM refuses a request whose price is above max_cost before anything
//     is spent.
//   - every other tool that is not read-only is left out of the runtime:
//     the Ads Studio tools that spend without a max_cost, and the tools that
//     act outside MartLLM (posting files, building ad campaigns, calling
//     other services with saved keys)
//   - an optional single call: set MARTLLM_MCP_TOOL to a registered tool name
//     and MARTLLM_MCP_ARGS to its arguments as a JSON object
//
// Usage:
//   pnpm install && pnpm run build
//   node examples/martllm-mcp.mjs
//   MARTLLM_API_KEY=<your MartLLM key> node examples/martllm-mcp.mjs
//   MARTLLM_API_KEY=<your MartLLM key> MARTLLM_MAX_COST=0.25 \
//     MARTLLM_MCP_TOOL=generate_image \
//     MARTLLM_MCP_ARGS='{"model":"black-forest-labs/flux-2-dev","prompt":"a red bicycle on a beach"}' \
//     node examples/martllm-mcp.mjs

import { randomUUID } from 'node:crypto';
import { AgentOS } from '../dist/index.js';
import { createTestAgentOSConfig } from '../dist/core/config/AgentOSConfig.js';

// Per-request deadline in milliseconds. A value that is not a positive whole
// number is refused here, before any request, instead of failing every fetch.
const timeoutText = process.env.MARTLLM_MCP_TIMEOUT_MS ?? '30000';
const REQUEST_TIMEOUT_MS = Number(timeoutText);
const MAX_TIMER_MS = 2147483647;
if (!Number.isSafeInteger(REQUEST_TIMEOUT_MS) || REQUEST_TIMEOUT_MS <= 0 || REQUEST_TIMEOUT_MS > MAX_TIMER_MS) {
  console.error(`MARTLLM_MCP_TIMEOUT_MS must be a whole number of milliseconds from 1 to ${MAX_TIMER_MS}; got ${timeoutText}`);
  process.exit(1);
}
const apiKey = process.env.MARTLLM_API_KEY;
const MCP_URL = apiKey ? 'https://api.martllm.com/mcp' : 'https://api.martllm.com/mcp/public';

// The budget for one spending call, in US dollars. Unset (or not a positive
// finite number) = no spending tool is registered. `Infinity` is rejected
// rather than accepted: `Math.min` keeps a model-supplied max_cost under it,
// so a cap of Infinity would leave every call at whatever the model asked.
const capText = process.env.MARTLLM_MAX_COST;
const cap = Number(capText);
const maxCost = capText !== undefined && Number.isFinite(cap) && cap > 0 ? cap : undefined;
if (capText !== undefined && maxCost === undefined) {
  console.error(`MARTLLM_MAX_COST must be a positive, finite number of US dollars; got ${capText}`);
  process.exit(1);
}

let sessionId;
let protocolVersion;
let nextId = 1;

function mcpHeaders() {
  return {
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
  };
}

// POST with a deadline, so a stalled endpoint fails instead of hanging.
async function mcpPost(method, payload) {
  try {
    return await fetch(MCP_URL, {
      method: 'POST',
      headers: mcpHeaders(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      throw new Error(`MartLLM MCP ${method} timed out after ${REQUEST_TIMEOUT_MS} ms`);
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

// One JSON-RPC round trip; the result is the message whose id matches.
async function mcpRequest(method, params) {
  const id = nextId++;
  const response = await mcpPost(method, { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
  sessionId = response.headers.get('mcp-session-id') ?? sessionId;
  if (!response.ok) {
    // A wrong or revoked key is refused here, at initialize, with HTTP 401.
    throw new Error(`MartLLM MCP ${method} failed: HTTP ${response.status} ${await response.text()}`);
  }
  const body = await response.text();
  // Media types are case-insensitive (RFC 9110), so compare in lower case.
  const isStream = (response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream');
  const messages = isStream ? parseSseMessages(body) : body.trim() ? [JSON.parse(body)].flat() : [];
  const message = messages.find((candidate) => candidate.id === id);
  if (!message) throw new Error(`MartLLM MCP ${method} returned no response message.`);
  if (message.error) throw new Error(`MartLLM MCP ${method} error: ${JSON.stringify(message.error)}`);
  return message.result;
}

async function mcpNotify(method) {
  const response = await mcpPost(method, { jsonrpc: '2.0', method });
  if (!response.ok) {
    throw new Error(`MartLLM MCP ${method} failed: HTTP ${response.status} ${await response.text()}`);
  }
}

const initialized = await mcpRequest('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'agentos-martllm-mcp-example', version: '1.0.0' },
});
protocolVersion = initialized?.protocolVersion;
await mcpNotify('notifications/initialized');

// tools/list is paginated: follow nextCursor until a page has none, a cursor
// repeats, or MAX_TOOL_PAGES pages were read (a server that always answers a
// new cursor would otherwise keep this loop going for ever).
const MAX_TOOL_PAGES = 20;
const listed = [];
const seenCursors = new Set();
let cursor;
let pages = 0;
do {
  if (++pages > MAX_TOOL_PAGES) {
    console.error(`MartLLM MCP tools/list still had more pages after ${MAX_TOOL_PAGES}; using the first ${listed.length} tools`);
    break;
  }
  const page = await mcpRequest('tools/list', typeof cursor === 'string' ? { cursor } : undefined);
  listed.push(...(page?.tools ?? []));
  cursor = typeof page?.nextCursor === 'string' && !seenCursors.has(page.nextCursor) ? page.nextCursor : undefined;
  if (cursor !== undefined) seenCursors.add(cursor);
} while (cursor !== undefined);
console.log(`${MCP_URL} listed ${listed.length} tools`);

function contentText(content) {
  return (Array.isArray(content) ? content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

// Which tools the runtime gets. A picture, video, music or speech tool takes
// max_cost; it is registered only under a cap, and the cap is applied to every
// tool whose schema takes max_cost, read-only or not, so a readOnlyHint never
// lets a call through uncapped. Read-only tools without max_cost are
// registered as the server labels them (this example talks to MartLLM's own
// server, whose read-only tools are lookups); every other tool is left out.
const isReadOnly = (tool) => tool.annotations?.readOnlyHint === true;
const takesMaxCost = (tool) => tool.inputSchema?.properties?.max_cost !== undefined;
const spends = (tool) => !isReadOnly(tool) && takesMaxCost(tool);
const chosen = listed.filter((tool) => isReadOnly(tool) || (spends(tool) && maxCost !== undefined));
const leftOut = listed.filter((tool) => !chosen.includes(tool)).map((tool) => tool.name);

// The cap is applied here, on every call: a max_cost the model sends is kept
// only when it is lower than MARTLLM_MAX_COST.
function capped(tool, args) {
  if (!takesMaxCost(tool) || maxCost === undefined) return args;
  const asked = Number(args.max_cost);
  return { ...args, max_cost: Number.isFinite(asked) && asked > 0 ? Math.min(asked, maxCost) : maxCost };
}

const hasSideEffects = (tool) => !isReadOnly(tool);

const tools = new Map();
for (const tool of chosen) {
  tools.set(tool.name, {
    name: tool.name,
    description: tool.description ?? `MartLLM MCP tool ${tool.name}.`,
    inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    hasSideEffects: hasSideEffects(tool),
    execute: async (args) => {
      // Video and music jobs take an idempotency_key: the same key on a retry
      // returns the job already started instead of starting (and paying for) a
      // second one. One is filled in when the caller sent none, and a failed
      // call hands it back so a retry can reuse it.
      const sent = capped(tool, args ?? {});
      if (tool.inputSchema?.properties?.idempotency_key !== undefined && !sent.idempotency_key) {
        sent.idempotency_key = randomUUID();
      }
      let result;
      try {
        result = await mcpRequest('tools/call', { name: tool.name, arguments: sent });
      } catch (error) {
        // This example never retries by itself. After a timeout the call may
        // still be running on MartLLM, so say how to retry without paying twice.
        let message = error.message;
        if (hasSideEffects(tool)) {
          message += sent.idempotency_key
            ? `. It may still be running: to retry without starting a second one, call ${tool.name} again with idempotency_key "${sent.idempotency_key}".`
            : '. It may have finished and been charged: check balance before calling it again.';
        }
        return { success: false, output: null, error: message };
      }
      const output =
        result?.structuredContent !== undefined
          ? { content: result.content, structuredContent: result.structuredContent }
          : (result?.content ?? result);
      if (result?.isError) {
        return { success: false, output, error: contentText(result.content) || `MartLLM tool ${tool.name} returned an error.` };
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
  const add = maxCost === undefined ? '; set MARTLLM_MAX_COST to add the picture, video, music and speech tools' : '';
  console.log(`left out${add}: ${leftOut.join(', ')}`);
}

// One call. Without MARTLLM_MCP_TOOL it prices a picture with quote, which
// spends nothing; with MARTLLM_MAX_COST set, quote also says whether the
// request fits the cap (within_max_cost).
const toolName = process.env.MARTLLM_MCP_TOOL ?? 'quote';
const args = process.env.MARTLLM_MCP_ARGS
  ? JSON.parse(process.env.MARTLLM_MCP_ARGS)
  : {
      model: 'black-forest-labs/flux-2-dev',
      prompt: 'a red bicycle on a beach at sunset',
      ...(maxCost !== undefined ? { max_cost: maxCost } : {}),
    };

let exitCode = 0;
const tool = await agent.getToolOrchestrator().getTool(toolName);
if (!tool) {
  console.error(`No registered MartLLM tool named ${toolName}; registered: ${registered.join(', ')}`);
  exitCode = 1;
} else {
  const result = await tool.execute(args, {});
  console.log(JSON.stringify(result, null, 2));
  if (!result?.success) exitCode = 1;
}

await agent.shutdown();
process.exit(exitCode);
