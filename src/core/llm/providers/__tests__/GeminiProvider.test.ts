/**
 * @fileoverview Unit tests for GeminiProvider.
 *
 * Validates the key structural differences between the Gemini REST API
 * and the OpenAI-style IProvider contract:
 * - System message extraction to `systemInstruction` field
 * - Role mapping (`assistant` -> `model`)
 * - Tool definition conversion (OpenAI functions -> `functionDeclarations`)
 * - Tool call response mapping (`functionCall` -> `tool_calls`)
 * - Finish reason mapping (`STOP`/`MAX_TOKENS`/`SAFETY`/`RECITATION`)
 * - Auth via the `x-goog-api-key` header, never the URL
 * - Usage metadata extraction (`usageMetadata` -> `ModelUsage`)
 * - Streaming SSE parsing
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Mock fetch globally so no real HTTP requests are made
// ---------------------------------------------------------------------------
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { GeminiProvider } from '../implementations/GeminiProvider';
import type { ChatMessage, ModelCompletionOptions } from '../IProvider';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Creates a minimal successful Gemini generateContent response.
 *
 * @param overrides - Fields to override in the default response.
 * @returns A mock Gemini API response object.
 */
function makeGeminiResponse(overrides: Record<string, unknown> = {}) {
  return {
    candidates: [{
      content: {
        role: 'model',
        parts: [{ text: 'Hello from Gemini!' }],
      },
      finishReason: 'STOP',
    }],
    usageMetadata: {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      totalTokenCount: 15,
    },
    ...overrides,
  };
}

/**
 * Creates a mock fetch Response with JSON body.
 *
 * @param data - The response payload.
 * @param status - HTTP status code.
 * @returns A mock Response object.
 */
function mockJsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers(),
    json: () => Promise.resolve(data),
    body: null,
  } as unknown as Response;
}

/**
 * Creates a mock ReadableStream from SSE event strings.
 *
 * @param events - Array of SSE data payloads (without the "data: " prefix).
 * @returns A ReadableStream simulating SSE.
 */
