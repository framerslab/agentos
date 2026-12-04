import { describe, expect, it, vi } from 'vitest';
import { ExtensionManager } from '../../../extensions/ExtensionManager.js';
import { EXTENSION_KIND_STREAMING_STT } from '../../../extensions/types.js';
import { findSpeechProviderCatalogEntry } from '../../speech/providerCatalog.js';
import { fakeMoonshine } from './moonshine-fakes.js';

type ModuleImporter = (specifier: string) => Promise<unknown>;

function localRow(id = 'fixture-local') {
  const provider = { providerId: id, isStreaming: false, startSession: vi.fn() };
  return {
    id, kind: 'stt' as const, local: true,
    load: vi.fn(async () => ({})),
    create: vi.fn(() => provider),
  };
}

const loader = () => vi.importActual<typeof import('../providerLoader.js')>('../providerLoader.js');

describe('catalogue streaming provider loader', () => {
  it('imports one provider module for the requested catalogue id', async () => {
    const { resolveStreamingProvider } = await loader();
    class FixtureDeepgram {
      readonly providerId = 'deepgram-streaming';
      readonly startSession = vi.fn();
    }
    const importer = vi.fn<ModuleImporter>(async () => ({ DeepgramStreamingSTT: FixtureDeepgram }));

    await expect(resolveStreamingProvider('deepgram-streaming', {}, {
      env: { DEEPGRAM_API_KEY: 'fixture' },
      importer,
    })).resolves.toMatchObject({
      id: 'deepgram-streaming', kind: 'stt', provider: expect.any(FixtureDeepgram),
    });
    expect(importer).toHaveBeenCalledExactlyOnceWith('./providers/DeepgramStreamingSTT.js');
  });

  it('uses a catalogue pack and returns the matching registered streaming provider', async () => {
    const { resolveStreamingProvider } = await loader();
    const manager = new ExtensionManager();
    const provider = { providerId: 'whisper-chunked', isStreaming: false, startSession: vi.fn() };
    const load = vi.spyOn(manager, 'loadPackFromPackage').mockImplementation(async (name) => {
      await manager.loadPackFromFactory({
        name,
        descriptors: [{ id: 'fixture-stt', kind: EXTENSION_KIND_STREAMING_STT, payload: provider }],
      });
      return { loaded: true, key: name, pack: { name } };
    });
    try {
      await expect(resolveStreamingProvider('whisper-chunked', {}, {
        env: { OPENAI_API_KEY: 'fixture' }, extensionManager: manager,
      })).resolves.toMatchObject({ id: 'whisper-chunked', kind: 'stt', provider });
      expect(load).toHaveBeenCalledOnce();
      expect(load.mock.calls[0]?.[0]).toBe('@framers/agentos-ext-streaming-stt-whisper');
    } finally {
      await manager.shutdown();
    }
  });

  it('reuses a matching active pack provider without loading its package', async () => {
    const { resolveStreamingProvider } = await loader();
    const manager = new ExtensionManager();
    const provider = { providerId: 'whisper-chunked', isStreaming: false, startSession: vi.fn() };
    await manager.loadPackFromFactory({
      name: 'fixture-pack',
      descriptors: [{ id: 'fixture-stt', kind: EXTENSION_KIND_STREAMING_STT, payload: provider }],
    });
    const load = vi.spyOn(manager, 'loadPackFromPackage').mockResolvedValue({
      loaded: false, skipped: false, reason: 'failed', error: new Error('Missing package'), sourceName: 'fixture',
    });
    try {
      await expect(resolveStreamingProvider('whisper-chunked', {}, {
        env: { OPENAI_API_KEY: 'fixture' }, extensionManager: manager,
      })).resolves.toMatchObject({ id: 'whisper-chunked', kind: 'stt', provider });
      expect(load).not.toHaveBeenCalled();
    } finally {
      await manager.shutdown();
    }
  });

  it('names the required key and package for an unavailable pack', async () => {
    const { resolveStreamingProvider } = await loader();
    const packageName = '@framers/agentos-ext-streaming-stt-whisper';
    await expect(resolveStreamingProvider('whisper-chunked', {}, { env: {} })).rejects.toMatchObject({
      name: 'VoiceProviderUnavailableError',
      tried: [{ id: 'whisper-chunked', reason: 'no-key' }],
      install: ['OPENAI_API_KEY', packageName],
    });
    await expect(resolveStreamingProvider('whisper-chunked', { apiKey: 'fixture' }, { env: {} })).rejects.toMatchObject({
      name: 'VoiceProviderUnavailableError',
      tried: [{ id: 'whisper-chunked', reason: 'load-failed' }],
      install: [packageName],
    });
  });

  it('selects a registered local fallback and reports the configured provider and reason', async () => {
    const { resolveStreamingProvider } = await loader();
    const local = localRow();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const importer = vi.fn<ModuleImporter>();
    const registry = new Map([[local.id, local]]);
    await expect(resolveStreamingProvider('deepgram-streaming', {}, {
      env: {}, registry, logger, importer,
    })).resolves.toMatchObject({ id: local.id, kind: 'stt', fellBackFrom: { id: 'deepgram-streaming', reason: 'no-key' } });
    expect(local.load).toHaveBeenCalledOnce();
    expect(importer).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledOnce();
    expect(JSON.stringify(logger.info.mock.calls)).toContain('no-key');
    expect(JSON.stringify(logger.info.mock.calls)).toContain(local.id);

    await expect(resolveStreamingProvider('deepgram-streaming', {}, {
      env: {}, registry, logger, fallbackToLocal: false,
    })).rejects.toMatchObject({
      name: 'VoiceProviderUnavailableError', kind: 'stt', requested: 'deepgram-streaming',
      install: expect.arrayContaining(['DEEPGRAM_API_KEY']),
    });
    expect(local.load).toHaveBeenCalledOnce();
  });

  it('lets a host supersede a core row', async () => {
    const { resolveStreamingProvider } = await loader();
    const local = localRow('deepgram-streaming');
    await expect(resolveStreamingProvider(local.id, {}, {
      env: {}, registry: new Map([[local.id, local]]),
    })).resolves.toMatchObject({ id: local.id, kind: 'stt', provider: { providerId: local.id } });
    expect(local.create).toHaveBeenCalledOnce();
  });

  it('selects the browser default only after its peer resolves', async () => {
    const { resolveStreamingProvider } = await loader();
    const peer = '@moonshine-ai/moonshine-wasm';
    const implementation = './providers/MoonshineBrowserSTT.js';
    const importer = vi.fn<ModuleImporter>(async (specifier) => {
      if (specifier === peer) return {};
      expect(specifier).toBe(implementation);
      return import('../providers/MoonshineBrowserSTT.js');
    });
    vi.stubGlobal('window', {});
    try {
      await expect(resolveStreamingProvider(undefined, {}, { env: {}, importer })).resolves.toMatchObject({
        kind: 'stt', id: 'moonshine-browser', provider: { providerId: 'moonshine-browser' },
      });
      expect(importer.mock.calls).toEqual([[peer], [implementation]]);

      importer.mockClear().mockRejectedValue(new Error('Missing browser peer'));
      await expect(resolveStreamingProvider(undefined, {}, { env: {}, importer })).rejects.toMatchObject({
        requested: 'auto', tried: [{ id: 'moonshine-browser', reason: 'probe-failed' }], install: [peer],
      });
      expect(importer).toHaveBeenCalledExactlyOnceWith(peer);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('opens a browser STT session with a host-supplied implementation and no peer import', async () => {
    const { resolveStreamingProvider } = await loader();
    const importer = vi.fn<ModuleImporter>(async (specifier) => {
      if (specifier !== './providers/MoonshineBrowserSTT.js') throw new Error('Missing package');
      return import('../providers/MoonshineBrowserSTT.js');
    });
    const selection = await resolveStreamingProvider('moonshine-browser', {
      moonshine: fakeMoonshine(), model: 'moonshine-small', thread: 'calling',
    }, { env: {}, importer });
    const session = await selection.provider.startSession();
    try {
      expect(selection.id).toBe('moonshine-browser');
      expect(importer).toHaveBeenCalledExactlyOnceWith('./providers/MoonshineBrowserSTT.js');
    } finally {
      await session.close();
    }
  });

  it('keeps resolving local providers when a pack and the first local module fail', async () => {
    const { resolveStreamingProvider } = await loader();
    const manager = new ExtensionManager();
    vi.spyOn(manager, 'loadPackFromPackage').mockResolvedValue({
      loaded: false, skipped: false, reason: 'failed', error: new Error('Pack rejected'), sourceName: 'fixture',
    });
    const broken = localRow('broken-local');
    broken.load.mockRejectedValue(new Error('Module rejected'));
    const fallback = localRow('working-local');
    const registry = new Map([[broken.id, broken], [fallback.id, fallback]]);
    const logger = { info: vi.fn(() => { throw new Error('Logger rejected'); }), warn: vi.fn(), error: vi.fn() };
    try {
      await expect(resolveStreamingProvider('whisper-chunked', { apiKey: 'fixture' }, {
        env: {}, registry, extensionManager: manager, logger,
      })).resolves.toMatchObject({
        kind: 'stt', id: fallback.id, fellBackFrom: { id: 'whisper-chunked', reason: 'load-failed' },
      });
      expect(broken.create).not.toHaveBeenCalled();
      expect(fallback.create).toHaveBeenCalledExactlyOnceWith({}, {});
      expect(logger.info).toHaveBeenCalledExactlyOnceWith('Streaming provider fallback', {
        requested: 'whisper-chunked', selected: fallback.id, reason: 'load-failed',
      });
    } finally {
      await manager.shutdown();
    }
  });

  it('accepts an explicit synthesis key and voice without loading any recognition provider', async () => {
    const { resolveStreamingProvider } = await loader();
    const importer = vi.fn<ModuleImporter>(async (specifier) => {
      expect(specifier).toBe('./providers/CartesiaStreamingTTS.js');
      return import('../providers/CartesiaStreamingTTS.js');
    });
    await expect(resolveStreamingProvider('cartesia-sonic-stream', { apiKey: 'fixture', voiceId: 'fixture-voice' }, {
      env: {}, importer,
    })).resolves.toMatchObject({ kind: 'tts', provider: { providerId: 'cartesia-sonic-stream' } });
    expect(importer).toHaveBeenCalledOnce();
  });
});

it('probes a key, optional peer and executable without contacting a speech service', async () => {
  const { probeSpeechProvider } = await vi.importActual<{
    probeSpeechProvider(entry: NonNullable<ReturnType<typeof findSpeechProviderCatalogEntry>> & {
      peers: readonly string[];
      binaries: readonly string[];
    }, options: {
      env: Record<string, string | undefined>;
      importer: ModuleImporter;
      which: (name: string) => Promise<boolean>;
    }): Promise<unknown>;
  }>('../../speech/probe.js');
  const entry = {
    ...findSpeechProviderCatalogEntry('deepgram-streaming')!,
    peers: ['fixture-peer'],
    binaries: ['fixture-decoder'],
  };
  const importer = vi.fn<ModuleImporter>().mockRejectedValueOnce(new Error('missing')).mockResolvedValueOnce({});
  const which = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);

  await expect(probeSpeechProvider(entry, { env: {}, importer, which })).resolves.toMatchObject({
    usable: false,
    missing: { keys: ['DEEPGRAM_API_KEY'], packages: ['fixture-peer'], binaries: ['fixture-decoder'] },
  });
  await expect(probeSpeechProvider(entry, {
    env: { DEEPGRAM_API_KEY: 'fixture' }, importer, which,
  })).resolves.toMatchObject({ usable: true, missing: { keys: [], packages: [], binaries: [] } });
});
