import { EventEmitter } from 'node:events';
import { createLogger } from '../../core/logging/loggerFactory.js';
import { EXTENSION_KIND_ENDPOINT_DETECTOR } from '../../extensions/types.js';
import { AcousticEndpointDetector } from '../voice-pipeline/AcousticEndpointDetector.js';
import { HardCutBargeinHandler } from '../voice-pipeline/HardCutBargeinHandler.js';
import { HeuristicEndpointDetector } from '../voice-pipeline/HeuristicEndpointDetector.js';
import { defaultCapabilities } from '../voice-pipeline/HealthyProvider.js';
import { SoftFadeBargeinHandler } from '../voice-pipeline/SoftFadeBargeinHandler.js';
import { VoicePipelineOrchestrator } from '../voice-pipeline/VoicePipelineOrchestrator.js';
import { StreamingSTTChain } from '../voice-pipeline/providers/StreamingSTTChain.js';
import { StreamingTTSChain } from '../voice-pipeline/providers/StreamingTTSChain.js';
import { resolveStreamingProvider, VOICE_PROVIDER_TABLE, VoiceProviderUnavailableError, type ResolveStreamingProviderContext } from '../voice-pipeline/providerLoader.js';
import { findSpeechProviderCatalogEntry } from '../speech/providerCatalog.js';
import type { IBargeinHandler, IEndpointDetector, IStreamTransport } from '../voice-pipeline/types.js';
import type { WebSocketLike } from '../voice-pipeline/WebSocketStreamTransport.js';
import { ManualEndpointDetector } from './ManualEndpointDetector.js';
import { snapshotVoiceProviders } from './registry.js';
import type { VoiceSession, VoiceSessionConfig, VoiceTransportConfig, VoiceTurnHandling } from './types.js';

/** Retains the first carrier messages while the selected providers open. */
function prepareCarrierSocket(raw: WebSocketLike) {
  const frames: Array<Buffer | string> = [];
  let size = 0;
  let live = false;
  let closed = raw.readyState >= 2;
  const socket = Object.assign(new EventEmitter(), {
    readyState: raw.readyState,
    send: (frame: Buffer | string, callback?: (error?: Error) => void) => raw.send(frame, callback),
    close: (code?: number, reason?: string) => {
      release();
      raw.close(code, reason);
    },
  });
  Object.defineProperties(socket, {
    readyState: { get: () => raw.readyState },
    bufferedAmount: { get: () => (raw as WebSocketLike & { bufferedAmount?: number }).bufferedAmount },
  });
  function onMessage(frame: Buffer | string): void {
    if (live) {
      socket.emit('message', frame);
    } else if (!closed && (typeof frame === 'string' || Buffer.isBuffer(frame))) {
      const bytes = Buffer.byteLength(frame);
      if (frames.length < 8 && size + bytes <= 262144) {
        size += bytes;
        frames.push(frame);
      }
    }
  }
  function onClose(): void {
    closed = true;
    release();
    if (live) socket.emit('close');
  }
  function onError(): void {
    closed = true;
    if (live) socket.emit('error', new Error('Carrier media socket failed'));
  }
  function release(): void {
    raw.off('message', onMessage).off('close', onClose).off('error', onError);
  }
  raw.on('message', onMessage).on('close', onClose).on('error', onError);
  return {
    socket,
    release,
    replay() {
      live = true;
      if (closed) socket.emit('close');
      else for (const frame of frames.splice(0)) socket.emit('message', frame);
    },
  };
}

