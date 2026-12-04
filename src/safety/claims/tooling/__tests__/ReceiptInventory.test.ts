import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../digest';
import { archiveReceipt, evidenceKeys, InMemoryEvidenceObjectStore } from '../EvidenceBundle';
import { receiptDigest, receiptNamespace, signReceipt, type ActivationReceipt, type DeploymentReceipt } from '../DeploymentEvidence';
import { migrateFlatReceipts, readReceiptInventory, orderedReceiptChain } from '../ReceiptInventory';

const pair = generateKeyPairSync('ed25519');
const pub = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const priv = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const keys = new Map([['one', pub], ['two', pub]]);
const first: DeploymentReceipt = { schema: 'deployment/v1', service: 'example', commit: 'a'.repeat(40), executableDigest: 'e', configurationDigest: 'c', routeDigest: 'r', promotion: 'p', bundleDigest: 'b', evidenceRunId: '1', outcome: 'deployed', at: '2026-01-01T00:00:00Z', previous: null };
const after = (receipt: DeploymentReceipt, at: string, change: Partial<DeploymentReceipt> = {}): DeploymentReceipt => ({ ...receipt, ...change, at, previous: receiptDigest(receipt) });
const writeRaw = async (store: InMemoryEvidenceObjectStore, envelope: unknown) => {
  const bytes = Buffer.from(canonicalJson(envelope));
  await store.putIfAbsent(evidenceKeys.receipt('example', sha256Hex(bytes)), bytes);
};

it('reads signed objects by envelope hash and sorts a complete chain', async () => {
  const store = new InMemoryEvidenceObjectStore();
  const a = signReceipt(first, 'one', priv);
  const b = signReceipt(after(first, '2026-01-01T00:01:00Z'), 'one', priv);
  await archiveReceipt(store, 'example', b, keys); await archiveReceipt(store, 'example', a, keys);
  expect(orderedReceiptChain(await readReceiptInventory(store, 'example', keys))).toEqual([a, b]);
});

it('refuses wrong object keys, signatures, conflicting envelopes and gaps', async () => {
  const a = signReceipt(first, 'one', priv);
  const wrong = new InMemoryEvidenceObjectStore();
  await wrong.putIfAbsent(evidenceKeys.receipt('example', 'f'.repeat(64)), Buffer.from(canonicalJson(a)));
  await expect(readReceiptInventory(wrong, 'example', keys)).rejects.toThrow('receipt_bytes');
  const bad = new InMemoryEvidenceObjectStore();
  await writeRaw(bad, { ...a, signature: 'bad' });
  await expect(readReceiptInventory(bad, 'example', keys)).rejects.toThrow('receipt_signature');
  const conflict = new InMemoryEvidenceObjectStore();
  await archiveReceipt(conflict, 'example', a);
  await archiveReceipt(conflict, 'example', signReceipt(first, 'two', priv));
  await expect(readReceiptInventory(conflict, 'example', keys)).rejects.toThrow('receipt_conflict');
  expect(() => orderedReceiptChain([a, signReceipt({ ...first, at: '2026-01-01T00:02:00Z', previous: 'f'.repeat(64) }, 'one', priv)])).toThrow('receipt_predecessor');
  const invalid = new InMemoryEvidenceObjectStore();
  const envelope = { receipt: { ...first, at: '2026-02-30T00:00:00Z' }, keyId: 'one' };
  const signature = sign(null, Buffer.from(canonicalJson(envelope)), pair.privateKey).toString('base64');
  await writeRaw(invalid, { ...envelope, signature });
  await expect(readReceiptInventory(invalid, 'example', keys)).rejects.toThrow('receipt_time');
  const misplaced = new InMemoryEvidenceObjectStore();
  const elsewhere = Buffer.from(canonicalJson(signReceipt({ ...first, service: 'other' }, 'one', priv)));
  await misplaced.putIfAbsent(evidenceKeys.receipt('example', sha256Hex(elsewhere), receiptNamespace(first)), elsewhere);
  await expect(readReceiptInventory(misplaced, 'example', keys)).rejects.toThrow('receipt_key');
});

it('orders a chain by its links when linked receipts share an instant or carry inverted times', () => {
  const a = signReceipt(first, 'one', priv);
  // A failed deployment and its restoration written in the same second.
  const same = signReceipt(after(first, first.at, { outcome: 'restored' }), 'one', priv);
  expect(orderedReceiptChain([same, a])).toEqual([a, same]);
  // A runner clock 300 ms behind its predecessor's.
  const base = { ...first, at: '2026-01-01T00:00:00.500Z' };
  const skewed = signReceipt(after(base, '2026-01-01T00:00:00.200Z'), 'one', priv);
  expect(orderedReceiptChain([skewed, signReceipt(base, 'one', priv)])).toEqual([signReceipt(base, 'one', priv), skewed]);
});

it('refuses a second successor of one predecessor in the store, and a fork handed to the chain', async () => {
  const store = new InMemoryEvidenceObjectStore();
  const a = signReceipt(first, 'one', priv);
  const left = signReceipt(after(first, '2026-01-01T00:00:00.200Z', { commit: 'b'.repeat(40) }), 'one', priv);
  const right = signReceipt(after(first, '2026-01-01T00:00:00.400Z', { commit: 'c'.repeat(40) }), 'one', priv);
  await archiveReceipt(store, 'example', a, keys);
  await archiveReceipt(store, 'example', left, keys);
  await expect(archiveReceipt(store, 'example', right, keys)).rejects.toThrow('receipt_fork');
  // A retry of the receipt that holds the claim succeeds.
  await archiveReceipt(store, 'example', left, keys);
  expect(orderedReceiptChain(await readReceiptInventory(store, 'example', keys))).toEqual([a, left]);
  expect(() => orderedReceiptChain([a, left, right])).toThrow('receipt_fork');
});

