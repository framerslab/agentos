/**
 * Scripted model providers for the README claims test (scripts/readme-claims.test.mjs),
 * loaded with `node --import` before a README snippet runs.
 *
 * It replaces `globalThis.fetch`. The OpenAI (`/chat/completions`, `/embeddings`),
 * Anthropic (`/v1/messages`) and Gemini (`:generateContent`, `:streamGenerateContent`,
 * `:embedContent`, `:batchEmbedContents`) request formats, and model listings, are
 * answered here with a fixed reply, whole or as a server-sent event stream. Every other
 * request is refused with an error, so a snippet reaches no network.
 *
 * Environment:
 * - `READMECLAIMS_REPLY`: the text every model call answers with.
 * - `READMECLAIMS_LOG`: a file each request is appended to as one JSON line
 *   (`{ host, method, path, kind, model, stream }`; `kind` is `refused` for a request
 *   this file does not answer). The request body and headers are not written.
 */
import { appendFileSync } from 'node:fs';

const REPLY = process.env.READMECLAIMS_REPLY ?? 'Scripted reply from the README claims test.';
const LOG = process.env.READMECLAIMS_LOG;

function record(entry) {
  if (LOG) appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
}

function json(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function eventStream(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function vector(length, seed) {
  return Array.from({ length }, (_, i) => (((i + seed) % 11) - 5) / 10);
}

function openAiChat(body) {
  const model = body.model ?? 'gpt-4o';
  const usage = { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 };
  if (body.stream) {
    const base = { id: 'chatcmpl-readme-claims', object: 'chat.completion.chunk', created: 0, model };
    const chunks = [
      { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: REPLY }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
    ];
    return eventStream([...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), 'data: [DONE]\n\n']);
  }
  return json({
    id: 'chatcmpl-readme-claims',
    object: 'chat.completion',
    created: 0,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: REPLY }, finish_reason: 'stop' }],
    usage,
  });
}

function openAiEmbeddings(body) {
  const inputs = Array.isArray(body.input) ? body.input : [body.input];
  const dimensions = typeof body.dimensions === 'number' ? body.dimensions : 1536;
  return json({
    object: 'list',
    model: body.model ?? 'text-embedding-3-small',
    data: inputs.map((_, index) => ({ object: 'embedding', index, embedding: vector(dimensions, index) })),
    usage: { prompt_tokens: 4 * inputs.length, total_tokens: 4 * inputs.length },
  });
}

function anthropicMessages(body) {
  const model = body.model ?? 'claude-sonnet-5-5';
  if (body.stream) {
    const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    return eventStream([
      event('message_start', {
        message: { id: 'msg_readme_claims', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 } },
      }),
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: REPLY } }),
      event('content_block_stop', { index: 0 }),
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } }),
      event('message_stop', {}),
    ]);
  }
  return json({
    id: 'msg_readme_claims',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: REPLY }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 6 },
  });
}

function geminiGenerate(stream) {
  const payload = {
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text: REPLY }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6, totalTokenCount: 18 },
  };
  return stream ? eventStream([`data: ${JSON.stringify(payload)}\n\n`]) : json(payload);
}

function geminiEmbed(path, body) {
  if (path.endsWith(':batchEmbedContents')) {
    const requests = Array.isArray(body.requests) ? body.requests : [];
    return json({ embeddings: requests.map((_, index) => ({ values: vector(768, index) })) });
  }
  return json({ embedding: { values: vector(768, 0) } });
}

function modelListing() {
  return json({
    object: 'list',
    data: [
      { id: 'gpt-4o', object: 'model', type: 'model' },
      { id: 'claude-sonnet-5-5', object: 'model', type: 'model' },
    ],
    models: [{ name: 'models/gemini-3.8-flash' }],
    has_more: false,
  });
}

function kindOf(method, path) {
  if (method === 'POST' && path.endsWith('/chat/completions')) return 'openai.chat';
  if (method === 'POST' && path.endsWith('/embeddings')) return 'openai.embeddings';
  if (method === 'POST' && path.endsWith('/v1/messages')) return 'anthropic.messages';
  if (method === 'POST' && path.endsWith('/v1/messages/count_tokens')) return 'anthropic.count_tokens';
  if (method === 'POST' && path.endsWith(':streamGenerateContent')) return 'gemini.stream';
  if (method === 'POST' && path.endsWith(':generateContent')) return 'gemini.generate';
  if (method === 'POST' && (path.endsWith(':embedContent') || path.endsWith(':batchEmbedContents'))) return 'gemini.embed';
  if (method === 'GET' && /\/models\/?$/.test(path)) return 'models';
  return undefined;
}

globalThis.fetch = async function scriptedFetch(input, init = {}) {
  const request = typeof Request !== 'undefined' && input instanceof Request ? input : undefined;
  const url = new URL(request ? request.url : String(input));
  const method = String(init.method ?? request?.method ?? 'GET').toUpperCase();
  let body = {};
  const raw = init.body !== undefined ? init.body : request ? await request.clone().text() : undefined;
  if (typeof raw === 'string' && raw.length > 0) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = {};
    }
  }
  const kind = kindOf(method, url.pathname);
  record({
    host: url.host,
    method,
    path: url.pathname,
    kind: kind ?? 'refused',
    ...(typeof body.model === 'string' ? { model: body.model } : {}),
    stream: body.stream === true || kind === 'gemini.stream',
  });
  switch (kind) {
    case 'openai.chat':
      return openAiChat(body);
    case 'openai.embeddings':
      return openAiEmbeddings(body);
    case 'anthropic.messages':
      return anthropicMessages(body);
    case 'anthropic.count_tokens':
      return json({ input_tokens: 12 });
    case 'gemini.generate':
      return geminiGenerate(false);
    case 'gemini.stream':
      return geminiGenerate(true);
    case 'gemini.embed':
      return geminiEmbed(url.pathname, body);
    case 'models':
      return modelListing();
    default:
      throw new TypeError(`The README claims test refuses this request (no network): ${method} ${url.origin}${url.pathname}`);
  }
};
