/**
 * @fileoverview Partition-Equivalence and adversarial streaming boundary tests for
 * `guardStream`, `createGuardTransformStream`, and `StreamingPiiRedactor`.
 */
import { describe, expect, it } from 'vitest';
import {
  createGuardTransformStream,
  guardStream,
  StreamGuardBlockedError,
  StreamingPiiRedactor,
} from '../guardStream';
import { createPiiGuard, redactPii } from '../standalonePiiGuard';
import { createGuardPipeline } from '../createGuardPipeline';

const SYNTH_OPENAI_164 = ['sk', 'proj', '9kLmN0pQrStUvWxYz' + 'A'.repeat(139)].join('-');
const SYNTH_JWT_350 = [
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  'eyJzdWIiOiJ1c2VyXzQ5MjEiLCJzY29wZSI6ImFkbWluOmJpbGxpbmciLCJwYXlsb2FkIjoi' + 'Q'.repeat(210) + 'In0',
  'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
].join('.');
const SYNTH_DB_URI = [
  'postgresql',
  '://svc_migrator:',
  'SuperSecretDbPass2026!',
  '@prod-us-east-1.cluster-abcdef.rds.internal.local:5432/payments_prod?sslmode=require',
].join('');
const SYNTH_PEM = [
  '-----BEGIN ' + 'RSA PRIVATE KEY-----',
  'MIIEpAIBAAKCAQEA' + 'A'.repeat(180),
  'B'.repeat(180),
  '-----END ' + 'RSA PRIVATE KEY-----',
].join('\n');

async function* chunksOf(text: string, size: number): AsyncGenerator<string> {
  for (let i = 0; i < text.length; i += size) {
    yield text.slice(i, i + size);
  }
}

async function* seededRandomChunks(text: string, seed = 42): AsyncGenerator<string> {
  let state = seed >>> 0;
  let idx = 0;
  while (idx < text.length) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const step = 1 + (state % 7);
    yield text.slice(idx, idx + step);
    idx += step;
  }
}

async function collectGuardStream(
  source: AsyncIterable<string> | ReadableStream<string>,
  opts?: Parameters<typeof guardStream>[1],
): Promise<{ text: string; receipt: Awaited<ReturnType<typeof guardStream> extends AsyncGenerator<any, infer R, any> ? R : never> }> {
  const gen = guardStream(source, opts);
  const parts: string[] = [];
  while (true) {
    const step = await gen.next();
    if (step.done) {
      return { text: parts.join(''), receipt: step.value };
    }
    parts.push(step.value);
  }
}

