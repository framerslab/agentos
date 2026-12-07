import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../digest';
import { signReceipt, type PromotionReceipt } from '../DeploymentEvidence';
import { addReference, archiveReceipt, bundleManifest, InMemoryEvidenceObjectStore, readBackBundle, retentionState, sealBundle } from '../EvidenceBundle';

const files = new Map([
  ['report.json', { body: new TextEncoder().encode('{"ok":true}'), contentType: 'application/json' }],
  ['captures/home-light.png', { body: new Uint8Array([137, 80, 78, 71]), contentType: 'image/png' }],
]);
const meta = { repository: 'example/repo', commit: 'c'.repeat(40), runId: '9', attempt: 1, createdAt: '2026-01-01T00:00:00Z' };

describe('evidence bundles', () => {
  it('seals a bundle by content, writes nothing twice, and reads it back intact', async () => {
    const store = new InMemoryEvidenceObjectStore();
    const manifest = bundleManifest(meta, files);
    expect(manifest.entries.map((e) => e.path)).toEqual(['captures/home-light.png', 'report.json']);
    const { digest } = await sealBundle(store, 'evidence', manifest, files);
    const again = await sealBundle(store, 'evidence', manifest, files);
    expect(again.digest).toBe(digest);
    expect(store.writes).toBe(3);
    expect(await readBackBundle(store, 'evidence', digest)).toEqual({ ok: true, manifest });
  });

  it('fails a read-back whose blob changed or is missing, and a seal whose stored blob is not its bytes', async () => {
    const store = new InMemoryEvidenceObjectStore();
    const manifest = bundleManifest(meta, files);
    const { digest } = await sealBundle(store, 'evidence', manifest, files);
    const report = manifest.entries.find((e) => e.path === 'report.json');
    store.tamper(`evidence/blobs/${report?.sha256 ?? ''}`, new TextEncoder().encode('{"ok":false}'));
    expect(await readBackBundle(store, 'evidence', digest)).toEqual({ ok: false, reason: 'report.json: the stored bytes are not the sealed bytes' });
    expect(await readBackBundle(store, 'evidence', 'f'.repeat(64))).toEqual({ ok: false, reason: 'no bundle under this digest' });
    await expect(sealBundle(store, 'evidence', manifest, files)).rejects.toThrow(/report.json/);
  });

  it('rejects manifests with a wrong length, missing files, or a malformed entry list', async () => {
    const store = new InMemoryEvidenceObjectStore();
    const manifest = bundleManifest(meta, files);
    const entries = manifest.entries.map((entry) => ({ ...entry, bytes: entry.bytes + 1 }));
    await expect(sealBundle(store, 'evidence', { ...manifest, entries }, files)).rejects.toThrow();
    await expect(sealBundle(store, 'evidence', { ...manifest, entries: [] }, files)).rejects.toThrow();
    expect(store.writes).toBe(0);

    const body = new TextEncoder().encode('{"entries":null}');
    const digest = sha256Hex(body);
    await store.putIfAbsent(`evidence/bundles/${digest}.json`, body, 'application/json');
    expect(await readBackBundle(store, 'evidence', digest)).toMatchObject({ ok: false });
  });

  it('expires a released reference even when its original version is still archived', () => {
    const digest = sha256Hex('bundle');
    const active = {
      bundleDigest: digest, kind: 'serving' as const, receiptDigest: sha256Hex('receipt'),
      at: '2026-01-01T00:00:00Z', released: null,
    };
    const released = { ...active, released: '2026-01-02T00:00:00Z' };
    const time = new Date('2026-01-04T00:00:00Z');
    const expired = { retained: false, until: '2026-01-03T00:00:00.000Z' };
    expect(retentionState([active, released], time, 1).get(digest)).toEqual(expired);
    expect(retentionState([released, active], time, 1).get(digest)).toEqual(expired);
    expect(retentionState([active, released, { ...active, at: '2026-01-03T00:00:00Z' }], time, 1).get(digest))
      .toEqual({ retained: true, until: null });
  });

  it('archives receipts by digest and keeps a bundle while a reference holds it, then for the grace days', async () => {
    const store = new InMemoryEvidenceObjectStore();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const keys = new Map([['ci-1', publicKey.export({ type: 'spki', format: 'pem' }).toString()]]);
    const promotion: PromotionReceipt = {
      schema: 'promotion/v1', repository: 'example/repo', workflow: 'promote', runId: '1', attempt: 1, upstream: { workflow: 'images', runId: '1' },
      targetSha: 'a'.repeat(40), evidenceRunId: '9', bundleDigest: 'b'.repeat(64), pointer: 'ready', pointerBefore: null, pointerAfter: 'a'.repeat(40),
      outcome: 'advanced', artifactDigest: 'a'.repeat(64), at: '2026-01-01T00:00:00Z', previous: null,
    };
    const key = await archiveReceipt(store, 'evidence', signReceipt(promotion, 'ci-1', privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), keys);
    expect(key).toMatch(/^evidence\/receipts\/promotion-v1\/[0-9a-f]{64}\/[0-9a-f]{64}\.json$/);
    await expect(archiveReceipt(store, 'evidence', { receipt: { schema: 'promotion/v1' }, keyId: 'ci-1', signature: 'x' })).rejects.toThrow('invalid receipt envelope');
    const digest = 'b'.repeat(64);
    await addReference(store, 'evidence', { bundleDigest: digest, kind: 'serving', receiptDigest: sha256Hex('r'), at: '2026-01-01T00:00:00Z', released: null });
    expect(retentionState([{ bundleDigest: digest, kind: 'serving', receiptDigest: 'r', at: '2026-01-01T00:00:00Z', released: null }], new Date('2027-01-01T00:00:00Z'), 90).get(digest)).toEqual({ retained: true, until: null });
    const released = [{ bundleDigest: digest, kind: 'rollback' as const, receiptDigest: 'r', at: '2026-01-01T00:00:00Z', released: '2026-02-01T00:00:00Z' }];
    expect(retentionState(released, new Date('2026-03-01T00:00:00Z'), 90).get(digest)).toEqual({ retained: true, until: '2026-05-02T00:00:00.000Z' });
    expect(retentionState(released, new Date('2026-06-01T00:00:00Z'), 90).get(digest)).toEqual({ retained: false, until: '2026-05-02T00:00:00.000Z' });
  });

  it('refuses a reference or a time that retention cannot read the same way on every host', async () => {
    const store = new InMemoryEvidenceObjectStore();
    const reference = { bundleDigest: 'b'.repeat(64), kind: 'serving' as const, receiptDigest: sha256Hex('r'), at: '2026-01-01T00:00:00Z', released: null };
    await expect(addReference(store, 'evidence', { ...reference, released: 'pending' })).rejects.toThrow('invalid retention reference');
    await expect(addReference(store, 'evidence', { ...reference, released: '2026-01-02T00:00:00' })).rejects.toThrow('invalid retention reference');
    await expect(addReference(store, 'evidence', { ...reference, bundleDigest: '../other' })).rejects.toThrow('invalid retention reference');
    expect(await store.list('evidence/')).toEqual([]);
    await addReference(store, 'evidence', { ...reference, released: '2026-01-02T00:00:00Z' });
    // Without an offset, Date.parse reads local time, so the verdict would depend on the host's time zone.
    expect(() => retentionState([{ ...reference, released: '2026-01-02T00:00:00' }], new Date('2026-01-03T04:00:00Z'), 1)).toThrow('invalid release time');
    expect(() => retentionState([{ ...reference, released: '1' }], new Date('2026-01-03T04:00:00Z'), 1)).toThrow('invalid release time');
    expect(() => retentionState([{ ...reference, at: '2026-01-01' }], new Date('2026-01-03T04:00:00Z'), 1)).toThrow('invalid reference time');
  });
});
