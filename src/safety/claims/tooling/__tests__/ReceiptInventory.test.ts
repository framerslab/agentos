import { generateKeyPairSync } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../digest';
import { archiveReceipt, evidenceKeys, InMemoryEvidenceObjectStore } from '../EvidenceBundle';
import { receiptDigest, signReceipt, type DeploymentReceipt } from '../DeploymentEvidence';
import { readReceiptInventory, orderedReceiptChain } from '../ReceiptInventory';

const pair = generateKeyPairSync('ed25519');
const pub = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const priv = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const keys = new Map([['one', pub], ['two', pub]]);
const first: DeploymentReceipt = { schema: 'deployment/v1', service: 'example', commit: 'a'.repeat(40), executableDigest: 'e', configurationDigest: 'c', routeDigest: 'r', promotion: 'p', bundleDigest: 'b', evidenceRunId: '1', outcome: 'deployed', at: '2026-01-01T00:00:00Z', previous: null };
it('reads signed objects by envelope hash and sorts a complete chain', async () => {
  const store = new InMemoryEvidenceObjectStore();
  const a = signReceipt(first, 'one', priv);
  const b = signReceipt({ ...first, at: '2026-01-01T00:01:00Z', previous: receiptDigest(first) }, 'one', priv);
  await archiveReceipt(store, 'example', b); await archiveReceipt(store, 'example', a);
  expect(orderedReceiptChain(await readReceiptInventory(store, 'example', keys))).toEqual([a, b]);
});
it('refuses wrong object keys, signatures, conflicting envelopes, gaps and equal timestamps', async () => {
  const a = signReceipt(first, 'one', priv);
  const wrong = new InMemoryEvidenceObjectStore();
  await wrong.putIfAbsent(evidenceKeys.receipt('example', 'f'.repeat(64)), Buffer.from(canonicalJson(a)));
  await expect(readReceiptInventory(wrong, 'example', keys)).rejects.toThrow('receipt_bytes');
  const bad = new InMemoryEvidenceObjectStore();
  await archiveReceipt(bad, 'example', { ...a, signature: 'bad' });
  await expect(readReceiptInventory(bad, 'example', keys)).rejects.toThrow('receipt_signature');
  const conflict = new InMemoryEvidenceObjectStore();
  await archiveReceipt(conflict, 'example', a);
  await archiveReceipt(conflict, 'example', signReceipt(first, 'two', priv));
  await expect(readReceiptInventory(conflict, 'example', keys)).rejects.toThrow('receipt_conflict');
  expect(() => orderedReceiptChain([a, signReceipt({ ...first, at: '2026-01-01T00:02:00Z', previous: 'missing' }, 'one', priv)])).toThrow('receipt_predecessor');
  expect(() => orderedReceiptChain([a, signReceipt({ ...first, previous: receiptDigest(first) }, 'one', priv)])).toThrow('receipt_order');
  const invalid = new InMemoryEvidenceObjectStore();
  const bytes = Buffer.from(canonicalJson(signReceipt({ ...first, at: 'invalid' }, 'one', priv)));
  await invalid.putIfAbsent(evidenceKeys.receipt('example', sha256Hex(bytes)), bytes);
  await expect(readReceiptInventory(invalid, 'example', keys)).rejects.toThrow('receipt_time');
});
