import { once } from 'node:events';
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