it('refuses to archive what the reader would refuse', async () => {
  const store = new InMemoryEvidenceObjectStore();
  await expect(archiveReceipt(store, 'example', { receipt: { schema: 'promotion/v1' }, keyId: 'ci-1', signature: 'x' })).rejects.toThrow('invalid receipt envelope');
  const other = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  await expect(archiveReceipt(store, 'example', signReceipt(first, 'one', other), keys)).rejects.toThrow('the signature does not match the receipt');
  await expect(archiveReceipt(store, 'example', signReceipt(first, 'nine', priv), keys)).rejects.toThrow('the signing key is not pinned');
  expect(await store.list('example/')).toEqual([]);
});

describe('chain-scoped reads', () => {
  it('reads one chain past a prefix-wide limit, and an empty prefix or chain as no receipts', async () => {
    const store = new InMemoryEvidenceObjectStore();
    expect(await readReceiptInventory(store, 'example', keys)).toEqual([]);
    const a = signReceipt(first, 'one', priv);
    const b = signReceipt(after(first, '2026-01-01T00:01:00Z'), 'one', priv);
    const elsewhere = signReceipt({ ...first, service: 'other' }, 'one', priv);
    for (const signed of [a, b, elsewhere]) await archiveReceipt(store, 'example', signed, keys);
    await expect(readReceiptInventory(store, 'example', keys, 2)).rejects.toThrow('receipt_inventory');
    const namespace = receiptNamespace(first);
    expect(orderedReceiptChain(await readReceiptInventory(store, 'example', keys, { limit: 2, namespace }))).toEqual([a, b]);
    expect(await readReceiptInventory(store, 'example', keys, { namespace: { schema: 'promotion/v1', name: 'ready' } })).toEqual([]);
  });
});

describe('chain claims', () => {
  it('lets independent activation bundles of one tuple each start a chain', async () => {
    const store = new InMemoryEvidenceObjectStore();
    const activation: ActivationReceipt = { schema: 'activation/v1', bundle: 'b1', commit: 'a'.repeat(40), registryDigest: 'r', ingressDigest: 'i', configurationDigest: 'c', deployment: 'd', claimIds: ['c1'], at: first.at, previous: null };
    await archiveReceipt(store, 'example', signReceipt(activation, 'one', priv), keys);
    await archiveReceipt(store, 'example', signReceipt({ ...activation, bundle: 'b2', claimIds: ['c2'] }, 'one', priv), keys);
    await expect(archiveReceipt(store, 'example', signReceipt({ ...activation, claimIds: ['c3'] }, 'one', priv), keys)).rejects.toThrow('receipt_fork');
    expect(await readReceiptInventory(store, 'example', keys, { namespace: receiptNamespace(activation) })).toHaveLength(2);
  });

  it('completes an interrupted archive so the chain continues', async () => {
    const store = new InMemoryEvidenceObjectStore();
    const a = signReceipt(first, 'one', priv);
    const left = signReceipt(after(first, '2026-01-01T00:01:00Z', { commit: 'b'.repeat(40) }), 'one', priv);
    await archiveReceipt(store, 'example', a, keys);
    // The writer of `left` claimed the predecessor and stopped before writing the receipt.
    await store.putIfAbsent(evidenceKeys.chainLink('example', left.receipt), Buffer.from(canonicalJson(left)));
    const namespace = receiptNamespace(first);
    expect(await readReceiptInventory(store, 'example', keys, { namespace })).toEqual([a]);
    const right = signReceipt(after(first, '2026-01-01T00:02:00Z', { commit: 'c'.repeat(40) }), 'one', priv);
    await expect(archiveReceipt(store, 'example', right, keys)).rejects.toThrow('receipt_fork');
    expect(orderedReceiptChain(await readReceiptInventory(store, 'example', keys, { namespace }))).toEqual([a, left]);
  });

  it('keeps one envelope when a receipt is signed again by another key', async () => {
    const store = new InMemoryEvidenceObjectStore();
    const a = signReceipt(first, 'one', priv);
    const key = await archiveReceipt(store, 'example', a, keys);
    expect(await archiveReceipt(store, 'example', signReceipt(first, 'two', priv), keys)).toBe(key);
    expect(await readReceiptInventory(store, 'example', keys)).toEqual([a]);
  });

  it('moves flat-layout receipts into their chains, after which a second root is a fork', async () => {
    const store = new InMemoryEvidenceObjectStore();
    const a = signReceipt(first, 'one', priv);
    const b = signReceipt(after(first, '2026-01-01T00:01:00Z'), 'one', priv);
    await archiveReceipt(store, 'example', b); await archiveReceipt(store, 'example', a);
    const namespace = receiptNamespace(first);
    expect(await readReceiptInventory(store, 'example', keys, { namespace })).toEqual([]);
    expect(await migrateFlatReceipts(store, 'example', keys)).toBe(2);
    expect(await migrateFlatReceipts(store, 'example', keys)).toBe(2);
    const c = signReceipt(after(b.receipt, '2026-01-01T00:02:00Z'), 'one', priv);
    await archiveReceipt(store, 'example', c, keys);
    expect(orderedReceiptChain(await readReceiptInventory(store, 'example', keys, { namespace }))).toEqual([a, b, c]);
    expect(orderedReceiptChain(await readReceiptInventory(store, 'example', keys))).toEqual([a, b, c]);
    await expect(archiveReceipt(store, 'example', signReceipt({ ...first, commit: 'f'.repeat(40) }, 'one', priv), keys)).rejects.toThrow('receipt_fork');
  });
});
