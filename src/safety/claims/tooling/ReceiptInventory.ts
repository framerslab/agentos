import { canonicalJson, digestOf, sha256Hex } from '../digest';
import { archiveReceipt, evidenceKeys, type IEvidenceObjectStore } from './EvidenceBundle';
import { receiptDigest, receiptNamespace, verifySignedReceipt, type ReceiptKeys, type ReceiptNamespace, type SignedReceipt } from './DeploymentEvidence';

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
 * as a number, the limit. A chain read returns only receipts in the chain layout; `migrateFlatReceipts` moves
 * flat-layout receipts there.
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
/**
 * Moves every verified flat-layout receipt of a prefix into its chain with `archiveReceipt`, each after its
 * predecessor, and returns how many it archived. The flat objects stay, so prefix-wide reads are unchanged. Run it once
 * before archiving with keys or reading by chain in a prefix written without keys; it can be run again.
 */
export async function migrateFlatReceipts(store: IEvidenceObjectStore, prefix: string, keys: ReceiptKeys): Promise<number> {
  const root = prefix + '/receipts/';
  const flat = new NamesView((await store.list(root)).filter((name) => name.startsWith(root) && FLAT.test(name.slice(root.length))));
  const envelopes = await readReceiptInventory(flat.store(store), prefix, keys, Number.MAX_SAFE_INTEGER);
  const pending = new Map(envelopes.map((signed) => [receiptDigest(signed.receipt), signed]));
  let moved = 0;
  while (pending.size > 0) {
    const ready = [...pending].filter(([, signed]) => signed.receipt.previous === null || !pending.has(signed.receipt.previous));
    for (const [digest, signed] of ready) {
      await archiveReceipt(store, prefix, signed, keys);
      pending.delete(digest);
      moved += 1;
    }
  }
  return moved;
}

/** A read-only view of a store that lists only the given names. */
class NamesView {
  constructor(private readonly names: readonly string[]) {}

  store(inner: IEvidenceObjectStore): IEvidenceObjectStore {
    return {
      putIfAbsent: async () => { throw new Error('read-only view'); },
      get: (key) => inner.get(key),
      list: async (prefix) => this.names.filter((name) => name.startsWith(prefix)),
    };
  }
}

export { orderedReceiptChain } from './DeploymentEvidence';
