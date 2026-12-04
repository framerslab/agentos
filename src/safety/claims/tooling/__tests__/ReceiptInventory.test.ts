import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../digest';
import { archiveReceipt, evidenceKeys, InMemoryEvidenceObjectStore } from '../EvidenceBundle';
import { receiptDigest, receiptNamespace, signReceipt, type DeploymentReceipt } from '../DeploymentEvidence';
import { readReceiptInventory, orderedReceiptChain } from '../ReceiptInventory';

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
