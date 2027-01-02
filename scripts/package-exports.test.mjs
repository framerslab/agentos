import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, '..');
const pkg = JSON.parse(readFileSync(resolve(pkgRoot, 'package.json'), 'utf8'));
const require = createRequire(import.meta.url);

test('package exports only point at shipped files', () => {
  const missing = [];

  for (const [subpath, target] of Object.entries(pkg.exports)) {
    const entries = typeof target === 'string' ? [target] : Object.values(target);
    for (const entry of entries) {
      if (typeof entry !== 'string') {
        continue;
      }
      if (entry.includes('*')) {
        continue;
      }
      if (entry === './package.json') {
        continue;
      }
      const absolutePath = resolve(pkgRoot, entry);
      if (!existsSync(absolutePath)) {
        missing.push(`${subpath} -> ${entry}`);
      }
    }
  }

  assert.deepEqual(missing, []);
});

test('every export key has at most one wildcard', () => {
  const invalid = Object.keys(pkg.exports).filter((key) => (key.match(/\*/g) ?? []).length > 1);
  assert.deepEqual(invalid, []);
});

test('the documented voice modules import by package name', async () => {
  const modules = [
    ['io/voice-platform', [
      'VoiceSessionFactory', 'CallCredentials', 'sealedVoiceCredentials', 'CallTransportBinding',
      'WebSocketCallServer', 'VoiceCallManager', 'CallMinuteMeter', 'SlotLimiter', 'ScopedVoiceMemory',
      'ReasoningProviderResolver', 'captureVoiceScope', 'VoiceToolRegistry', 'InMemoryVoiceStore', 'SqlVoiceStore',
    ]],
    ['io/voice-platform/contracts', ['ReasoningConfigSchema', 'buildVoicePlatformOpenApi']],
    ['io/voice-pipeline/livekit', [
      'LiveKitStreamTransport', 'LIVEKIT_TRANSPORT_DEFAULT_TOPIC', 'LiveKitAudioPublisher',
      'loadLiveKitPublishingRtc', 'LiveKitRoomAudioSource', 'loadLiveKitRtc',
    ]],
    ['io/hearing/livekit', ['LiveKitStreamTransport', 'LiveKitTranscriptionOutput', 'LiveKitRoomAudioSource']],
    ['io/voice-pipeline', ['VoicePipelineOrchestrator', 'scopeStreamingSTT', 'pullStreamingTTS', 'AdaptiveVadSession', 'defaultAudioEndpoint']],
    ['io/voice-platform/adapters', ['adaptiveVadSessionAdapter', 'heuristicAudioEndpointAdapter', 'deepgramStreamingSttAdapter', 'deepgramAuraStreamingTtsAdapter']],
    ['io/voice-pipeline/browser', ['isClientTextInputMessage']],
    ['io/speech', ['SpeechRuntime']],
    ['io/channels/telephony', ['CallManager']],
    ['memory/page-atlas', ['PageAtlas', 'PackedHybridView', 'preparePackedSession', 'outlineAccessibilityTree', 'checkControlPremise', 'verifyCitedQuotes', 'packMemoryItemsByTokens']],
  ];
  for (const [subpath, names] of modules) {
    const entry = await import(`@framers/agentos/${subpath}`);
    for (const name of names) {
      assert.ok(Object.hasOwn(entry, name), `${subpath} exports ${name}`);
    }
  }

  const livekit = await import('@framers/agentos/io/voice-pipeline/livekit');
  const hearing = await import('@framers/agentos/io/hearing/livekit');
  assert.equal(livekit.LiveKitStreamTransport, hearing.LiveKitStreamTransport);
});

/**
 * Errors a NodeNext consumer that checks every declaration (no skipLibCheck) meets in a dependency's own
 * declarations, which this package cannot change: each names the file it sits in and its error code.
 */
const DEPENDENCY_DECLARATION_ERRORS = [
  // None. An entry reads
  // { file: /node_modules\/<package>\/<path>\.d\.ts\(/, code: 'TS<n>' }.
];

