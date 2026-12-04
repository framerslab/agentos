import { adaptEndpointDetector } from './adaptEndpointDetector.js';
import { HeuristicEndpointDetector, type HeuristicEndpointDetectorOptions } from './HeuristicEndpointDetector.js';
import { copyAudioIdentity, sameVoiceGeneration, type AudioIdentity, type IAudioEndpointDetector,
  type VoiceGeneration } from './types.js';

/** Heuristic endpoint with a generation-specific stop operation. */
export interface DefaultAudioEndpoint extends IAudioEndpointDetector {
  fence(generation: VoiceGeneration): Promise<void>;
}

/** Builds the classical endpoint for a call and converts per-frame VAD classifications to transitions. */
export function defaultAudioEndpoint(initial: AudioIdentity, options: HeuristicEndpointDetectorOptions = {}): DefaultAudioEndpoint {
  const endpoint = adaptEndpointDetector(() => new HeuristicEndpointDetector(options), initial);
  const { pushAudio, pushVadEvent, pushTranscript, reset } = endpoint;
  let identity = copyAudioIdentity(initial);
  let speaking = false;
  let fenced = false;
  return Object.assign(endpoint, {
    async pushAudio(frame: Parameters<IAudioEndpointDetector['pushAudio']>[0]) {
      if (!fenced) await pushAudio(frame);
    },
    async pushVadEvent(event: Parameters<IAudioEndpointDetector['pushVadEvent']>[0]) {
      if (fenced || event.scopeId !== identity.scopeId || event.callId !== identity.callId || event.turnId !== identity.turnId ||
        !sameVoiceGeneration(event.generation, identity.generation) || event.type === 'silence') return;
      const started = event.type === 'speech_start';
      if (started === speaking) return;
      speaking = started;
      await pushVadEvent(event);
    },
    async pushTranscript(event: Parameters<IAudioEndpointDetector['pushTranscript']>[0]) {
      if (!fenced) await pushTranscript(event);
    },
    async reset(next: AudioIdentity) {
      if (next.scopeId !== identity.scopeId || next.callId !== identity.callId) throw new Error('foreign endpoint identity');
      if (fenced && sameVoiceGeneration(next.generation, identity.generation)) throw new Error('endpoint generation fenced');
      identity = copyAudioIdentity(next);
      speaking = false;
      fenced = false;
      await reset(identity);
    },
    async fence(generation: VoiceGeneration) {
      if (!sameVoiceGeneration(generation, identity.generation) || fenced) return;
      speaking = false;
      fenced = true;
      await reset(identity);
    },
  });
}
