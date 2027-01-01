/**
 * @file unsupportedOptions.ts
 * The refusals of agent options a runtime cannot honour: one typed error per option, naming the option, the runtime
 * that refused it and the runtime that applies it. `gmi()` and `agent()` throw them at construction, so no such
 * option is accepted and left unapplied.
 */
import { AgentOptionUnsupportedError, type AgentRuntimeName } from '../errors.js';

/** The options `gmi()` refuses, with the runtime that applies each and how. */
const REFUSED_ON_GMI: Record<'voice' | 'avatar' | 'channels', { supportedOn: AgentRuntimeName[]; howTo: string }> = {
  voice: {
    supportedOn: ['legacy'],
    howTo: 'agent() on its default runtime applies voice.session through voiceSession(), and VoiceSessionFactory runs a voice call around any agent.',
  },
  avatar: {
    supportedOn: ['legacy'],
    howTo: 'agent() on its default runtime keeps the avatar binding.',
  },
  channels: {
    supportedOn: ['full'],
    howTo: 'the full runtime (AgentOS.create()) loads channel adapters from its extension packs, and the host routes their messages through a ChannelRouter.',
  },
};

/** The options `gmi()` refuses when set. */
export const OPTIONS_REFUSED_ON_GMI = Object.keys(REFUSED_ON_GMI) as Array<keyof typeof REFUSED_ON_GMI>;

/**
 * The error `gmi()` and `agent({ runtime: 'gmi' })` throw for an option the GMI path cannot honour.
 *
 * @param option - `voice`, `avatar` or `channels`.
 * @returns The typed error: its `supportedOn` names the runtime that applies the option.
 */
export function refusedOnGmi(option: keyof typeof REFUSED_ON_GMI): AgentOptionUnsupportedError {
  const { supportedOn, howTo } = REFUSED_ON_GMI[option];
  return new AgentOptionUnsupportedError({
    message: `gmi(): '${option}' is not available on the GMI path; ${howTo}`,
    option,
    runtime: 'gmi',
    supportedOn,
    howTo,
  });
}

/**
 * The error `agent()` throws on its default runtime for `extensions`: that runtime has no extension manager, so the
 * packs would load nothing.
 */
export function extensionsRefusedOnLegacy(): AgentOptionUnsupportedError {
  const howTo = "set runtime: 'gmi' (or use gmi()) to load the packs for this agent, or pass them to the full runtime as AgentOS.create({ extensionManifest }).";
  return new AgentOptionUnsupportedError({
    message: `agent(): 'extensions' is not available on the default runtime; ${howTo}`,
    option: 'extensions',
    runtime: 'legacy',
    supportedOn: ['gmi', 'full'],
    howTo,
  });
}