async function openTransport(config: VoiceTransportConfig, options: VoiceSessionConfig): Promise<IStreamTransport> {
  switch (config.kind) {
    case 'transport':
      return config.transport;
    case 'livekit': {
      const [{ LiveKitStreamTransport }, { loadLiveKitRtc }] = await Promise.all([
        import('../voice-pipeline/LiveKitStreamTransport.js'),
        import('../hearing/LiveKitRoomAudioSource.js'),
      ]);
      const rtc = await loadLiveKitRtc(options.importer);
      const transportOptions = {
        room: config.room, sampleRate: 16000, participant: config.participant ?? 'first',
        closeOnDisconnect: config.closeOnDisconnect, textInput: config.textInput,
        transcriptionOutput: config.transcriptionOutput, rtc, logger: options.logger,
        publisher: {
          playout: config.playout ?? 'native', sampleRate: 48000 as const, maxBytes: 1_048_576,
          maxDurationMs: 2000, receiptTimeoutMs: 5000,
        },
      };
      if (config.playout === 'participant') {
        const { ParticipantPlayoutTransport } = await import('./ParticipantPlayoutTransport.js');
        return new ParticipantPlayoutTransport(transportOptions);
      }
      return new LiveKitStreamTransport(transportOptions);
    }
    case 'websocket': {
      const { WebSocketStreamTransport } = await import('../voice-pipeline/WebSocketStreamTransport.js');
      return new WebSocketStreamTransport(config.socket, { sampleRate: 16000, ...config.config });
    }
    case 'webrtc': {
      const { WebRTCStreamTransport } = await import('../voice-pipeline/WebRTCStreamTransport.js');
      const transport = new WebRTCStreamTransport(config.peerConnection, config.config ?? { sampleRate: 16000 });
      transport.on('audio_frame', frame => transport.emit('audio', frame));
      transport.on('control', message => transport.emit('message', message));
      transport.on('disconnected', () => transport.emit('close'));
      try {
        await transport.initialize();
        return transport;
      } catch (error) {
        await transport.close();
        throw error;
      }
    }
    case 'device': {
      const { NodeAudioDeviceTransport, loadNodeAudioBackend } = await import('./node/index.js');
      const backend = await loadNodeAudioBackend(config.backend, options.importer);
      const transport = new NodeAudioDeviceTransport(backend, { leadMs: config.leadMs, wake: config.wake });
      try {
        await transport.open();
        return transport;
      } catch (error) {
        await backend.release().catch(() => {});
        throw error;
      }
    }
    case 'telephony': {
      if (typeof config.authorizeStart !== 'function') throw new Error('Carrier stream authorization is required');
      const { TelephonyStreamTransport } = await import('../channels/telephony/TelephonyStreamTransport.js');
      const parser = await (config.carrier === 'twilio'
        ? import('../channels/telephony/parsers/TwilioMediaStreamParser.js').then(m => new m.TwilioMediaStreamParser({ protocol: 'carrier' }))
        : config.carrier === 'telnyx'
          ? import('../channels/telephony/parsers/TelnyxMediaStreamParser.js').then(m => new m.TelnyxMediaStreamParser({ protocol: 'carrier' }))
          : import('../channels/telephony/parsers/PlivoMediaStreamParser.js').then(m => new m.PlivoMediaStreamParser({ protocol: 'carrier' })));
      return new TelephonyStreamTransport(config.socket, parser, { protocol: 'carrier', authorizeStart: config.authorizeStart });
    }
  }
}

async function speechProviders(kind: 'stt' | 'tts', ids: readonly string[] | undefined, context: ResolveStreamingProviderContext) {
  const choices = (ids?.length ? ids : ['auto']).map(id => {
    const separator = id.indexOf(':');
    return separator < 0 ? { id } : { id: id.slice(0, separator), model: id.slice(separator + 1) };
  });
  const isLocal = (id: string) => id === 'auto' || (context.registry?.get(id) ?? VOICE_PROVIDER_TABLE.get(id) ?? findSpeechProviderCatalogEntry(id))?.local === true;
  const ordered = [...choices.filter(({ id }) => !isLocal(id)), ...choices.filter(({ id }) => isLocal(id))];
  const selected: Awaited<ReturnType<typeof resolveStreamingProvider>>[] = [];
  const seen = new Set<string>();
  const errors: VoiceProviderUnavailableError[] = [];
  for (const { id, model } of ordered) {
    const key = JSON.stringify([id, model]);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const result = await resolveStreamingProvider({ kind, id }, model ? { model } : {}, { ...context, fallbackToLocal: false });
      selected.push(result);
    } catch (error) {
      if (!(error instanceof VoiceProviderUnavailableError)) throw error;
      errors.push(error);
    }
  }
  if (!selected.length && choices.length === 1 && choices[0]?.id !== 'auto') {
    return [await resolveStreamingProvider({ kind, id: choices[0]?.id }, choices[0]?.model ? { model: choices[0].model } : {}, context)];
  }
  if (!selected.length) {
    try {
      selected.push(await resolveStreamingProvider({ kind }, {}, context));
    } catch (error) {
      if (!(error instanceof VoiceProviderUnavailableError)) throw error;
      throw new VoiceProviderUnavailableError(kind, 'auto', [...errors.flatMap(e => e.tried), ...error.tried], [...errors.flatMap(e => e.install), ...error.install]);
    }
  }
  if (errors.length && isLocal(selected[0]!.id) && !choices.every(({ id }) => isLocal(id))) {
    try { context.logger?.info('Streaming provider fallback'); } catch { /* A diagnostic cannot prevent opening. */ }
  }
  return selected;
}

