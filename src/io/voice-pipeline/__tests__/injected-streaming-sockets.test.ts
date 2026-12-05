import { EventEmitter, once } from 'node:events';
import type WebSocket from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { checkedWebSocket, localEgressPolicy } from '../../../safety/egress/CheckedEgress.js';
import { CartesiaStreamingTTS } from '../providers/CartesiaStreamingTTS.js';
import { DeepgramAuraStreamingTTS } from '../providers/DeepgramAuraStreamingTTS.js';
import { ElevenLabsStreamingTTS } from '../providers/ElevenLabsStreamingTTS.js';
import { HumeStreamingTTS } from '../providers/HumeStreamingTTS.js';
import { OpenAIRealtimeTranscriptionSTT } from '../providers/OpenAIRealtimeTranscriptionSTT.js';
import type { StreamingSocketFactory } from '../providers/streamingSocket.js';

const providers = [CartesiaStreamingTTS, DeepgramAuraStreamingTTS, ElevenLabsStreamingTTS,
  HumeStreamingTTS, OpenAIRealtimeTranscriptionSTT] as const;

describe('streaming provider socket injection', () => {
  it.each([DeepgramAuraStreamingTTS, ElevenLabsStreamingTTS].map((Provider) => [Provider.name, Provider] as const))(
    '%s bounds an unresolved socket factory and discards its late socket', async (_name, Provider) => {
      vi.useFakeTimers();
      try {
        const late = socketFixture();
        let supply!: (socket: WebSocket) => void;
        const socketFactory = () => new Promise<WebSocket>((resolve) => { supply = resolve; });
        const opening = new Provider({ apiKey: 'fixture', socketFactory }).startSession();
        const rejected = expect(opening).rejects.toThrow('connect timed out');
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(8000);
        await rejected;
        supply(late);
        await vi.advanceTimersByTimeAsync(0);
        expect(late.terminate).toHaveBeenCalledOnce();
      } finally { vi.useRealTimers(); }
    },
  );

  it('discards a cancelled ElevenLabs reconnect without replacing the next reply socket', async () => {
    const first = socketFixture();
    const late = socketFixture();
    const next = socketFixture();
    let supplyLate!: (socket: WebSocket) => void;
    const socketFactory = vi.fn<StreamingSocketFactory>()
      .mockReturnValueOnce(first)
      .mockImplementationOnce(() => new Promise((resolve) => { supplyLate = resolve; }))
      .mockReturnValueOnce(next);
    const opening = new ElevenLabsStreamingTTS({ apiKey: 'fixture', socketFactory }).startSession();
    await vi.waitFor(() => expect(first.listenerCount('open')).toBe(1));
    first.readyState = first.OPEN;
    first.emit('open');
    const session = await opening;
    try {
      session.cancel();
      session.pushTokens('First fixture.');
      const interrupted = session.flush();
      await vi.waitFor(() => expect(socketFactory).toHaveBeenCalledTimes(2));
      session.cancel();
      await interrupted;

      session.pushTokens('Second fixture.');
      const reply = session.flush();
      await vi.waitFor(() => expect(next.listenerCount('open')).toBe(1));
      next.readyState = next.OPEN;
      next.emit('open');
      await vi.waitFor(() => expect(next.send).toHaveBeenCalledTimes(3));
      supplyLate(late);
      await vi.waitFor(() => expect(late.terminate).toHaveBeenCalledOnce());
      const closing = JSON.parse(next.send.mock.calls[2]![0]);
      next.emit('message', JSON.stringify({ contextId: closing.context_id, isFinal: true }));
      await reply;
    } finally { session.close(); }
  });

  it.each(providers.map((Provider) => [Provider.name, Provider] as const))('%s opens on the supplied connection', async (_name, Provider) => {
    const { WebSocketServer } = await import('ws') as unknown as { WebSocketServer: typeof WebSocket.Server };
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    server.on('connection', (socket) => {
      socket.on('message', (raw: Buffer) => {
        const message: { type?: string } = JSON.parse(raw.toString());
        if (message.type === 'session.update') socket.send(JSON.stringify({ type: 'session.updated' }));
      });
    });
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const socketFactory = vi.fn<StreamingSocketFactory>((url) => {
      const target = new URL(url);
      expect(target.searchParams.has('api_key')).toBe(false);
      return checkedWebSocket({ url: `ws://127.0.0.1:${port}${target.pathname}`, policy: localEgressPolicy() });
    });
    try {
      const session = await new Provider({ apiKey: 'fixture', voiceId: 'fixture-voice', socketFactory }).startSession();
      expect(socketFactory).toHaveBeenCalledOnce();
      expect(server.clients.size).toBe(1);
      session.close();
    } finally {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

function socketFixture() {
  return Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 0, send: vi.fn<(message: string) => void>(), close: vi.fn(), terminate: vi.fn(),
  }) as unknown as WebSocket & { send: ReturnType<typeof vi.fn<(message: string) => void>> };
}
