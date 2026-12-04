import { canonicalJson, digestOf, sha256Hex } from '../digest';
import { evidenceKeys, type IEvidenceObjectStore } from './EvidenceBundle';
import { verifySignedReceipt, type ReceiptKeys, type SignedReceipt } from './DeploymentEvidence';

/** Reads every immutable envelope, rejecting ambiguity before any host selects a service. */
export async function readReceiptInventory(store: IEvidenceObjectStore, prefix: string, keys: ReceiptKeys, limit = 10000): Promise<SignedReceipt[]> {
  const root = prefix + '/receipts/';
  const names = await store.list(root);
  if (!Number.isSafeInteger(limit) || limit <= 0 || names.length === 0 || names.length > limit) throw new Error('receipt_inventory');
  const out = new Map<string, SignedReceipt>();
  for (const name of names) {
    if (!name.startsWith(root) || !/^[a-f0-9]{64}\.json$/.test(name.slice(root.length))) throw new Error('receipt_key');
    const bytes = await store.get(name);
    if (!bytes || name !== evidenceKeys.receipt(prefix, sha256Hex(bytes))) throw new Error('receipt_bytes');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value = JSON.parse(text) as SignedReceipt;
    if (canonicalJson(value) !== text) throw new Error('receipt_bytes');
    const checked = verifySignedReceipt(value, keys);
    if (!checked.ok) throw new Error('receipt_signature:' + checked.reason);
    const prior = out.get(checked.digest);
    if (prior && digestOf(prior) !== digestOf(value)) throw new Error('receipt_conflict');
    out.set(checked.digest, value);
  }
  return [...out.values()];
}
export { orderedReceiptChain } from './DeploymentEvidence';