async function makeEndpoint(config: VoiceSessionConfig): Promise<ManualEndpointDetector> {
  const detection = config.turnHandling?.turnDetection ?? 'heuristic';
  const { minSilenceMs, maxSilenceMs } = config.turnHandling?.endpointing ?? {};
  if (detection === 'manual' || detection === 'stt') return new ManualEndpointDetector(detection);
  if (detection === 'acoustic') {
    return new ManualEndpointDetector(new AcousticEndpointDetector({
      significantPauseThresholdMs: minSilenceMs, utteranceEndThresholdMs: maxSilenceMs,
    }));
  }
  const heuristic = new HeuristicEndpointDetector({ silenceTimeoutMs: maxSilenceMs ?? minSilenceMs });
  if (detection === 'semantic') {
    const manager = config.extensionManager;
    const specifier = '@framers/agentos-ext-endpoint-semantic';
    const classify = config.turnHandling?.classifyEndpoint;
    const warn = () => {
      try { config.logger?.warn('Semantic endpoint unavailable, using heuristic detection'); } catch { /* Diagnostics are advisory. */ }
    };
    try {
      if (manager) {
        const registry = manager.getRegistry<(() => IEndpointDetector) | IEndpointDetector>(EXTENSION_KIND_ENDPOINT_DETECTOR);
        const find = () => registry.listActive().find(entry => entry.id === 'endpoint-detector-semantic' || entry.metadata?.mode === 'semantic');
        if (!find()) await manager.loadPackFromPackage(specifier);
        const detector = find()?.payload;
        if (typeof detector === 'function') return new ManualEndpointDetector(detector());
      }
      if (classify) {
        const importer = config.importer ?? ((id: string) => import(/* webpackIgnore: true */ /* @vite-ignore */ id));
        const pack = await importer(specifier) as {
          createSemanticEndpointDetector(call: (prompt: string) => Promise<string>): IEndpointDetector;
        };
        let degraded = false;
        const endpoint: ManualEndpointDetector = new ManualEndpointDetector(pack.createSemanticEndpointDetector(async (prompt) => {
          try {
            return await Promise.resolve().then(() => classify(prompt));
          } catch {
            if (!degraded) {
              degraded = true;
              warn();
              endpoint.useFallback(heuristic);
            }
            return 'INCOMPLETE';
          }
        }));
        return endpoint;
      }
    } catch {
      // A missing or unavailable semantic detector leaves the classical choice usable.
    }
    warn();
  }
  return new ManualEndpointDetector(heuristic);
}

function makeBargein(config?: VoiceTurnHandling['interruption']): IBargeinHandler {
  if (config?.mode === 'off') return { mode: 'soft-fade', handleBargein: () => ({ type: 'ignore' }) };
  if (config?.mode === 'hard-cut') return new HardCutBargeinHandler({ minSpeechMs: config.minSpeechMs });
  return new SoftFadeBargeinHandler({ ignoreMs: config?.minSpeechMs });
}

function priority(index: number) {
  return { priority: index, capabilities: defaultCapabilities(), healthCheck: async () => ({ ok: true }) };
}

/** Opens a voice session with the selected room or media transport and typed turn events. */
export async function createVoiceSession(config: VoiceSessionConfig): Promise<VoiceSession> {
  const carrier = config.transport.kind === 'telephony' ? prepareCarrierSocket(config.transport.socket) : undefined;
  try {
    const transport = carrier && config.transport.kind === 'telephony'
      ? { ...config.transport, socket: carrier.socket }
      : config.transport;
    return await startVoiceSession({ ...config, transport }, carrier?.replay);
  } catch (error) {
    carrier?.release();
    throw error;
  }
}