function createSseStream(events: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  // Each SSE event gets a "data: " prefix and is separated by double newlines
  const fullPayload = events.map(e => `data: ${e}`).join('\n\n') + '\n\n';
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(fullPayload));
      controller.close();
    },
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('GeminiProvider', () => {
  let provider: GeminiProvider;

  beforeEach(async () => {
    vi.clearAllMocks();
    provider = new GeminiProvider();
    await provider.initialize({ apiKey: 'test-gemini-key' });
  });

  // -------------------------------------------------------------------------
  // Initialization
  // -------------------------------------------------------------------------

  describe('initialization', () => {
    it('throws when API key is missing', async () => {
      const p = new GeminiProvider();
      await expect(p.initialize({ apiKey: '' })).rejects.toThrow('API key is required');
    });

    it('sets providerId to "gemini"', () => {
      expect(provider.providerId).toBe('gemini');
    });

    it('marks provider as initialized after successful init', () => {
      expect(provider.isInitialized).toBe(true);
    });

    it('sets default model to gemini-3.8-flash', () => {
      expect(provider.defaultModelId).toBe('gemini-3.8-flash');
    });
  });

  // -------------------------------------------------------------------------
  // Auth: x-goog-api-key header, never the URL
  // -------------------------------------------------------------------------

  describe('authentication', () => {
    it('sends the API key in the x-goog-api-key header, never in the URL', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Hi' },
      ], {});

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, options] = fetchMock.mock.calls[0];

      expect(String(url)).not.toContain('key=');
      expect(String(url)).not.toContain('test-gemini-key');
      expect(options.headers['x-goog-api-key']).toBe('test-gemini-key');
      expect(options.headers['Authorization']).toBeUndefined();
      expect(options.headers['x-api-key']).toBeUndefined();
    });

    it.each([
      [
        'generateCompletion',
        () => mockJsonResponse(makeGeminiResponse()),
        (p: GeminiProvider) => p.generateCompletion('gemini-2.5-flash', [{ role: 'user', content: 'Hi' }], {}),
      ],
      [
        'generateCompletionStream',
        () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers(),
            body: createSseStream([JSON.stringify(makeGeminiResponse())]),
          }) as unknown as Response,
        async (p: GeminiProvider) => {
          for await (const _chunk of p.generateCompletionStream('gemini-2.5-flash', [{ role: 'user', content: 'Hi' }], {})) {
            // drain
          }
        },
      ],
      [
        'generateEmbeddings',
        () => mockJsonResponse({ embeddings: [{ values: [0.1, 0.2] }] }),
        (p: GeminiProvider) => p.generateEmbeddings('gemini-embedding-2', ['hi']),
      ],
      [
        'checkHealth',
        () => mockJsonResponse(makeGeminiResponse()),
        (p: GeminiProvider) => p.checkHealth(),
      ],
    ])('%s authenticates with the header only', async (_name, reply, call) => {
      fetchMock.mockResolvedValueOnce(reply());

      await call(provider);

      expect(fetchMock).toHaveBeenCalled();
      for (const [url, options] of fetchMock.mock.calls) {
        expect(String(url)).not.toContain('key=');
        expect((options as { headers: Record<string, string> }).headers['x-goog-api-key']).toBe('test-gemini-key');
      }
    });

    it('rotates pooled keys through the header', async () => {
      const pooled = new GeminiProvider();
      await pooled.initialize({ apiKey: 'key-a,key-b' });
      fetchMock
        .mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()))
        .mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()))
        .mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      for (let i = 0; i < 3; i++) {
        await pooled.generateCompletion('gemini-2.5-flash', [{ role: 'user', content: 'Hi' }], {});
      }

      // The primary key has weight 2 in the pool.
      expect(
        fetchMock.mock.calls.map(([, options]) => (options as { headers: Record<string, string> }).headers['x-goog-api-key']),
      ).toEqual(['key-a', 'key-a', 'key-b']);
    });

    it('retries a 429 with the next pooled key', async () => {
      const pooled = new GeminiProvider();
      await pooled.initialize({ apiKey: 'key-a,key-b', maxRetries: 2 });
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: { code: 429, message: 'Quota exceeded.', status: 'RESOURCE_EXHAUSTED' } }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '0' },
          }),
        )
        .mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      await pooled.generateCompletion('gemini-2.5-flash', [{ role: 'user', content: 'Hi' }], {});

      expect(
        fetchMock.mock.calls.map(([, options]) => (options as { headers: Record<string, string> }).headers['x-goog-api-key']),
      ).toEqual(['key-a', 'key-b']);
    });

    it('uses model-scoped endpoint URL', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Hi' },
      ], {});

      const [url] = fetchMock.mock.calls[0];
      expect(url).toContain('/models/gemini-2.5-flash:generateContent');
    });
  });

  // -------------------------------------------------------------------------
  // The caller's abort signal
  // -------------------------------------------------------------------------

  describe("the caller's abort signal", () => {
    it('aborts the request in flight, sends no retry and rejects with REQUEST_ABORTED', async () => {
      const retrying = new GeminiProvider();
      await retrying.initialize({ apiKey: 'test-gemini-key', maxRetries: 3 });
      let sent: AbortSignal | undefined;
      fetchMock.mockImplementationOnce(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            sent = init?.signal ?? undefined;
            sent?.addEventListener('abort', () => reject(sent?.reason), { once: true });
          }),
      );
      const controller = new AbortController();
      const call = retrying.generateCompletion('gemini-2.5-flash', [{ role: 'user', content: 'Hi' }], {
        abortSignal: controller.signal,
      });
      await vi.waitFor(() => expect(sent).toBeDefined());
      expect(sent?.aborted).toBe(false);
      controller.abort();
      expect(sent?.aborted).toBe(true);
      await expect(call).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
      // Three attempts are allowed, and an abort is not retried.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // System instruction handling
  // -------------------------------------------------------------------------

  describe('system instruction handling', () => {
    it('extracts system messages to systemInstruction field (not a role in contents)', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      const messages: ChatMessage[] = [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'Hi' },
      ];

      await provider.generateCompletion('gemini-2.5-flash', messages, {});

      const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);

      // System instruction should be a separate top-level field with parts array
      expect(requestBody.systemInstruction).toEqual({
        parts: [{ text: 'You are a helpful assistant.' }],
      });

      // Contents array should NOT contain any system role messages
      const roles = requestBody.contents.map((c: any) => c.role);
      expect(roles).not.toContain('system');
      expect(roles).toEqual(['user']);
    });

    it('concatenates multiple system messages', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      const messages: ChatMessage[] = [
        { role: 'system', content: 'Rule 1: Be helpful.' },
        { role: 'system', content: 'Rule 2: Be concise.' },
        { role: 'user', content: 'Hello' },
      ];

      await provider.generateCompletion('gemini-2.5-flash', messages, {});

      const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(requestBody.systemInstruction).toEqual({
        parts: [{ text: 'Rule 1: Be helpful.\n\nRule 2: Be concise.' }],
      });
    });

    it('omits systemInstruction when no system messages are present', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Hello' },
      ], {});

      const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(requestBody.systemInstruction).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Message format / role mapping
  // -------------------------------------------------------------------------

  describe('message format', () => {
    it('maps assistant role to "model" (Gemini convention)', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      const messages: ChatMessage[] = [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi there!' },
        { role: 'user', content: 'How are you?' },
      ];

      await provider.generateCompletion('gemini-2.5-flash', messages, {});

      const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);

      // assistant should become "model"
      expect(requestBody.contents[0].role).toBe('user');
      expect(requestBody.contents[1].role).toBe('model');
      expect(requestBody.contents[2].role).toBe('user');
    });

    it('wraps message content in parts array with text field', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Hello world' },
      ], {});

      const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(requestBody.contents[0].parts).toEqual([{ text: 'Hello world' }]);
    });

    it('sends a data URL image as inline data beside the text', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      await provider.generateCompletion('gemini-2.5-flash', [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is in this image?' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          ],
        },
      ], {});

      const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(requestBody.contents[0].parts).toEqual([
        { text: 'What is in this image?' },
        { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
      ]);
    });

    it('decodes a percent-encoded data URL to its bytes', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/svg+xml,%3Csvg%3E' } }] },
      ], {});

      const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(requestBody.contents[0].parts).toEqual([{ inlineData: { mimeType: 'image/svg+xml', data: 'PHN2Zz4=' } }]);
    });

    it('sends an https image URL as fileData, for Gemini to fetch, and fetches nothing itself', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      await provider.generateCompletion('gemini-2.5-flash', [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'https://example.com/photos/cat.JPG?size=large' } },
            { type: 'image_url', image_url: { url: 'https://example.com/render' } },
          ],
        },
      ], {});

      // The one request made is the generateContent call.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0][0])).toMatch(/:generateContent$/);
      const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(requestBody.contents[0].parts).toEqual([
        { fileData: { fileUri: 'https://example.com/photos/cat.JPG?size=large', mimeType: 'image/jpeg' } },
        // No image extension: the type is left for Gemini to read.
        { fileData: { fileUri: 'https://example.com/render' } },
      ]);
    });

    it('refuses an http image URL, which Gemini fetches over HTTPS only, as a bad request', async () => {
      const refused = provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://example.com/cat.jpg' } }] },
      ], {});
      await expect(refused).rejects.toMatchObject({ code: 'IMAGE_URL_NOT_SUPPORTED', httpStatus: 400 });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reads a data URL as WHATWG Fetch does: spaces or a tab around ;base64, percent-encoding in the base64', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));
      const png = 'iVBORw0KGgo=';

      await provider.generateCompletion('gemini-2.5-flash', [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/png; base64 ,${png}` } },
            { type: 'image_url', image_url: { url: `data:image/png;\tbase64,${png}` } },
            { type: 'image_url', image_url: { url: 'data:IMAGE/PNG;base64,iVBORw0KGgo%3D' } },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBO Rw0K\nGgo=' } },
            // The fragment is not part of the data.
            { type: 'image_url', image_url: { url: `data:image/png;base64,${png}#frame-2` } },
          ],
        },
      ], {});

      const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(requestBody.contents[0].parts).toEqual(
        Array.from({ length: 5 }, () => ({ inlineData: { mimeType: 'image/png', data: png } })),
      );
    });

    it.each([
      ['no comma', 'data:image/png;base64'],
      ['no media type', 'data:;base64,iVBORw0KGgo='],
      ['base64 that is not valid', 'data:image/png;base64,iVBORw0K*Ggo='],
      ['one character past a multiple of four', 'data:image/png;base64,iVBORw0KG'],
      ['no image data', 'data:image/png;base64,'],
      ['a scheme that is neither', 'ftp://example.com/cat.png'],
    ])('refuses a data URL with %s as a bad request, before any request', async (_case, url) => {
      const refused = provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: [{ type: 'image_url', image_url: { url } }] },
      ], {});
      await expect(refused).rejects.toMatchObject({ code: 'INVALID_IMAGE_URL', httpStatus: 400 });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reads a long data URL with no comma in linear time', async () => {
      // The pattern this replaced took about n^2/2 steps on these, minutes at a
      // megabyte, blocking the event loop; 100,000 characters took seconds.
      for (const url of [`data:${'A'.repeat(100_000)}`, `data:image/png;${'A'.repeat(100_000)}`]) {
        const started = performance.now();
        await expect(
          provider.generateCompletion('gemini-2.5-flash', [
            { role: 'user', content: [{ type: 'image_url', image_url: { url } }] },
          ], {}),
        ).rejects.toMatchObject({ code: 'INVALID_IMAGE_URL' });
        expect(performance.now() - started).toBeLessThan(1000);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("takes inline images past the old 20 MB, and refuses them past Gemini's 100 MB of base64 per request", async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));
      // 30 MiB of base64 (22.5 MiB of image), which the 20 MB rule refused.
      const large = `data:image/png;base64,${'A'.repeat(30 * 1024 * 1024)}`;
      await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: [{ type: 'image_url', image_url: { url: large } }] },
      ], {});
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Two of 60 MiB come to 120 MiB of base64 in one request.
      const half = `data:image/png;base64,${'A'.repeat(60 * 1024 * 1024)}`;
      const refused = provider.generateCompletion('gemini-2.5-flash', [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: half } },
            { type: 'image_url', image_url: { url: half } },
          ],
        },
      ], {});
      await expect(refused).rejects.toMatchObject({ code: 'IMAGE_TOO_LARGE', httpStatus: 400 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('maps generation config fields correctly', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Hi' },
      ], {
        temperature: 0.7,
        maxTokens: 512,
        topP: 0.9,
        stopSequences: ['END'],
      });

      const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(requestBody.generationConfig).toEqual({
        temperature: 0.7,
        maxOutputTokens: 512,
        topP: 0.9,
        stopSequences: ['END'],
      });
    });
  });

  describe('thinking level and output ceiling', () => {
    /** Request body of one completion call against `modelId`. */
    const requestBody = async (modelId: string, options: ModelCompletionOptions) => {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));
      await provider.generateCompletion(modelId, [{ role: 'user', content: 'Hi' }], options);
      return JSON.parse(fetchMock.mock.calls[0][1].body);
    };

    it('maps effort onto the thinking levels the model is known to take', async () => {
      for (const [effort, level] of [['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['max', 'high']]) {
        expect(
          (await requestBody('gemini-3.1-pro-preview', { maxTokens: 800, effort })).generationConfig,
          effort,
        ).toEqual({ maxOutputTokens: 800, thinkingConfig: { thinkingLevel: level } });
      }
      // No effort: the API default stands.
      expect((await requestBody('gemini-3.1-pro-preview', { maxTokens: 800 })).generationConfig)
        .toEqual({ maxOutputTokens: 800 });
    });

    it('never sends a level to a model that is not known to take it', async () => {
      // The alias can move to another model, the 2.5 family answers a level
      // with 400 INVALID_ARGUMENT, 2.0 does not think, and the 3.x image
      // models take a different set of levels.
      for (const modelId of ['gemini-pro-latest', 'gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-3.1-flash-image']) {
        expect((await requestBody(modelId, { maxTokens: 800, effort: 'low' })).generationConfig, modelId)
          .toEqual({ maxOutputTokens: 800 });
      }
    });

    it('forwards a caller thinkingConfig as is, over the effort mapping', async () => {
      const body = await requestBody('gemini-2.5-flash', {
        maxTokens: 800,
        effort: 'max',
        customModelParams: { thinkingConfig: { thinkingBudget: 512 } },
      });
      expect(body.generationConfig).toEqual({ maxOutputTokens: 800, thinkingConfig: { thinkingBudget: 512 } });
      // Only inside generationConfig: the API rejects thinkingConfig at the
      // payload root, where the other custom params are passed through.
      expect(body).not.toHaveProperty('thinkingConfig');
    });

    it('clamps maxTokens to the output ceiling of a catalog model', async () => {
      // A rescue hop's headroom can lift a large budget past the ceiling,
      // and the API rejects the whole request above it.
      expect((await requestBody('gemini-3.1-pro-preview', { maxTokens: 66560 })).generationConfig)
        .toEqual({ maxOutputTokens: 65536 });
      // A model outside the catalog has no known ceiling.
      expect((await requestBody('gemini-experimental-x', { maxTokens: 66560 })).generationConfig)
        .toEqual({ maxOutputTokens: 66560 });
    });
  });

  describe('retired pinned model', () => {
    const notFound = () =>
      mockJsonResponse({ error: { code: 404, status: 'NOT_FOUND', message: 'models/x is not found' } }, 404);

    it('retries a retired pin on its alias and reports the alias as the served model', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchMock.mockReset();
      fetchMock
        .mockResolvedValueOnce(notFound())
        .mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      const result = await provider.generateCompletion('gemini-3.1-pro-preview', [
        { role: 'user', content: 'Hi' },
      ], { maxTokens: 800, effort: 'low' });

      expect(fetchMock.mock.calls[0][0]).toContain('/models/gemini-3.1-pro-preview:generateContent');
      expect(fetchMock.mock.calls[1][0]).toContain('/models/gemini-pro-latest:generateContent');
      // The alias is not in the thinking-level table, so it gets no level.
      expect(JSON.parse(fetchMock.mock.calls[1][1].body).generationConfig).toEqual({ maxOutputTokens: 800 });
      expect(result.modelId).toBe('gemini-pro-latest');
      warn.mockRestore();
    });

    it('serves a stream from the alias when the pin is retired', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchMock.mockReset();
      fetchMock
        .mockResolvedValueOnce(notFound())
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: createSseStream([
            JSON.stringify({
              candidates: [{ content: { role: 'model', parts: [{ text: 'Hello' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
            }),
          ]),
        } as unknown as Response);

      const chunks: any[] = [];
      for await (const chunk of provider.generateCompletionStream('gemini-3.1-pro-preview', [
        { role: 'user', content: 'Hi' },
      ], {})) {
        chunks.push(chunk);
      }

      expect(fetchMock.mock.calls[1][0]).toContain('/models/gemini-pro-latest:streamGenerateContent');
      const finalChunk = chunks[chunks.length - 1];
      expect(finalChunk.isFinal).toBe(true);
      expect(finalChunk.modelId).toBe('gemini-pro-latest');
      warn.mockRestore();
    });

    it('lets a 404 through for a model without an alias, and for the alias itself', async () => {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(notFound());
      await expect(
        provider.generateCompletion('gemini-2.5-flash', [{ role: 'user', content: 'Hi' }], {}),
      ).rejects.toMatchObject({ httpStatus: 404 });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(notFound());
      await expect(
        provider.generateCompletion('gemini-pro-latest', [{ role: 'user', content: 'Hi' }], {}),
      ).rejects.toMatchObject({ httpStatus: 404 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // Tool calling
  // -------------------------------------------------------------------------

  describe('tool calling', () => {
    it('converts OpenAI-style tool defs to Gemini functionDeclarations format', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse({
        candidates: [{
          content: {
            role: 'model',
            parts: [{
              functionCall: { name: 'get_weather', args: { location: 'San Francisco' } },
            }],
          },
          finishReason: 'STOP',
        }],
      })));

      const tools = [{
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get current weather',
          parameters: {
            type: 'object',
            properties: { location: { type: 'string' } },
            required: ['location'],
          },
        },
      }];

      await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Weather in SF?' },
      ], { tools });

      const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body);

      // Tools should be wrapped in { functionDeclarations: [...] }
      expect(requestBody.tools).toHaveLength(1);
      expect(requestBody.tools[0].functionDeclarations).toHaveLength(1);
      expect(requestBody.tools[0].functionDeclarations[0]).toEqual({
        name: 'get_weather',
        description: 'Get current weather',
        parameters: {
          type: 'object',
          properties: { location: { type: 'string' } },
          required: ['location'],
        },
      });
    });

    it("sends a tool's parameters in the fields Gemini takes, since one other refuses the request", async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));
      const parameters = {
        type: 'object',
        properties: { days: { type: 'integer', exclusiveMinimum: 0, description: 'How many' }, note: { type: ['string', 'null'] } },
        required: ['days'],
        additionalProperties: false,
      };

      await provider.generateCompletion('gemini-2.5-flash', [{ role: 'user', content: 'Weather?' }], {
        tools: [{ type: 'function', function: { name: 'forecast', description: '', parameters } }],
      });

      const [declaration] = JSON.parse(fetchMock.mock.calls[0][1].body).tools[0].functionDeclarations;
      expect(declaration.parameters).toEqual({
        type: 'object',
        properties: { days: { type: 'integer', description: 'How many' }, note: { type: 'string', nullable: true } },
        required: ['days'],
      });
    });

    it('maps functionCall response to OpenAI-style tool_calls', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse({
        candidates: [{
          content: {
            role: 'model',
            parts: [{
              functionCall: {
                name: 'get_weather',
                args: { location: 'NYC', unit: 'celsius' },
              },
            }],
          },
          finishReason: 'STOP',
        }],
      })));

      const result = await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Weather in NYC?' },
      ], {});

      const choice = result.choices[0];
      expect(choice.message.tool_calls).toHaveLength(1);
      expect(choice.message.tool_calls![0].type).toBe('function');
      expect(choice.message.tool_calls![0].function.name).toBe('get_weather');
      // Arguments should be a JSON STRING (OpenAI convention)
      expect(choice.message.tool_calls![0].function.arguments).toBe(
        '{"location":"NYC","unit":"celsius"}',
      );
    });
  });

  // -------------------------------------------------------------------------
  // Finish reason mapping
  // -------------------------------------------------------------------------

  describe('finish reason mapping', () => {
    it('maps STOP to "stop"', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse({
        candidates: [{ content: { role: 'model', parts: [{ text: 'Hi' }] }, finishReason: 'STOP' }],
      })));

      const result = await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Hi' },
      ], {});

      expect(result.choices[0].finishReason).toBe('stop');
    });

    it('maps MAX_TOKENS to "length"', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse({
        candidates: [{ content: { role: 'model', parts: [{ text: 'Hi' }] }, finishReason: 'MAX_TOKENS' }],
      })));

      const result = await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Write a very long story' },
      ], {});

      expect(result.choices[0].finishReason).toBe('length');
    });

    it('maps SAFETY to "content_filter"', async () => {
      // Partial text present so this exercises the finishReason mapping; the
      // empty-content SAFETY case now throws a content-policy error (see
      // GeminiProvider.safety.test.ts) so the fallback chain can engage.
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse({
        candidates: [{ content: { role: 'model', parts: [{ text: 'partial output' }] }, finishReason: 'SAFETY' }],
      })));

      const result = await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'test' },
      ], {});

      expect(result.choices[0].finishReason).toBe('content_filter');
    });

    it('maps RECITATION to "content_filter"', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse({
        candidates: [{ content: { role: 'model', parts: [{ text: 'partial output' }] }, finishReason: 'RECITATION' }],
      })));

      const result = await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'test' },
      ], {});

      expect(result.choices[0].finishReason).toBe('content_filter');
    });
  });

  // -------------------------------------------------------------------------
  // Usage extraction
  // -------------------------------------------------------------------------

  describe('usage extraction', () => {
    it('maps usageMetadata to IProvider ModelUsage format', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse({
        usageMetadata: {
          promptTokenCount: 42,
          candidatesTokenCount: 17,
          totalTokenCount: 59,
        },
      })));

      const result = await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Hi' },
      ], {});

      expect(result.usage).toBeDefined();
      expect(result.usage!.promptTokens).toBe(42);
      expect(result.usage!.completionTokens).toBe(17);
      expect(result.usage!.totalTokens).toBe(59);
    });

    it('maps cachedContentTokenCount into cacheReadInputTokens', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse({
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 5,
          totalTokenCount: 105,
          cachedContentTokenCount: 64,
        },
      })));

      const result = await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Hi' },
      ], {});

      // promptTokenCount stays inclusive of the cached subset — the same
      // convention the OpenAI and Anthropic providers normalize to.
      expect(result.usage!.promptTokens).toBe(100);
      expect(result.usage!.cacheReadInputTokens).toBe(64);
    });

    it('preserves an explicit zero cachedContentTokenCount (observed miss)', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse({
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 5,
          totalTokenCount: 15,
          cachedContentTokenCount: 0,
        },
      })));

      const result = await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Hi' },
      ], {});

      expect(result.usage!.cacheReadInputTokens).toBe(0);
    });

    it('omits cacheReadInputTokens when the response reports none', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse()));

      const result = await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Hi' },
      ], {});

      expect(result.usage).not.toHaveProperty('cacheReadInputTokens');
    });

    it('counts thinking tokens as completion tokens and prices them as output', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse({
        usageMetadata: {
          promptTokenCount: 100000,
          candidatesTokenCount: 20000,
          thoughtsTokenCount: 80000,
          totalTokenCount: 200000,
        },
      })));

      const result = await provider.generateCompletion('gemini-3.1-pro-preview', [
        { role: 'user', content: 'Hi' },
      ], {});

      expect(result.usage!.promptTokens).toBe(100000);
      expect(result.usage!.completionTokens).toBe(100000);
      expect(result.usage!.totalTokens).toBe(200000);
      // Up to 200k prompt tokens: $2.00/1M input + $12.00/1M output, thinking billed as output.
      expect(result.usage!.costUSD).toBeCloseTo(1.4, 4);
    });

    it('prices a long prompt at the long-context tier', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse({
        usageMetadata: {
          promptTokenCount: 250000,
          candidatesTokenCount: 4000,
          thoughtsTokenCount: 6000,
          totalTokenCount: 260000,
        },
      })));

      const result = await provider.generateCompletion('gemini-3.1-pro-preview', [
        { role: 'user', content: 'Hi' },
      ], {});

      // Above 200k prompt tokens the whole request bills $4.00/1M in, $18.00/1M out.
      expect(result.usage!.costUSD).toBeCloseTo(0.25 * 4 + 0.01 * 18, 4);
    });

    it('includes cost estimation for known models', async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(makeGeminiResponse({
        usageMetadata: {
          promptTokenCount: 1000000,
          candidatesTokenCount: 1000000,
          totalTokenCount: 2000000,
        },
      })));

      const result = await provider.generateCompletion('gemini-2.5-flash', [
        { role: 'user', content: 'Hi' },
      ], {});

      // gemini-2.5-flash: $0.30/1M input + $2.50/1M output
      expect(result.usage!.costUSD).toBeCloseTo(2.8, 2);
    });
  });

  // -------------------------------------------------------------------------
  // Streaming SSE
  // -------------------------------------------------------------------------

  describe('streaming', () => {
    it('parses SSE stream with text deltas', async () => {
      const sseEvents = [
        JSON.stringify({
          candidates: [{
            content: { role: 'model', parts: [{ text: 'Hello' }] },
          }],
        }),
        JSON.stringify({
          candidates: [{
            content: { role: 'model', parts: [{ text: ' world' }] },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
        }),
      ];

      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: createSseStream(sseEvents),
      } as unknown as Response);

      const chunks: any[] = [];
      for await (const chunk of provider.generateCompletionStream('gemini-2.5-flash', [
        { role: 'user', content: 'Hi' },
      ], {})) {
        chunks.push(chunk);
      }

      // Should have text delta chunks plus a final chunk
      expect(chunks.length).toBeGreaterThanOrEqual(3);

      // First text delta
      expect(chunks[0].responseTextDelta).toBe('Hello');

      // Second text delta
      expect(chunks[1].responseTextDelta).toBe(' world');

      // Final chunk should have isFinal: true and usage
      const finalChunk = chunks[chunks.length - 1];
      expect(finalChunk.isFinal).toBe(true);
      expect(finalChunk.usage).toBeDefined();
      expect(finalChunk.usage.totalTokens).toBe(7);
    });

    it('uses alt=sse query parameter for streaming endpoint', async () => {
      const sseEvents = [
        JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'Hi' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }),
      ];

      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: createSseStream(sseEvents),
      } as unknown as Response);

      // Consume the stream
      for await (const _chunk of provider.generateCompletionStream('gemini-2.5-flash', [
        { role: 'user', content: 'Hi' },
      ], {})) {
        // just consume
      }

      const [url, options] = fetchMock.mock.calls[0];
      expect(String(url)).toMatch(/:streamGenerateContent\?alt=sse$/);
      expect(String(url)).not.toContain('key=');
      expect(options.headers['x-goog-api-key']).toBe('test-gemini-key');
    });

    it('emits abort chunk when abortSignal is pre-aborted', async () => {
      const controller = new AbortController();
      controller.abort();

      const chunks: any[] = [];
      for await (const chunk of provider.generateCompletionStream('gemini-2.5-flash', [
        { role: 'user', content: 'Hi' },
      ], { abortSignal: controller.signal })) {
        chunks.push(chunk);
      }

      expect(chunks).toHaveLength(1);
      expect(chunks[0].isFinal).toBe(true);
      expect(chunks[0].error?.type).toBe('abort');
    });
  });

  // -------------------------------------------------------------------------
  // Model introspection
  // -------------------------------------------------------------------------

  describe('model introspection', () => {
    it('lists available Gemini models', async () => {
      const models = await provider.listAvailableModels();
      expect(models.length).toBeGreaterThanOrEqual(4);

      const ids = models.map(m => m.modelId);
      expect(ids).toContain('gemini-3.1-pro-preview');
      expect(ids).toContain('gemini-pro-latest');
      expect(ids).not.toContain('gemini-2.5-flash');
      expect(ids).toContain('gemini-3.8-flash');
      expect(ids).toContain('gemini-2.5-pro');
      expect(ids).not.toContain('gemini-2.0-flash');
      expect(ids).not.toContain('gemini-1.5-pro');
    });

    it('filters models by capability', async () => {
      const models = await provider.listAvailableModels({ capability: 'tool_use' });
      // All Gemini models support tool_use
      expect(models.length).toBeGreaterThanOrEqual(4);
    });

    it('returns model info for known model', async () => {
      const info = await provider.getModelInfo('gemini-2.5-flash');
      expect(info).toBeDefined();
      expect(info!.providerId).toBe('gemini');
      expect(info!.capabilities).toContain('chat');
    });

    it('returns undefined for unknown model', async () => {
      const info = await provider.getModelInfo('gemini-nonexistent');
      expect(info).toBeUndefined();
    });
  });
});
