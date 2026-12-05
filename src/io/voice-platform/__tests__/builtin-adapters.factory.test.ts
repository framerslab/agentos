import { EventEmitter, once } from 'node:events';
import type WebSocket from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { attemptUsageOf, grantCreditLot, reserveCompoundCredit } from '../../../safety/runtime/CompoundCreditLedger.js';
import { InMemoryCompoundCreditStore } from '../../../safety/runtime/CompoundCreditStore.js';
import { RATES } from '../../../safety/runtime/__tests__/compoundCreditLedger.contract.js';
import { TelephonyStreamTransport } from '../../channels/telephony/TelephonyStreamTransport.js';
import { TwilioMediaStreamParser } from '../../channels/telephony/parsers/TwilioMediaStreamParser.js';
import { VoiceAdapterManifestSchema } from '../../speech/VoiceAdapter.js';
import { adaptiveVadSessionAdapter, deepgramAuraStreamingTtsAdapter, deepgramStreamingSttAdapter, heuristicAudioEndpointAdapter } from '../adapters/index.js';
import { captureVoiceScope } from '../VoiceScopeContext.js';
import type { StartVoiceSession } from '../VoiceSessionFactory.js';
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
      for (let index = 1; index <= 32; index += 1) {
        receive({ event: 'media', media: { chunk: index, timestamp: (index - 1) * 20,
          payload: Buffer.alloc(160, index <= 6 ? 0x80 : 0xff).toString('base64') } });
      }
      const marks = () => sent.filter(({ event }) => event === 'mark');
      await vi.waitFor(() => expect(marks()).toHaveLength(1), { timeout: 3000 });
      expect(f.reasoning.send).toHaveBeenCalledOnce();
      expect(runtime.orchestrator.state).toBe('speaking');
      receive({ event: 'mark', mark: marks()[0]?.mark });
      await vi.waitFor(() => expect(runtime.orchestrator.state).toBe('listening'));

      const prompt = Promise.allSettled([runtime.orchestrator.pushToTTS('fixture prompt')]);
      await vi.waitFor(() => expect(marks()).toHaveLength(2));
      for (let index = 33; index <= 38; index += 1) {
        receive({ event: 'media', media: { chunk: index, timestamp: (index - 1) * 20,
          payload: Buffer.alloc(160, 0x80).toString('base64') } });
      }
      await vi.waitFor(() => expect(sent.filter(({ event }) => event === 'clear')).toHaveLength(1));
      receive({ event: 'mark', mark: marks()[1]?.mark });
      await prompt;
      await vi.waitFor(() => expect(runtime.orchestrator.state).toBe('listening'));

      await f.manager.requestEnd('scope-a', 'call-a', 'client_stop');
      for (let step = 0; step < 10; step += 1) await f.manager.advance('scope-a', 'call-a');
      expect(runtime.released).toBe(true);
    } finally { transport.close(); }
  }, 10_000);
});