async function startVoiceSession(config: VoiceSessionConfig, replayCarrier?: () => void): Promise<VoiceSession> {
  const logger = config.logger ?? createLogger('voice-session');
  const context = { extensionManager: config.extensionManager, importer: config.importer, logger, registry: snapshotVoiceProviders() };
  const [stt, tts, endpoint] = await Promise.all([
    speechProviders('stt', config.stt, context),
    speechProviders('tts', config.tts, context),
    makeEndpoint({ ...config, logger }),
  ]);
  const pipeline = new VoicePipelineOrchestrator({
    stt: stt[0]!.id, tts: tts[0]!.id, voice: config.voice, language: config.language, format: 'pcm',
    bargeIn: config.turnHandling?.interruption?.mode === 'off' ? 'disabled' : undefined,
  }, logger);
  const recognition = new StreamingSTTChain(stt.flatMap((choice, index) => choice.kind === 'stt' ? [{
    ...priority(index), providerId: choice.provider.providerId, isStreaming: choice.provider.isStreaming,
    startSession: choice.provider.startSession.bind(choice.provider),
  }] : []), { enableMidUtteranceFailover: true, onProviderFailover: () => pipeline.reportRecognitionFailover() });
  const synthesis = new StreamingTTSChain(tts.flatMap((choice, index) => choice.kind === 'tts' ? [{
    ...priority(index), providerId: choice.provider.providerId, startSession: choice.provider.startSession.bind(choice.provider),
  }] : []), { enableMidSynthesisFailover: true, allowReplayAfterAudio: false });
  const bargeinHandler = makeBargein(config.turnHandling?.interruption);
  const transport = await openTransport(config.transport, { ...config, logger });
  // A wake word heard before the session exists is remembered, and opens the turn once it does.
  let wake: { device: IStreamTransport & { armWake(): void; disarmWake(): void }; ready(session: VoiceSession): void } | undefined;
  if (config.transport.kind === 'device' && config.transport.wake) {
    const device = transport as IStreamTransport & { armWake(): void; disarmWake(): void };
    let session: VoiceSession | undefined;
    let early = false;
    device.on('wake', () => { if (session) session.startUserTurn(); else early = true; });
    wake = { device, ready: (opened) => { session = opened; if (early) opened.startUserTurn(); } };
  }
  try {
    if (transport.state === 'closed' || transport.state === 'closing') throw new Error('Voice transport closed during startup');
    const opening = pipeline.startSession(transport, config.agent, {
      streamingSTT: recognition, streamingTTS: synthesis, endpointDetector: endpoint, bargeinHandler,
    });
    replayCarrier?.();
    const session = await opening;
    if (session.state === 'closed') throw new Error('Voice transport closed during startup');
    const voiceSession: VoiceSession = Object.assign(session, {
      say: (text: string, options?: { allowInterruptions?: boolean }) => pipeline.say(text, options),
      interrupt: () => pipeline.interrupt(),
      commitUserTurn: () => { if (session.state === 'listening') endpoint.commit(); },
      clearUserTurn: () => pipeline.clearUserTurn(),
      setAudioEnabled: (enabled: boolean) => pipeline.setAudioEnabled(enabled),
      startUserTurn: () => {
        // A reply speaking or still being prepared gives way to the user's turn.
        if (session.state === 'speaking' || session.state === 'processing') void pipeline.interrupt().catch(() => {});
        pipeline.clearUserTurn();
        pipeline.setAudioEnabled(true);
      },
    });
    if (wake) {
      // The wake word opens a turn; one heard while the session was starting opens it now.
      wake.ready(voiceSession);
      // The transport waits for the word again once a reply has ended on its own (played out, or ended with nothing to
      // say), not when the user cut it: a user who spoke over the reply or opened a turn is still talking.
      const device = wake.device;
      let userSpeaking = false;
      let cutByUser = false;
      // Set while the host's own interrupt() runs: the reply it cuts was not cut by the user.
      let hostCut = false;
      // What the agent does, and whether the user has spoken over the reply it is preparing or speaking.
      let agentState = 'listening';
      let spokeOver = false;
      voiceSession.on('user_state_changed', ({ newState }) => {
        userSpeaking = newState === 'speaking';
        if (userSpeaking && (agentState === 'speaking' || agentState === 'thinking')) spokeOver = true;
      });
      // The user's speech cut the reply (a final with words after a pause, or speech past the handler's limit). A
      // cancel with no speech over the reply, such as a synthesis failure's, is not the user's cut.
      voiceSession.on('barge_in', ({ action }) => { if (action === 'cancel' && spokeOver && !hostCut) cutByUser = true; });
      const startUserTurn = voiceSession.startUserTurn;
      voiceSession.startUserTurn = () => {
        if (voiceSession.state !== 'listening') cutByUser = true;
        // A turn opened by hand is heard without the word; the word is needed again once the reply to it has ended.
        device.disarmWake();
        startUserTurn();
      };
      const interrupt = voiceSession.interrupt;
      voiceSession.interrupt = () => {
        hostCut = true;
        try { return interrupt(); } finally { hostCut = false; }
      };
      // With the microphone's audio disabled the agent ends a reply `idle` rather than `listening`; either ends it.
      voiceSession.on('agent_state_changed', ({ oldState, newState }) => {
        agentState = newState;
        if (oldState !== 'speaking' && oldState !== 'thinking') return;
        if (newState !== 'listening' && newState !== 'idle') return;
        const cut = cutByUser || userSpeaking;
        cutByUser = false;
        spokeOver = false;
        if (!cut) device.armWake();
      });
    }
    return voiceSession;
  } catch (error) {
    if (transport.state !== 'closed' && transport.state !== 'closing') await transport.close();
    throw error;
  }
}
