import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { TelephonyStreamTransport } from '../../channels/telephony/TelephonyStreamTransport.js';
import { TwilioMediaStreamParser } from '../../channels/telephony/parsers/TwilioMediaStreamParser.js';
import { VoiceAdapterManifestSchema } from '../../speech/VoiceAdapter.js';
import { adaptiveVadSessionAdapter, heuristicAudioEndpointAdapter } from '../adapters/index.js';
import { factoryFixture } from './factoryFixtures.js';

describe('classical scoped adapters', () => {
  it('runs a carrier turn with the packaged VAD and endpoint', async () => {
    const vad = adaptiveVadSessionAdapter();
    const endpoint = heuristicAudioEndpointAdapter();
    for (const adapter of [vad, endpoint]) {
      const manifest = VoiceAdapterManifestSchema.parse(adapter.manifest);
      expect(manifest.locality).toBe('local');
      expect(manifest.credentialRef).toBeUndefined();
    }
    const f = await factoryFixture(undefined, {
      vad: { ...vad, manifest: { ...vad.manifest, providerId: 'vad', modelId: 'model-a', modelRevision: 'weights-a' } },
      endpoint: { ...endpoint, manifest: { ...endpoint.manifest, providerId: 'endpoint', modelId: 'model-a', modelRevision: 'weights-a' } },
    });
    const sent: Array<{ event: string; mark?: { name: string } }> = [];
    const socket = Object.assign(new EventEmitter(), {
      send(data: Buffer | string, callback?: () => void) { sent.push(JSON.parse(data.toString())); callback?.(); },
      close: () => {},
    });
    const transport = new TelephonyStreamTransport(socket, new TwilioMediaStreamParser({ protocol: 'carrier' }), {
      protocol: 'carrier', authorizeStart: () => true,
    });
    const receive = (message: object) => socket.emit('message', JSON.stringify({ streamSid: 'stream', ...message }));
    receive({ event: 'start', start: { streamSid: 'stream', callSid: 'carrier-call', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } } });
    try {
      const { runtime } = await f.attach(transport);
      f.recognize();
      for (let index = 1; index <= 8; index += 1) {
        receive({ event: 'media', media: { chunk: index, timestamp: (index - 1) * 20,
          payload: Buffer.alloc(160, index <= 4 ? 0x80 : 0xff).toString('base64') } });
      }
      const marks = () => sent.filter(({ event }) => event === 'mark');
      await vi.waitFor(() => expect(marks()).toHaveLength(1), { timeout: 3000 });
      expect(f.reasoning.send).toHaveBeenCalledOnce();
      expect(runtime.orchestrator.state).toBe('speaking');
      receive({ event: 'mark', mark: marks()[0]?.mark });
      await vi.waitFor(() => expect(runtime.orchestrator.state).toBe('listening'));
      await f.manager.requestEnd('scope-a', 'call-a', 'client_stop');
      for (let step = 0; step < 10; step += 1) await f.manager.advance('scope-a', 'call-a');
      expect(runtime.released).toBe(true);
    } finally { transport.close(); }
  });
});