describe('registered speech adapters in a funded carrier profile', () => {
  it('plays a recognized turn, fences an interruption and records final attempt usage', async () => {
    const { WebSocketServer } = await import('ws') as unknown as { WebSocketServer: typeof WebSocket.Server };
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const sttOpens = vi.fn();
    const ttsOpens = vi.fn();
    const drainedAudioMs = new Map<string, number>();
    const spokenCharacters = new Map<string, number>();
    server.on('connection', (socket, request) => {
      const attemptId = request.headers['x-request-id'];
      if (typeof attemptId !== 'string') { socket.terminate(); return; }
      const recognition = request.url?.startsWith('/v1/listen?') === true;
      if (recognition) sttOpens();
      else ttsOpens();
      let sentTranscript = false;
      let audioBytes = 0;
      socket.on('message', (data: Buffer, binary: boolean) => {
        if (recognition && binary) {
          audioBytes += data.length;
          if (!sentTranscript && sttOpens.mock.calls.length === 1) {
            sentTranscript = true;
            socket.send(JSON.stringify({ type: 'Results', channel_index: [0], duration: 0.02, start: 0,
              is_final: true, channel: { alternatives: [{ transcript: 'fixture request.', confidence: 1, words: [] }] } }));
          }
          return;
        }
        const { type, text } = JSON.parse(data.toString());
        if (type === 'CloseStream') {
          drainedAudioMs.set(attemptId, Math.ceil(audioBytes / 32_000 * 1000));
          socket.send(JSON.stringify({ type: 'Metadata', duration: audioBytes / 32_000 }));
          socket.close(1000);
        } else if (type === 'Speak') {
          spokenCharacters.set(attemptId, (spokenCharacters.get(attemptId) ?? 0) + text.length);
        } else if (type === 'Flush') {
          socket.send(Buffer.alloc(640));
          socket.send(JSON.stringify({ type: 'Flushed', sequence_id: 0 }));
        }
      });
    });
    const sent: Array<{ event: string; mark?: { name: string } }> = [];
    const carrier = Object.assign(new EventEmitter(), {
      send(data: Buffer | string, callback?: () => void) { sent.push(JSON.parse(data.toString())); callback?.(); },
      close: () => {},
    });
    const transport = new TelephonyStreamTransport(carrier, new TwilioMediaStreamParser({ protocol: 'carrier' }), {
      protocol: 'carrier', authorizeStart: () => true,
    });
    const receive = (message: object) => carrier.emit('message', JSON.stringify({ streamSid: 'stream', ...message }));
    const pcm = (index: number, speech: boolean) => receive({ event: 'media', media: { chunk: index, timestamp: (index - 1) * 20,
      payload: Buffer.alloc(160, speech ? 0x80 : 0xff).toString('base64') } });
    receive({ event: 'start', start: { streamSid: 'stream', callSid: 'carrier-call', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } } });
    try {
      const vad = adaptiveVadSessionAdapter();
      const endpoint = heuristicAudioEndpointAdapter();
      const f = await factoryFixture(undefined, {
        vad: { ...vad, manifest: { ...vad.manifest, providerId: 'vad', modelId: 'model-a', modelRevision: 'weights-a' } },
        endpoint: { ...endpoint, manifest: { ...endpoint.manifest, providerId: 'endpoint', modelId: 'model-a', modelRevision: 'weights-a' } },
      });
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const { request, ledger, holdId } = await registerFundedSpeech(f, origin);
      const { runtime } = await f.attach(transport, request);
      const sessionError = vi.fn();
      runtime.orchestrator.on('session_error', sessionError);
      for (let index = 1; index <= 32; index += 1) pcm(index, index <= 6);
      const marks = () => sent.filter(({ event }) => event === 'mark');
      await vi.waitFor(() => expect(marks()).toHaveLength(1), { timeout: 4000 });
      expect(sttOpens.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(ttsOpens).toHaveBeenCalledOnce();
      expect(f.reasoning.send).toHaveBeenCalledOnce();
      for (let index = 33; index <= 38; index += 1) pcm(index, true);
      await vi.waitFor(() => expect(sent.filter(({ event }) => event === 'clear')).toHaveLength(1));
      receive({ event: 'mark', mark: marks()[0]?.mark });
      await vi.waitFor(async () => {
        const call = await f.manager.get(request.scope.scopeId, request.scope.callId);
        expect(call?.endReason).toBeNull();
        expect(sessionError).not.toHaveBeenCalled();
        expect(runtime.orchestrator.state).toBe('listening');
        expect(sttOpens).toHaveBeenCalledTimes(3);
      }, { timeout: 4000 });

      await f.manager.requestEnd(request.scope.scopeId, request.scope.callId, 'client_stop');
      for (let step = 0; step < 10; step += 1) await f.manager.advance(request.scope.scopeId, request.scope.callId);
      expect(runtime.released).toBe(true);
      const recorded = await ledger.withTransaction((tx) => tx.listAttempts(holdId));
      expect(recorded).toHaveLength(5);
      expect(recorded.every((attempt) => attempt.state === 'recorded' && attempt.final)).toBe(true);
      const usage = new Map(recorded.map((attempt) => [attempt.attemptId, attemptUsageOf(attempt)]));
      expect(drainedAudioMs.size).toBe(3);
      expect([...drainedAudioMs.values()][1]).toBeGreaterThan(0);
      for (const [attemptId, durationMs] of drainedAudioMs) {
        expect(usage.get(attemptId)?.recognition_audio_ms).toBe(durationMs);
      }
      expect([...spokenCharacters.values()]).toEqual([5]);
      for (const [attemptId, characters] of spokenCharacters) {
        expect(usage.get(attemptId)?.synthesis_accepted_character).toBe(characters);
      }
    } finally {
      transport.close();
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);
});

async function registerFundedSpeech(f: Awaited<ReturnType<typeof factoryFixture>>, origin: string) {
  const { scope: base, agent } = f.request;
  const voice = { id: 'aura-2-arcas-en', revision: 'fixture' };
  const stt = deepgramStreamingSttAdapter({ origin, credentialRef: 'stt-credential', modelId: 'nova-2', modelRevision: 'fixture', languages: ['en'] });
  const tts = deepgramAuraStreamingTtsAdapter({ origin, credentialRef: 'tts-credential', modelId: 'aura-2', modelRevision: 'fixture', languages: ['en'], voices: [voice] });
  f.speech.registerVoiceAdapter(stt);
  f.speech.registerVoiceAdapter(tts);
  const scope = captureVoiceScope({ ...base, credentials: { resolve: async () => 'fixture-credential' }, policy: {
    ...base.policy, mode: 'provider', providers: [...base.policy.providers.filter(({ providerId }) => providerId !== 'stt' && providerId !== 'tts'),
      { providerId: stt.manifest.providerId, locality: 'remote', purposes: ['stt'], priceVersion: 'local' },
      { providerId: tts.manifest.providerId, locality: 'remote', purposes: ['tts'], priceVersion: 'local' }],
  } });
  const attempts = { maxAttempts: 12, perAttempt: { ...agent.reasoning.attemptLimits.perAttempt,
    recognition_audio_ms: 32_000, synthesis_accepted_character: 512 } };
  agent.reasoning.attemptLimits = attempts;
  agent.providerPolicy = { ...agent.providerPolicy, mode: 'provider', providerIds: scope.policy.providers.map(({ providerId }) => providerId) };
  agent.voice = voice;
  agent.stt = { ...agent.stt, providerId: stt.manifest.providerId, modelId: stt.manifest.modelId, modelRevision: 'fixture', credentialRef: 'stt-credential' };
  agent.tts = { ...agent.tts, providerId: tts.manifest.providerId, modelId: tts.manifest.modelId, modelRevision: 'fixture', credentialRef: 'tts-credential' };

  const ledger = new InMemoryCompoundCreditStore();
  const now = Date.now();
  const component = (unit: 'request' | 'millisecond' | 'character') => ({ customer: { unit, micro: 0, per: 1 }, supplier: { unit, micro: 0, per: 1 } });
  const rate = { ...RATES, version: 'local', components: { ...RATES.components, cached_input_token: RATES.components.input_token!,
    request: component('request'), recognition_audio_ms: component('millisecond'), synthesis_accepted_character: component('character') } };
  await grantCreditLot(ledger, { scopeId: scope.scopeId, lotId: 'fixture-lot', kind: 'paid', fundingRef: 'fixture-funding', principalMicro: 1_000_000, at: now });
  const reserved = await reserveCompoundCredit(ledger, { scopeId: scope.scopeId, operationId: scope.callId, kind: 'call',
    requestHash: 'carrier-fixture', rates: { primary: rate }, mediaComponent: 'media_second', durationSeconds: 60,
    attempts, supplierDailyCapMicro: 1_000_000_000, at: now, expiresAt: now + 600_000 });
  if (reserved.status !== 'reserved') throw new Error('fixture hold refused');
  const { holdId } = reserved.hold;
  await f.store.withTransaction(scope.scopeId, async (tx) => {
    const row = await tx.get('calls', scope.callId);
    if (!row) throw new Error('fixture call missing');
    row.value.reservationRef = holdId;
    row.value.call.attemptAllowance.limits = attempts;
    await tx.put('calls', scope.callId, row.value, row.version);
  });
  const request: StartVoiceSession = { ...f.request, scope, agent, funding: { kind: 'credit', store: ledger, holdId } };
  return { request, ledger, holdId };
}