test('the built declarations resolve their own relative imports under NodeNext', () => {
  // A relative import without its file's extension does not resolve under NodeNext: a consumer that checks the
  // declarations it reads (no skipLibCheck) gets TS2834 or TS2835 for each one. The consumer also reads the learning
  // layer's types at the root and at its subpath, which must be typed and one. The consumer sits inside the repository,
  // so @framers/agentos resolves to this checkout's build through its exports, as an installed copy does. Every other
  // compiler error fails the check too (a compiler that cannot run, a missing type library, an unresolved import),
  // except the errors listed in DEPENDENCY_DECLARATION_ERRORS, which sit in a dependency's own declarations.
  const work = mkdtempSync(resolve(pkgRoot, '.declarations-consumer-'));
  try {
    writeFileSync(resolve(work, 'package.json'), JSON.stringify({ name: 'declarations-consumer', private: true, type: 'module' }));
    writeFileSync(
      resolve(work, 'consumer.ts'),
      [
        "import type { ToolExecutionContext } from '@framers/agentos';",
        "import type { EmergentConfig } from '@framers/agentos/cognition/emergent';",
        "import type { LearningLayerHandle, LearningStore } from '@framers/agentos';",
        "import type { LearningStore as LearningStoreAtSubpath, LedgerEntry } from '@framers/agentos/cognition/learning';",
        "import type { EvidenceRecord } from '@framers/agentos/safety/claims';",
        "import type { BundleManifest, SignedReceipt, ActivationReceipt } from '@framers/agentos/safety/claims/tooling';",
        "import type { VoiceProviderLoaderEntry } from '@framers/agentos/io/voice-pipeline/loader';",
        "export type { VoiceScopeContext, VoiceStore } from '@framers/agentos/io/voice-platform';",
        "export type { VoiceCall } from '@framers/agentos/io/voice-platform/contracts';",
        "export type { LiveKitStreamTransportOptions } from '@framers/agentos/io/voice-pipeline/livekit';",
        "export type { SimulationClock, SocialRelationshipState, MultiTurnBanterExchange, OffScreenLifeCard } from '@framers/agentos/social-simulation';",
        "export type { FatigueEntry } from '@framers/agentos/cognition/social-simulation';",
        "export type { OutlineNode, OutlineOptions, PageOutlineResult, SettledPage, PreparedPackedSession, QuoteVerificationResult, PackedMemoryTextItem } from '@framers/agentos/memory/page-atlas';",
        'export type ClaimEvidenceConsumer = EvidenceRecord<BundleManifest | SignedReceipt<ActivationReceipt>>;',
        'type IsAny<T> = 0 extends 1 & T ? true : false;',
        "export const userContextIsTyped: IsAny<ToolExecutionContext['userContext']> = false;",
        'export type Config = EmergentConfig;',
        'export type VoiceLoaderFactory = VoiceProviderLoaderEntry["create"];',
        // The learning layer's types at the root are the subpath's own.
        'export const storeIsTyped: IsAny<LearningStore> = false;',
        'export const sameStore: [LearningStore] extends [LearningStoreAtSubpath] ? true : false = true;',
        "export const operatorSetIsTyped: [Awaited<ReturnType<LearningLayerHandle['operatorSet']>>] extends [LedgerEntry] ? true : false = true;",
        '',
      ].join('\n'),
    );
    let output = '';
    let exitCode = 0;
    try {
      output = execFileSync(
        process.execPath,
        [require.resolve('typescript/bin/tsc'), '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--strict',
          '--noEmit', '--types', 'node', 'consumer.ts'],
        { cwd: work, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      );
    } catch (error) {
      exitCode = typeof error.status === 'number' ? error.status : 1;
      output = `${error.stdout ?? ''}${error.stderr ?? ''}${error.status == null ? String(error.message ?? error) : ''}`;
    }
    const extensionless = output.split('\n').filter((line) => /error TS283[45]:/.test(line));
    assert.deepEqual(extensionless.slice(0, 20), [], `${extensionless.length} relative imports in the built declarations name no file`);
    assert.doesNotMatch(output, /consumer\.ts\(/, 'the consumer itself compiles');
    const errors = output.split('\n').filter((line) => /error TS\d+:/.test(line));
    const unlisted = errors.filter(
      (line) => !DEPENDENCY_DECLARATION_ERRORS.some(({ file, code }) => file.test(line) && line.includes(`error ${code}:`)),
    );
    assert.deepEqual(unlisted.slice(0, 20), [], `${unlisted.length} compiler errors outside the listed dependency errors`);
    // A compiler that exits with an error and prints no error line did not check the consumer.
    assert.ok(exitCode === 0 || errors.length > 0, `tsc exits with ${exitCode} and prints no error:\n${output.slice(0, 2000)}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('the segmentation module resolves at its own subpath, background removal included', async () => {
  assert.deepEqual(pkg.exports['./io/segmentation'], {
    import: './dist/io/segmentation/index.js',
    default: './dist/io/segmentation/index.js',
    types: './dist/io/segmentation/index.d.ts',
  });
  // The two-segment wildcard would map the subpath to dist/io/segmentation.js, which the build does not emit.
  const segmentation = await import('@framers/agentos/io/segmentation');
  assert.equal(typeof segmentation.ReplicateSegmentationProvider, 'function');
  assert.equal(typeof segmentation.FalBackgroundRemovalProvider, 'function');
  assert.equal(typeof segmentation.registerBackgroundRemovalProvider, 'function');
  assert.equal(segmentation.FAL_BIREFNET_MODEL, 'fal-ai/birefnet/v2');
});

test('the speech module resolves at its public subpath, Deepgram pre-recorded transcription included', async () => {
  assert.deepEqual(pkg.exports['./speech'], {
    import: './dist/io/speech/index.js',
    default: './dist/io/speech/index.js',
    types: './dist/io/speech/index.d.ts',
  });
  const speech = await import('@framers/agentos/speech');
  assert.equal(typeof speech.createSpeechRuntimeFromEnv, 'function');
  assert.equal(typeof speech.DeepgramBatchSTTProvider, 'function');
  // Both keys set: OpenAI registers first, so only the preferred order puts Deepgram ahead of it.
  const runtime = speech.createSpeechRuntimeFromEnv({ OPENAI_API_KEY: 'sk-exports-check', DEEPGRAM_API_KEY: 'dg-exports-check' });
  assert.equal(runtime.getSTT({ preferredIds: ['deepgram-batch', 'openai-whisper'] })?.id, 'deepgram-batch');
});

test('a consumer can select a local streaming provider from the loader entry', async () => {
  assert.deepEqual(pkg.exports['./io/voice-pipeline/loader'], {
    import: './dist/io/voice-pipeline/providerLoader.js',
    default: './dist/io/voice-pipeline/providerLoader.js',
    types: './dist/io/voice-pipeline/providerLoader.d.ts',
  });
  const { resolveStreamingProvider } = await import('@framers/agentos/io/voice-pipeline/loader');
  const provider = { providerId: 'fixture-local', startSession() {} };
  const row = { id: 'fixture-local', kind: 'tts', local: true, async load() { return {}; }, create: () => provider };
  const result = await resolveStreamingProvider({ kind: 'tts' }, {}, {
    env: {}, registry: new Map([[row.id, row]]),
  });
  assert.equal(result.provider, provider);
});

test('the voice session entry resolves independently from optional transport peers', async () => {
  const voice = await import('@framers/agentos/io/voice');
  assert.equal(typeof voice.createVoiceSession, 'function');
  assert.equal(typeof voice.registerVoiceProvider, 'function');
});

test('the telephony testing entry resolves without the test runner', async () => {
  const testing = await import('@framers/agentos/io/channels/telephony/testing');
  assert.equal(typeof testing.createFakeCall, 'function');
  assert.equal(typeof testing.FakeCarrierSocket, 'function');
  assert.equal(typeof testing.MockVoiceProvider, 'function');
  const socket = new testing.FakeCarrierSocket('plivo');
  const frames = [];
  socket.on('message', (frame) => frames.push(JSON.parse(frame)));
  socket.start();
  assert.equal(frames[0].event, 'start');
  assert.equal(frames[0].start.mediaFormat.encoding, 'audio/x-mulaw');
  // The fake LiveKit room ships too: its SIP caller presses a key as the room's event.
  const fake = new testing.FakeSipRoom();
  const pressed = [];
  fake.room.on(fake.rtc.RoomEvent.DtmfReceived, (code, digit, participant) => pressed.push([code, digit, participant.kind]));
  fake.pressKey('#');
  assert.deepEqual(pressed, [[11, '#', 3]]);
});

test('the IVR entry resolves and matches a menu offline', async () => {
  const ivr = await import('@framers/agentos/io/ivr');
  const matcher = ivr.createIvrMatcher({ support: { digits: '2', keywords: ['help'] } });
  assert.equal(matcher.matchDigits('2'), 'support');
  assert.deepEqual(await matcher.matchSpeech('two'), { choiceId: 'support', by: 'number-words' });
  assert.equal(typeof ivr.createDigitGather, 'function');
  assert.equal(typeof ivr.runGather, 'function');
  assert.equal(typeof ivr.runIvrFlow, 'function');
});

test('the Node device entry resolves without its optional audio peers', async () => {
  const device = await import('@framers/agentos/io/voice/node');
  assert.equal(typeof device.NodeAudioDeviceTransport, 'function');
  assert.equal(typeof device.loadNodeAudioBackend, 'function');
  await assert.rejects(device.loadNodeAudioBackend('pvrecorder', async () => { throw new Error('missing'); }), /@picovoice\/pvrecorder-node and @picovoice\/pvspeaker-node/);
});

test('the learning module resolves at its own subpath, as the emergent module does', async () => {
  assert.deepEqual(pkg.exports['./cognition/learning'], {
    import: './dist/cognition/learning/index.js',
    default: './dist/cognition/learning/index.js',
    types: './dist/cognition/learning/index.d.ts',
  });
  // The package resolves its own name through its exports, as a host's import does.
  const learning = await import('@framers/agentos/cognition/learning');
  assert.equal(typeof learning.createLearningLayer, 'function');
  assert.equal(typeof learning.deferLearnerSession, 'function');
  assert.equal(typeof learning.selfChangeRefusal, 'function');
});

test('the key probe resolves at its own subpath, as the other api modules do', async () => {
  assert.deepEqual(pkg.exports['./api/probeProviderKey'], {
    import: './dist/api/probeProviderKey.js',
    default: './dist/api/probeProviderKey.js',
    types: './dist/api/probeProviderKey.d.ts',
  });
  const probe = await import('@framers/agentos/api/probeProviderKey');
  assert.equal(typeof probe.probeProviderKey, 'function');
  assert.deepEqual([...probe.PROBEABLE_KEY_PROVIDERS], ['anthropic', 'openai', 'gemini', 'openrouter', 'requesty', 'groq', 'together', 'mistral', 'xai', 'venice', 'bf16', 'minimax', 'opper', 'voight', 'litellm']);
});

test('the per-trait personality directives resolve at the package root', async () => {
  const root = await import('@framers/agentos');
  assert.equal(typeof root.renderPersonalityDirectives, 'function');
  assert.deepEqual(
    root.renderPersonalityDirectives({ honesty: 0.95 }).map((d) => [d.trait, d.line !== null]),
    [['honesty', true], ['emotionality', false], ['extraversion', false], ['agreeableness', false], ['conscientiousness', false], ['openness', false]],
  );
});

test('the local reranker runs off-thread from the packed package', { skip: !process.env.CI, timeout: 60000 }, () => {
  // Place the unpacked candidate below the checkout so it can resolve dependencies already installed by CI.
  // Its own node_modules contains only the stand-in for the optional model backend, including inside the worker.
  const work = mkdtempSync(resolve(pkgRoot, '.local-rerank-consumer-'));
  try {
    const packed = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', work], {
      cwd: pkgRoot, encoding: 'utf8',
    }));
    assert.equal(packed.length, 1);
    // A package scope here prevents Node from resolving AgentOS as the checkout's self-reference.
    writeFileSync(resolve(work, 'package.json'), JSON.stringify({ name: 'rerank-consumer', private: true, type: 'module' }));
    const installed = resolve(work, 'node_modules/@framers/agentos');
    mkdirSync(installed, { recursive: true });
    execFileSync('tar', ['-xzf', resolve(work, packed[0].filename), '--strip-components=1', '-C', installed]);
    const stub = resolve(installed, 'node_modules/@huggingface/transformers');
    mkdirSync(stub, { recursive: true });
    writeFileSync(resolve(stub, 'package.json'), JSON.stringify({ type: 'module', exports: './index.mjs' }));
    copyFileSync(resolve(here, 'fixtures/local-rerank-transformers.mjs'), resolve(stub, 'index.mjs'));
    copyFileSync(resolve(here, 'fixtures/local-rerank-consumer.mjs'), resolve(work, 'consumer.mjs'));
    // Start an independent test runner. A nested runner skips its files when it inherits NODE_TEST_CONTEXT.
    const env = { ...process.env, RERANK_LOADS: resolve(work, 'loads.jsonl') };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'consumer.mjs'], {
      cwd: work, encoding: 'utf8', timeout: 20000, env,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^# pass 15$/m);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('a worker loads a native ONNX session alongside the host runtime', { skip: !process.env.CI, timeout: 30000 }, () => {
  const work = mkdtempSync(resolve(pkgRoot, '.local-rerank-native-'));
  try {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [resolve(here, 'fixtures/local-rerank-native-smoke.mjs'), work], {
      cwd: pkgRoot, encoding: 'utf8', timeout: 15000, env,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('the claims subpaths verify signed evidence read back from a sealed bundle', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { EvidenceClaimVerifier, allAuthorized, digestOf } = await import('@framers/agentos/safety/claims');
  const {
    activationAdapter, bundleManifest, evidenceKeys, InMemoryEvidenceObjectStore, readBackBundle,
    sealBundle, signReceipt,
  } = await import('@framers/agentos/safety/claims/tooling');

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keys = new Map([['follower', publicKey.export({ type: 'spki', format: 'pem' })]]);
  const at = '2026-01-01T00:00:00Z';
  const tuple = {
    commit: 'a'.repeat(40), registryDigest: digestOf('registry'), ingressDigest: digestOf('ingress'),
    configurationDigest: digestOf('configuration'), deployment: digestOf('deployment'),
  };
  const files = new Map([
    ['report.json', { body: Buffer.from('{"passed":true}'), contentType: 'application/json' }],
  ]);
  const store = new InMemoryEvidenceObjectStore();
  const manifest = bundleManifest({ repository: 'example/repo', commit: tuple.commit, runId: '1', attempt: 1, createdAt: at }, files);
  const { digest } = await sealBundle(store, 'evidence', manifest, files);
  assert.deepEqual(await readBackBundle(store, 'evidence', digest), { ok: true, manifest });
  const signingKey = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const signed = signReceipt({
    schema: 'activation/v1', bundle: digest, ...tuple, claimIds: ['example'], at, previous: null,
  }, 'follower', signingKey);
  const verifier = new EvidenceClaimVerifier({ adapters: [activationAdapter(keys, { ...tuple, bundle: digest })] });
  const claim = {
    claimId: 'example', sentenceDigest: digestOf('Example works'),
    requirements: [{ kind: 'activation', ref: 'run' }],
  };
  const check = async (payload) => allAuthorized(await verifier.verify([claim], [
    { kind: 'activation', ref: 'run', digest: digestOf(payload), payload },
  ]));
  assert.equal(await check({ signed }), true);
  assert.equal(await check({ signed: { ...signed, receipt: { ...signed.receipt, bundle: digestOf('other') } } }), false);
  const other = signReceipt({ ...signed.receipt, bundle: digestOf('other') }, 'follower', signingKey);
  assert.equal(await check({ signed: other }), false);

  const entry = manifest.entries[0];
  store.tamper(evidenceKeys.blob('evidence', entry.sha256), Buffer.from('{"passed":false}'));
  assert.equal((await readBackBundle(store, 'evidence', digest)).ok, false);
});

test('the overrides and the lock file keep transitive grpc-js, ws, mongodb, glob, and js-yaml above patched floors', () => {
  const overrides = pkg.pnpm?.overrides ?? {};
  assert.equal(overrides['@grpc/grpc-js'], '>=1.14.7');
  assert.equal(overrides['glob@^15.0.0'], '15.0.20');
  assert.equal(overrides['js-yaml@^3.0.0'], '3.15.3');
  assert.equal(overrides['js-yaml@^4.0.0'], '4.3.3');
  assert.equal(overrides['ws@<5.2.10'], '5.2.10');
  assert.equal(overrides['ws@^7.0.0'], '7.5.16');
  assert.equal(overrides['ws@^8.0.0'], '8.23.4');

  const lockfile = readFileSync(resolve(pkgRoot, 'pnpm-lock.yaml'), 'utf8');
  // Match top-level pnpm-lock.yaml package keys (`  '<name>@X.Y.Z(-pre)?(+build)?(peers)?':`)
  // and reject prereleases at the exact patched floor (`1.14.7-beta.1 < 1.14.7`).
  const meetsSemverFloor = ([major, minor, patch, prerelease], [floorMajor, floorMinor, floorPatch]) =>
    major > floorMajor ||
    (major === floorMajor && minor > floorMinor) ||
    (major === floorMajor && minor === floorMinor && patch > floorPatch) ||
    (major === floorMajor && minor === floorMinor && patch === floorPatch && !prerelease);

  const grpcVersions = [...lockfile.matchAll(/^  '@grpc\/grpc-js@(\d+)\.(\d+)\.(\d+)(-[^+':(\s]+)?(?:\+[^':(\s]+)?(?:\([^)]*\))?':$/gm)]
    .map(([, major, minor, patch, pre]) => [Number(major), Number(minor), Number(patch), Boolean(pre)]);
  assert.ok(grpcVersions.length > 0, 'pnpm-lock.yaml resolves @grpc/grpc-js');
  assert.equal(meetsSemverFloor([1, 14, 7, true], [1, 14, 7]), false);
  for (const entry of grpcVersions) {
    assert.ok(meetsSemverFloor(entry, [1, 14, 7]), `@grpc/grpc-js@${entry.slice(0, 3).join('.')} is below 1.14.7`);
  }

  // The glob CLI advisory applies only to >= 9.2.0 (< 15.0.14); legacy glob 7.x is unaffected.
  const modernGlobVersions = [...lockfile.matchAll(/^  '?glob@(\d+)\.(\d+)\.(\d+)(-[^+':(\s]+)?(?:\+[^':(\s]+)?(?:\([^)]*\))?'?:$/gm)]
    .map(([, major, minor, patch, pre]) => [Number(major), Number(minor), Number(patch), Boolean(pre)])
    .filter(([major, minor]) => major > 9 || (major === 9 && minor >= 2));
  assert.ok(modernGlobVersions.length > 0, 'pnpm-lock.yaml resolves modern glob');
  assert.equal(meetsSemverFloor([15, 0, 14, true], [15, 0, 14]), false);
  for (const entry of modernGlobVersions) {
    assert.ok(meetsSemverFloor(entry, [15, 0, 14]), `glob@${entry.slice(0, 3).join('.')} is in vulnerable >=9.2.0 <15.0.14 range`);
  }

  // `natural` brings the MongoDB driver in; 7.9.0 is the first release with no open advisory.
  const mongoVersions = [...lockfile.matchAll(/^  mongodb@(\d+)\.(\d+)\.(\d+)(-[^+':(\s]+)?(?:\+[^':(\s]+)?(?:\([^)]*\))?:$/gm)]
    .map(([, major, minor, patch, pre]) => [Number(major), Number(minor), Number(patch), Boolean(pre)]);
  assert.ok(mongoVersions.length > 0, 'pnpm-lock.yaml resolves mongodb');
  for (const entry of mongoVersions) {
    assert.ok(meetsSemverFloor(entry, [7, 9, 0]), `mongodb@${entry.slice(0, 3).join('.')} is below 7.9.0`);
  }
});
