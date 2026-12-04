import { canonicalJson, digestOf, sha256Hex } from '../digest';
import { evidenceKeys, type IEvidenceObjectStore } from './EvidenceBundle';
import { receiptNamespace, verifySignedReceipt, type ReceiptKeys, type ReceiptNamespace, type SignedReceipt } from './DeploymentEvidence';

/** How much of the archive to read. */
export interface ReceiptInventoryOptions {
  /** The most objects to read; more throws `receipt_inventory`. Defaults to 10000. */
  limit?: number;
  /** One chain to read, from `receiptNamespace`; every receipt of the prefix when omitted. */
  namespace?: ReceiptNamespace;
}

const FLAT = /^[a-f0-9]{64}\.json$/;
const CHAINED = /^[a-z0-9-]+\/[a-f0-9]{64}\/([a-f0-9]{64})\.json$/;

/**
 * Reads every immutable envelope of a prefix, or of one chain when a namespace is given, rejecting ambiguity before
 * any host selects a service. An empty prefix or chain reads as no receipts. The fourth argument is the options or,
 * as a number, the limit.
 */
export async function readReceiptInventory(store: IEvidenceObjectStore, prefix: string, keys: ReceiptKeys, options: number | ReceiptInventoryOptions = {}): Promise<SignedReceipt[]> {
  const selected: ReceiptInventoryOptions = typeof options === 'number' ? { limit: options } : options;
  const { limit = 10000, namespace } = selected;
  const root = namespace === undefined ? prefix + '/receipts/' : evidenceKeys.receiptChain(prefix, namespace);
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('receipt_inventory');
  const names = await store.list(root);
  if (names.length > limit) throw new Error('receipt_inventory');
  const out = new Map<string, SignedReceipt>();
  for (const name of names) {
    const rest = name.startsWith(root) ? name.slice(root.length) : '';
    const flat = namespace === undefined && FLAT.test(rest);
    const chained = namespace === undefined ? CHAINED.exec(rest) : null;
    if (!flat && !chained && !(namespace !== undefined && FLAT.test(rest))) throw new Error('receipt_key');
    const bytes = await store.get(name);
    if (!bytes || !name.endsWith(`/${sha256Hex(bytes)}.json`)) throw new Error('receipt_bytes');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value = JSON.parse(text) as SignedReceipt;
    if (canonicalJson(value) !== text) throw new Error('receipt_bytes');
    const checked = verifySignedReceipt(value, keys);
    if (!checked.ok) throw new Error('receipt_signature:' + checked.reason);
    // A chained receipt must sit in its own chain's folder.
    if (!flat && name !== evidenceKeys.receipt(prefix, sha256Hex(bytes), receiptNamespace(value.receipt))) throw new Error('receipt_key');
    const prior = out.get(checked.digest);
    if (prior && digestOf(prior) !== digestOf(value)) throw new Error('receipt_conflict');
    out.set(checked.digest, value);
  }
  return [...out.values()];
}
export { orderedReceiptChain } from './DeploymentEvidence';
