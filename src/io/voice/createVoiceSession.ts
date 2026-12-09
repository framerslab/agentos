import { EventEmitter } from 'node:events';
import { createLogger } from '../../core/logging/loggerFactory.js';
import type { ILogger } from '../../core/logging/ILogger.js';
import type { ExtensionManager } from '../../extensions/ExtensionManager.js';
import { EXTENSION_KIND_CALL_CAPABILITY, EXTENSION_KIND_ENDPOINT_DETECTOR } from '../../extensions/types.js';
import { CallCapabilityUnavailableError, type CallCapabilityPayload, type CallMediaPath, type CallOutputAudioEvent } from '../channels/telephony/capabilities.js';
import { TERMINAL_CALL_STATES } from '../channels/telephony/types.js';
import type { TransportDtmfEvent } from '../voice-pipeline/dtmf.js';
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
import type { CapturedTurn, IBargeinHandler, IEndpointDetector, IStreamTransport } from '../voice-pipeline/types.js';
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

/** The package of a capability pack listed in `capabilities`: a capability's name (`call-hold`) is its curated package. */
function capabilityPackage(entry: string): string {
  return entry.startsWith('@') || entry.includes('/') ? entry : `@framers/agentos-ext-${entry}`;
}

/**
 * A session's phone capabilities: once the session is open (`attach`) it is its call's media path until it closes, and
 * `capability()` loads the listed packs once, registers the extension manager's call capabilities on the call's manager,
 * and asks it for the capability.
 */
