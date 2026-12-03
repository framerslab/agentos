import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../digest';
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
    const receipt = { receipt: { schema: 'promotion/v1' }, keyId: 'ci-1', signature: 'x' };
    const key = await archiveReceipt(store, 'evidence', receipt);
    expect(key).toMatch(/^evidence\/receipts\/[0-9a-f]{64}\.json$/);
    const digest = 'b'.repeat(64);
    await addReference(store, 'evidence', { bundleDigest: digest, kind: 'serving', receiptDigest: sha256Hex('r'), at: '2026-01-01T00:00:00Z', released: null });
    expect(retentionState([{ bundleDigest: digest, kind: 'serving', receiptDigest: 'r', at: '2026-01-01T00:00:00Z', released: null }], new Date('2027-01-01T00:00:00Z'), 90).get(digest)).toEqual({ retained: true, until: null });
    const released = [{ bundleDigest: digest, kind: 'rollback' as const, receiptDigest: 'r', at: '2026-01-01T00:00:00Z', released: '2026-02-01T00:00:00Z' }];
    expect(retentionState(released, new Date('2026-03-01T00:00:00Z'), 90).get(digest)).toEqual({ retained: true, until: '2026-05-02T00:00:00.000Z' });
    expect(retentionState(released, new Date('2026-06-01T00:00:00Z'), 90).get(digest)).toEqual({ retained: false, until: '2026-05-02T00:00:00.000Z' });
  });
});