describe('guardStream: Partition-Equivalence & adversarial streaming invariants', () => {
  it('enforces Partition-Equivalence across 1-char, 3-char, and seeded random splits for 164-char OpenAI keys, 350-char JWTs, DB URIs, PEM blocks, SSNs, and Luhn cards', async () => {
    const payload = [
      'Prefix prose before secrets.',
      `OpenAI: ${SYNTH_OPENAI_164}`,
      `JWT: ${SYNTH_JWT_350}`,
      `DB: ${SYNTH_DB_URI}`,
      `PEM:\n${SYNTH_PEM}`,
      'Billing SSN 123-45-6789 and card 4111-1111-1111-1111 with emoji 🚀🔒 end.',
    ].join('\n');

    const expected = redactPii(payload).text;

    for (const mode of ['1-char', '3-char', 'random'] as const) {
      const source =
        mode === '1-char'
          ? chunksOf(payload, 1)
          : mode === '3-char'
            ? chunksOf(payload, 3)
            : seededRandomChunks(payload, 1337);
      const { text, receipt } = await collectGuardStream(source);
      expect(text, `mode=${mode}`).toBe(expected);
      expect(receipt.secretCount).toBe(4);
      expect(receipt.piiCount).toBe(2);
    }
  });

  it('retains left context across chunk slices so cue-gated ROUTING_NUMBER and NPI still redact on 1-char splits (P0-1)', async () => {
    const padding = 'x'.repeat(280);
    const payload = `${padding} Wire routing number: 021000021 and Provider NPI 1234567893 ${padding}`;
    const expected = redactPii(payload).text;
    expect(expected).toContain('Wire routing number: [ROUTING_NUMBER]');
    expect(expected).toContain('Provider NPI [NPI]');

    const { text } = await collectGuardStream(chunksOf(payload, 1), { holdbackChars: 64 });
    expect(text).toBe(expected);
  });

  it('redacts unterminated PEM blocks at EOF instead of leaking raw key bytes on flush() (P0-4)', async () => {
    const truncatedPem = [
      'Config output:',
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQD1234567890',
    ].join('\n');

    const { text } = await collectGuardStream(chunksOf(truncatedPem, 2));
    expect(text).toBe('Config output:\n[PEM_PRIVATE_KEY_REDACTED]');
    expect(text).not.toContain('MIIEvQIBADAN');
  });

  it('fails closed on oversized PEM blocks (> maxBlockChars) and recovers cleanly when -----END...----- is split 1-char at a time (P0-3 & P1-7)', async () => {
    const giantPem = [
      'Start.',
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'K'.repeat(5000),
      '-----END ' + 'PRIVATE KEY-----',
      'Safe trailer after key.',
    ].join('\n');

    const { text, receipt } = await collectGuardStream(chunksOf(giantPem, 1), { maxBlockChars: 1024 });
    expect(text).toContain('Start.');
    expect(text).toContain('[PEM_PRIVATE_KEY_REDACTED]');
    expect(text).toContain('Safe trailer after key.');
    expect(text).not.toContain('KKKKKKKKKK');
    expect(receipt.overflowDrains).toBeGreaterThanOrEqual(1);
  });

  it('fails closed on oversized JWTs (> maxTokenChars) without leaking prefix bytes (P0-3)', async () => {
    const giantJwt =
      'Token: eyJhbGciOiJIUzI1NiJ9.' + 'eyJ' + 'A'.repeat(2600) + '.signaturePart1234567890 trailing text';
    const { text, receipt } = await collectGuardStream(chunksOf(giantJwt, 7), { maxTokenChars: 1024 });
    expect(text).toContain('Token: [JWT_BEARER_REDACTED]');
    expect(text).toContain(' trailing text');
    expect(text).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(receipt.overflowDrains).toBeGreaterThanOrEqual(1);
  });

  it('preserves UTF-16 surrogate pairs (emoji) without splitting code units', () => {
    const redactor = new StreamingPiiRedactor({ holdbackChars: 32 });
    const input = 'a'.repeat(31) + '🚀' + 'b'.repeat(40);
    const out1 = redactor.push(input);
    const out2 = redactor.flush();
    expect(out1 + out2).toBe(input);
    // Neither emitted chunk should end or start with an unpaired surrogate
    if (out1.length > 0) {
      const last = out1.charCodeAt(out1.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
  });

  it('supports Web ReadableStream and createGuardTransformStream via pipeThrough()', async () => {
    const payload = `Alert: key ${SYNTH_OPENAI_164} sent by dev@framers.dev`;
    const readable = new ReadableStream<string>({
      start(controller) {
        for (let i = 0; i < payload.length; i += 4) {
          controller.enqueue(payload.slice(i, i + 4));
        }
        controller.close();
      },
    });

    const transformed = readable.pipeThrough(createGuardTransformStream());
    const reader = transformed.getReader();
    const out: string[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(value);
    }
    expect(out.join('')).toBe('Alert: key [OPENAI_KEY_REDACTED] sent by [EMAIL]');
  });

  it('emits audit counts without mutating chunks in dry-run mode', async () => {
    const pii = createPiiGuard({ mode: 'dry-run' });
    const payload = 'Contact ops@acme.io now.';
    const { text, receipt } = await collectGuardStream(chunksOf(payload, 3), { pii, mode: 'dry-run' });
    expect(text).toBe(payload);
    expect(receipt.mode).toBe('dry-run');
    expect(receipt.piiCount).toBe(1);
  });

  it('never slices off an unclosed PEM header after an ENV_SECRET_ASSIGNMENT prefix (P0-2.1)', async () => {
    const payload = `PRIVATE_KEY="${SYNTH_PEM}"`;
    const expected = redactPii(payload).text;
    const { text } = await collectGuardStream(chunksOf(payload, 1), { holdbackChars: 64 });
    expect(text).toBe(expected);
    expect(text).not.toContain('MIIEpAIBAAKCAQEA');
  });

  it('never creates synthetic word-boundary card false positives across long numeric IDs (P0-2.2)', async () => {
    const payload = `id=8888888884111111111111111 ${'y'.repeat(300)}`;
    const expected = redactPii(payload).text;
    expect(expected).toBe(payload);
    const { text } = await collectGuardStream(chunksOf(payload, 1), { holdbackChars: 64 });
    expect(text).toBe(payload);
  });

  it('runs in linear time (< 100 ms) on 100 KB adversarial non-matching input (P2-1)', () => {
    const blob = 'a'.repeat(100_000);
    const t0 = performance.now();
    const res = redactPii(blob);
    const elapsed = performance.now() - t0;
    expect(res.text).toBe(blob);
    expect(elapsed).toBeLessThan(100);
  });

  it('preserves all original bytes on oversized PEM blocks and tokens in dry-run mode', async () => {
    const giantPem = [
      'Before.',
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'K'.repeat(5000),
      '-----END ' + 'PRIVATE KEY-----',
      'After.',
    ].join('\n');
    const { text, receipt } = await collectGuardStream(chunksOf(giantPem, 7), {
      mode: 'dry-run',
      maxBlockChars: 1024,
    });
    expect(text).toBe(giantPem);
    expect(receipt.overflowDrains).toBeGreaterThanOrEqual(1);
  });

  it('preserves trailing punctuation and text immediately after a drained oversized token', async () => {
    const giantKey = `Key: ${['sk', 'proj', 'A'.repeat(2100)].join('-')}.foo bar`;
    const { text, receipt } = await collectGuardStream(chunksOf(giantKey, 13), {
      maxTokenChars: 512,
    });
    expect(text).toBe('Key: [OPENAI_KEY_REDACTED].foo bar');
    expect(receipt.overflowDrains).toBeGreaterThanOrEqual(1);
  });

  it('rejects before emitting sensitive text when onDetect is block', async () => {
    const payload = `Safe intro then secret ${SYNTH_OPENAI_164} tail`;
    await expect(
      collectGuardStream(chunksOf(payload, 3), { onDetect: 'block' }),
    ).rejects.toBeInstanceOf(StreamGuardBlockedError);
  });

  it('retains incomplete emails under small holdback, prevents token-rewind email splits, gates overflow by category, and observes AbortSignal while waiting', async () => {
    // 1. Small holdback (32) + long domain email split before .com
    const redactor = new StreamingPiiRedactor({ holdbackChars: 32 });
    const part1 = redactor.push(`alice@${'b'.repeat(40)}`);
    const part2 = redactor.push('.com done');
    const part3 = redactor.flush();
    expect(part1 + part2 + part3).toBe('[EMAIL] done');

    // 2. Token-boundary rewind must not slice inside alice@acme.io followed by -xxx...
    const dashPayload = `alice@acme.io-${'x'.repeat(300)}`;
    const dashOut = await collectGuardStream(chunksOf(dashPayload, 400));
    expect(dashOut.text).toBe(`[EMAIL]-${'x'.repeat(300)}`);

    // 3. Excluded JWT category must not trigger JWT overflow block
    const emailOnlyPii = createPiiGuard({ categories: ['EMAIL'] });
    const jwtLike = `eyJ${'A'.repeat(260)}`;
    const jwtIgnored = await collectGuardStream(chunksOf(jwtLike, 16), {
      pii: emailOnlyPii,
      maxTokenChars: 256,
      onDetect: 'block',
    });
    expect(jwtIgnored.text).toBe(jwtLike);

    // 4. AbortSignal interrupts a hanging ReadableStream read immediately
    const ac = new AbortController();
    const hanging = new ReadableStream<string>({
      start() {
        // never enqueues or closes
      },
    });
    const gen = guardStream(hanging, { signal: ac.signal });
    const nextPromise = gen.next();
    ac.abort(new Error('cancelled-mid-read'));
    await expect(nextPromise).rejects.toThrow('cancelled-mid-read');
  });
});

describe.each([
  ['guardStream', guardStream],
  ['a pipeline with filtering off', createGuardPipeline({ pii: false }).guardStream],
])('%s and its source', (_name, guard) => {
  const long = 'Hello '.repeat(100);

  it('leaves a source whose return() never settles', async () => {
    let told = false;
    const source: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false, value: long }),
        return: () => { told = true; return new Promise(() => undefined); },
      }),
    };
    for await (const text of guard(source)) {
      expect(text.startsWith('Hello')).toBe(true);
      break;
    }
    await Promise.resolve();
    expect(told).toBe(true);
  });

  it("gives the source's own error, whatever its return() does", async () => {
    const source: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => { throw new Error('source failed'); },
        return: () => { throw new Error('return failed'); },
      }),
    };
    await expect(guard(source).next()).rejects.toThrow('source failed');
  });

  it("follows a signal that is no instance of this realm's AbortSignal", async () => {
    const target = new EventTarget();
    const signal = {
      aborted: false,
      reason: undefined as unknown,
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
    };
    const source = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<string>>(() => undefined) }) };
    const next = guard(source, { signal: signal as unknown as AbortSignal }).next();
    signal.aborted = true;
    signal.reason = new Error('stopped elsewhere');
    target.dispatchEvent(new Event('abort'));
    await expect(next).rejects.toThrow('stopped elsewhere');
  });

  it("stops listening to such a signal once the stream has ended", async () => {
    const target = new EventTarget();
    const removed: string[] = [];
    const signal = {
      aborted: false,
      reason: undefined as unknown,
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: (type: string, listener: EventListener) => {
        removed.push(type);
        target.removeEventListener(type, listener);
      },
    };
    const source = (async function* () { yield 'Hello'; })();
    for await (const text of guard(source, { signal: signal as unknown as AbortSignal })) expect(text).toBe('Hello');
    expect(removed).toContain('abort');
  });

  it('ends when the source fires the signal itself and then waits', async () => {
    const caller = new AbortController();
    const source: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          caller.abort(new Error('stopped by the source'));
          return new Promise<never>(() => undefined);
        },
      }),
    };
    await expect(guard(source, { signal: caller.signal }).next()).rejects.toThrow('stopped by the source');
  });

  it('ends a web read that waits when the signal fires, and cancels the stream', async () => {
    const caller = new AbortController();
    let cancelled: unknown;
    const source = new ReadableStream<string>({ cancel(reason) { cancelled = reason; } });
    const next = guard(source, { signal: caller.signal }).next();
    const reason = new Error('chat closed');
    caller.abort(reason);
    await expect(next).rejects.toBe(reason);
    expect(cancelled).toBe(reason);
    expect(source.locked).toBe(false);
  });
});