function sessionCapabilities(config: VoiceSessionConfig, logger: ILogger) {
  const call = config.call;
  const listed = [...new Set((config.capabilities ?? []).map(capabilityPackage))];
  let session: VoiceSession | undefined;
  let loading: Promise<{ extensions?: ExtensionManager; missing: readonly string[] }> | undefined;
  // The extension manager the session made for its packs, when the host gave none: the session shuts it down.
  let owned: ExtensionManager | undefined;
  let tornDown = false;
  let stopWatching: (() => void) | undefined;
  const load = async () => {
    let extensions = config.extensionManager;
    if (!extensions && listed.length) {
      const { ExtensionManager } = await import('../../extensions/ExtensionManager.js');
      extensions = new ExtensionManager();
      owned = extensions;
    }
    const missing: string[] = [];
    if (extensions) {
      for (const name of listed) {
        const outcome = await extensions.loadPackFromPackage(name);
        if (outcome.loaded || (outcome.skipped && outcome.reason === 'already_loaded')) continue;
        missing.push(name);
        try { logger.warn('Call capability pack unavailable', { package: name }); } catch { /* Diagnostics are advisory. */ }
      }
    }
    return { extensions, missing };
  };
  // Read afresh after each wait: the session can close while a pack loads.
  const closed = (): boolean => !session || session.state === 'closed';
  const callLive = (): boolean => {
    const record = call?.manager.getCall(call.callId);
    return record !== undefined && !TERMINAL_CALL_STATES.has(record.state);
  };
  // The manager the session made is shut down once the session has closed and its call has ended (a capability made
  // from its packs is the call's until then), after a load still under way. A host's own manager is the host's.
  const teardown = (): void => {
    if (tornDown || config.extensionManager || !closed() || callLive()) return;
    tornDown = true;
    stopWatching?.();
    const pending = loading ?? Promise.resolve(undefined);
    void pending.catch(() => undefined).then(() => owned?.shutdown()).catch(() => undefined);
  };
  const capability = async (name: string): Promise<unknown> => {
    if (closed()) throw new Error('The voice session is closed');
    if (!call) throw new CallCapabilityUnavailableError(name, 'unsupported-transport');
    if (!loading) {
      const started = load();
      loading = started;
      // A load that failed outright is tried again on the next use.
      started.catch(() => { if (loading === started) loading = undefined; });
    }
    const { extensions, missing } = await loading;
    if (closed()) throw new Error('The voice session is closed');
    // Packs the host loads into the extension manager after the session opened count too.
    for (const descriptor of extensions?.getRegistry<CallCapabilityPayload>(EXTENSION_KIND_CALL_CAPABILITY).listActive() ?? []) {
      call.manager.registerCapability(descriptor.payload);
    }
    try {
      const api = await call.manager.useCapability(call.callId, name);
      // A session closed while the capability was created gives it to no one; the call keeps it.
      if (closed()) throw new Error('The voice session is closed');
      return api;
    } catch (error) {
      if (error instanceof CallCapabilityUnavailableError && error.reason === 'not-installed' && error.package === undefined) {
        // The listed package for the capability, by its name, is the one to install.
        const pack = missing.find((entry) => entry.endsWith(`/${name}`) || entry.endsWith(`-${name}`));
        if (pack) throw new CallCapabilityUnavailableError(name, 'not-installed', pack);
      }
      throw error;
    }
  };
  return {
    capability: capability as VoiceSession['capability'],
    /**
     * Attaches the open session to its call as the call's media path: its transport, its speech, the caller's keys,
     * and the session's audio taps, the caller's audio always and the agent's audio when the pipeline reports it.
     */
    attach(opened: VoiceSession, taps: Pick<VoicePipelineOrchestrator, 'onInboundAudio' | 'onOutboundAudio' | 'reportsOutboundAudio'>): void {
      session = opened;
      if (call && listed.length && !config.extensionManager) {
        stopWatching = call.manager.on((event) => {
          if (event.callId === call.callId && (event.type === 'call:ended' || event.type === 'call:error')) teardown();
        });
        opened.once('close', teardown);
      }
      const kind = call?.media ?? (config.transport.kind === 'livekit' ? 'livekit' : config.transport.kind === 'telephony' ? 'carrier-stream' : undefined);
      if (!call || !kind || opened.state === 'closed') return;
      const transport = opened.transport;
      const path: CallMediaPath = {
        kind,
        // The transport, as the path's contract has it; the session speaks through say().
        handle: transport,
        // Read as a capability reads the path: a LiveKit transport links its participant once it joins.
        get participantIdentity(): string | undefined {
          const identity = (transport as { participantIdentity?: unknown }).participantIdentity;
          return typeof identity === 'string' ? identity : undefined;
        },
        say: (text) => opened.say(text),
        onDtmf: (listener: (event: TransportDtmfEvent) => void) => {
          transport.on('dtmf', listener);
          return () => { transport.off('dtmf', listener); };
        },
        onInboundAudio: (listener) => taps.onInboundAudio(listener),
        // The agent's audio is reported only where its playback is acknowledged chunk by chunk.
        ...(taps.reportsOutboundAudio ? { onOutboundAudio: (listener: (event: CallOutputAudioEvent) => void) => taps.onOutboundAudio(listener) } : {}),
      };
      const detach = call.manager.attachCallMedia(call.callId, path);
      opened.once('close', detach);
    },
  };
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
    const capabilities = sessionCapabilities(config, logger);
    const voiceSession: VoiceSession = Object.assign(session, {
      say: (text: string, options?: { allowInterruptions?: boolean }) => pipeline.say(text, options),
      interrupt: () => pipeline.interrupt(),
      commitUserTurn: () => { if (session.state === 'listening') endpoint.commit(); },
      clearUserTurn: () => pipeline.clearUserTurn(),
      setAudioEnabled: (enabled: boolean) => pipeline.setAudioEnabled(enabled),
      captureTurns: (onTurn: (turn: CapturedTurn) => void) => pipeline.captureTurns(onTurn),
      startUserTurn: () => {
        // A reply speaking or still being prepared gives way to the user's turn.
        if (session.state === 'speaking' || session.state === 'processing') void pipeline.interrupt().catch(() => {});
        pipeline.clearUserTurn();
        pipeline.setAudioEnabled(true);
      },
      capability: capabilities.capability,
    });
    capabilities.attach(voiceSession, pipeline);
    if (wake) {
      // The wake word opens a turn; one heard while the session was starting opens it now.
      wake.ready(voiceSession);
      // The transport waits for the word again once a reply has ended on its own (played out, or ended with nothing to
      // say), not when the user cut it: a user who spoke over the reply or opened a turn is still talking.
      const device = wake.device;
      let userSpeaking = false;
      let cutByUser = false;
      voiceSession.on('user_state_changed', ({ newState }) => { userSpeaking = newState === 'speaking'; });
      // The user cut the reply: a cancel the user's speech decided (a final with words after a pause, speech past the
      // handler's limit, even measured at 0 ms) or the user's typed text. A cancel no user input decided (`cause:
      // 'other'`: a synthesis failure, or the host's interrupt()) is not the user's cut.
      voiceSession.on('barge_in', ({ action, cause }) => { if (action === 'cancel' && cause !== 'other') cutByUser = true; });
      const startUserTurn = voiceSession.startUserTurn;
      voiceSession.startUserTurn = () => {
        if (voiceSession.state !== 'listening') cutByUser = true;
        // A turn opened by hand is heard without the word; the word is needed again once the reply to it has ended.
        device.disarmWake();
        startUserTurn();
      };
      // With the microphone's audio disabled the agent ends a reply `idle` rather than `listening`; either ends it.
      voiceSession.on('agent_state_changed', ({ oldState, newState }) => {
        if (oldState !== 'speaking' && oldState !== 'thinking') return;
        if (newState !== 'listening' && newState !== 'idle') return;
        const cut = cutByUser || userSpeaking;
        cutByUser = false;
        if (!cut) device.armWake();
      });
    }
    return voiceSession;
  } catch (error) {
    if (transport.state !== 'closed' && transport.state !== 'closing') await transport.close();
    throw error;
  }
}
