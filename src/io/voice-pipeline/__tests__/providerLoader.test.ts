import { describe, expect, it, vi } from 'vitest';
import { ExtensionManager } from '../../../extensions/ExtensionManager.js';
import { EXTENSION_KIND_STREAMING_STT } from '../../../extensions/types.js';
import { findSpeechProviderCatalogEntry } from '../../speech/providerCatalog.js';

type ModuleImporter = (specifier: string) => Promise<unknown>;
type Logger = { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

function localRow(id = 'fixture-local') {
  const provider = { providerId: id, isStreaming: false, startSession: vi.fn() };
  return {
    id, kind: 'stt' as const, local: true,
    load: vi.fn(async () => ({})),
    create: vi.fn(() => provider),
  };
}

// Resolve the feature at runtime so the tests-only revision reaches the test runner.
const loader = () => vi.importActual<{
  resolveStreamingProvider(
    id: string | { kind: 'stt' | 'tts'; id?: 'auto' },
    options: Record<string, unknown>,
    context: {
      env: Record<string, string | undefined>;
      importer?: ModuleImporter;
      registry?: ReadonlyMap<string, ReturnType<typeof localRow>>;
      extensionManager?: ExtensionManager;
      logger?: Logger;
      fallbackToLocal?: boolean;
    },
  ): Promise<unknown>;
}>('../providerLoader.js');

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
