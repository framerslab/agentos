/**
 * @module safety/claims/tooling/EvidenceBundle
 *
 * Content-addressed evidence bundles on a put-if-absent object store. A bundle manifest lists every file by path with
 * its SHA-256, size and type; files are stored once under `<prefix>/blobs/<sha256>` and the manifest under
 * `<prefix>/bundles/<digest>.json`; sealing reads every object back and refuses one whose bytes are not the sealed
 * bytes. Receipts and retention references are separate immutable objects that name the sealed digest, so adding them
 * never changes it. Verified receipts are stored by chain (`<prefix>/receipts/<schema>/<namespace>/`), and each
 * predecessor is claimed once under `<prefix>/chains/` before its successor is written, so a chain cannot fork in the
 * store. Retention is computed, never enforced here: a bundle is kept while any serving or rollback
 * reference holds it and for the grace days after the last one is released; an addition cancels the expiry.
 */
import { canonicalJson, digestOf, sha256Hex } from '../digest';
import { receiptDigest, receiptNamespace, verifySignedReceipt, type Receipt, type ReceiptKeys, type ReceiptNamespace } from './DeploymentEvidence';
import { readEnvelope, utcTimeMs } from './ReceiptShape';

/** One file of a bundle. */
export interface BundleEntry {
  path: string;
  sha256: string;
  bytes: number;
  contentType: string;
}

/** A bundle's manifest. */
export interface BundleManifest {
  schema: 'evidence-bundle/v1';
  repository: string;
  commit: string;
  runId: string;
  attempt: number;
  createdAt: string;
  entries: readonly BundleEntry[];
}

/** A store that writes an object only when its key is free. */
export interface IEvidenceObjectStore {
  putIfAbsent(key: string, body: Uint8Array, contentType: string): Promise<'created' | 'exists'>;
  get(key: string): Promise<Uint8Array | null>;
  list(prefix: string): Promise<readonly string[]>;
}

/** An in-memory store for tests and single-process hosts; `tamper` exists for tests of the read-back. */
export class InMemoryEvidenceObjectStore implements IEvidenceObjectStore {
  private readonly objects = new Map<string, Uint8Array>();
  /** How many objects were created. */
  writes = 0;

  async putIfAbsent(key: string, body: Uint8Array, _contentType?: string): Promise<'created' | 'exists'> {
    if (this.objects.has(key)) return 'exists';
    this.objects.set(key, new Uint8Array(body));
    this.writes += 1;
    return 'created';
  }

  async get(key: string): Promise<Uint8Array | null> {
    const body = this.objects.get(key);
    return body === undefined ? null : new Uint8Array(body);
  }

  async list(prefix: string): Promise<readonly string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  /** Replaces an object's bytes, as a fault would. */
  tamper(key: string, body: Uint8Array): void {
    this.objects.set(key, new Uint8Array(body));
  }
}

/** A file to bundle. */
export interface BundleFile {
  body: Uint8Array;
  contentType: string;
}

const chainPath = (namespace: ReceiptNamespace): string => `${namespace.schema.replace('/', '-')}/${sha256Hex(namespace.name)}`;

/** The object keys. A receipt key without a namespace is the flat layout, which the readers still accept. */
export const evidenceKeys = {
  blob: (prefix: string, sha256: string): string => `${prefix}/blobs/${sha256}`,
  bundle: (prefix: string, digest: string): string => `${prefix}/bundles/${digest}.json`,
  receipt: (prefix: string, digest: string, namespace?: ReceiptNamespace): string =>
    namespace === undefined ? `${prefix}/receipts/${digest}.json` : `${prefix}/receipts/${chainPath(namespace)}/${digest}.json`,
  /** The folder holding one chain's receipts. */
  receiptChain: (prefix: string, namespace: ReceiptNamespace): string => `${prefix}/receipts/${chainPath(namespace)}/`,
  /**
   * The claim that holds the one successor of a receipt's predecessor in its chain. A root claims `root`; an activation
   * root claims a root of its bundle, so independent bundles of one running tuple each keep a chain.
   */
  chainLink: (prefix: string, receipt: Receipt): string => {
    const link = receipt.previous ?? (receipt.schema === 'activation/v1' ? `root-${sha256Hex(receipt.bundle)}` : 'root');
    return `${prefix}/chains/${chainPath(receiptNamespace(receipt))}/${link}`;
  },
  reference: (prefix: string, bundleDigest: string, digest: string): string => `${prefix}/references/${bundleDigest}/${digest}.json`,
};

const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const present = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const nonnegativeInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function isPath(value: unknown): value is string {
  return present(value) && !value.includes('\\') && !value.includes(':') && !value.includes('\0')
    && value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function isManifest(value: unknown): value is BundleManifest {
  if (!isObject(value) || value.schema !== 'evidence-bundle/v1'
    || !present(value.repository) || !present(value.commit) || !present(value.runId) || !present(value.createdAt)
    || !nonnegativeInteger(value.attempt) || value.attempt === 0 || !Array.isArray(value.entries)) return false;
  let previous = '';
  for (const entry of value.entries) {
    if (!isObject(entry) || !isPath(entry.path) || entry.path <= previous
      || !isDigest(entry.sha256) || !nonnegativeInteger(entry.bytes) || !present(entry.contentType)) return false;
    previous = entry.path;
  }
  return true;
}

/** Builds a manifest for the given run and files in path order. */
export function bundleManifest(meta: Omit<BundleManifest, 'schema' | 'entries'>, files: ReadonlyMap<string, BundleFile>): BundleManifest {
  const entries = [...files.entries()]
    .map(([path, file]) => ({ path, sha256: sha256Hex(file.body), bytes: file.body.byteLength, contentType: file.contentType }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifest = { ...meta, schema: 'evidence-bundle/v1' as const, entries };
  if (!isManifest(manifest)) throw new TypeError('invalid evidence bundle manifest');
  return manifest;
}

/** Returns the canonical digest used as the manifest's address. */
export function bundleDigest(manifest: BundleManifest): string {
  return digestOf(manifest);
}

async function putAndRead(store: IEvidenceObjectStore, key: string, body: Uint8Array, contentType: string): Promise<boolean> {
  await store.putIfAbsent(key, Uint8Array.from(body), contentType);
  const stored = await store.get(key);
  return stored !== null && stored.byteLength === body.byteLength && stored.every((byte, i) => byte === body[i]);
}

/**
 * Snapshots and matches the entire file set before writing, then writes and
 * verifies each blob before exposing the manifest. A retry reuses identical objects.
 */
export async function sealBundle(store: IEvidenceObjectStore, prefix: string, manifest: BundleManifest, files: ReadonlyMap<string, BundleFile>): Promise<{ digest: string }> {
  const canonical = canonicalJson(manifest);
  const snapshot: unknown = JSON.parse(canonical);
  if (!isManifest(snapshot) || snapshot.entries.length !== files.size) throw new Error('invalid evidence bundle manifest or file set');

  const blobs = new Map<string, { entry: BundleEntry; body: Uint8Array }>();
  for (const entry of snapshot.entries) {
    const file = files.get(entry.path);
    if (file === undefined) throw new Error(`sealBundle: ${entry.path} is missing`);
    const body = Uint8Array.from(file.body);
    if (file.contentType !== entry.contentType || body.byteLength !== entry.bytes || sha256Hex(body) !== entry.sha256) {
      throw new Error(`sealBundle: ${entry.path} is not the file the manifest names`);
    }
    if (!blobs.has(entry.sha256)) blobs.set(entry.sha256, { entry, body });
  }
  for (const { entry, body } of blobs.values()) {
    if (!await putAndRead(store, evidenceKeys.blob(prefix, entry.sha256), body, entry.contentType)) {
      throw new Error(`sealBundle: ${entry.path}: the stored bytes are not the sealed bytes`);
    }
  }
  const digest = bundleDigest(snapshot);
  if (!await putAndRead(store, evidenceKeys.bundle(prefix, digest), Buffer.from(canonical), 'application/json')) {
    throw new Error('sealBundle: the stored manifest is not the sealed manifest');
  }
  return { digest };
}

/** Reads an addressed manifest and checks its identity and every referenced blob. */
export async function readBackBundle(store: IEvidenceObjectStore, prefix: string, digest: string): Promise<{ ok: true; manifest: BundleManifest } | { ok: false; reason: string }> {
  if (!isDigest(digest)) return { ok: false, reason: 'invalid bundle digest' };
  try {
    const body = await store.get(evidenceKeys.bundle(prefix, digest));
    if (body === null) return { ok: false, reason: 'no bundle under this digest' };
    if (sha256Hex(body) !== digest) return { ok: false, reason: 'the manifest is not the one sealed under this digest' };
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
    const manifest: unknown = JSON.parse(text);
    if (!isManifest(manifest) || canonicalJson(manifest) !== text) return { ok: false, reason: 'invalid bundle manifest' };
    const verified = new Map<string, number>();
    for (const entry of manifest.entries) {
      const size = verified.get(entry.sha256);
      if (size !== undefined) {
        if (size !== entry.bytes) return { ok: false, reason: 'the manifest lists conflicting file sizes' };
        continue;
      }
      const blob = await store.get(evidenceKeys.blob(prefix, entry.sha256));
      if (blob === null) return { ok: false, reason: `${entry.path}: the blob is missing` };
      if (blob.byteLength !== entry.bytes || sha256Hex(blob) !== entry.sha256) {
        return { ok: false, reason: `${entry.path}: the stored bytes are not the sealed bytes` };
      }
      verified.set(entry.sha256, entry.bytes);
    }
    return { ok: true, manifest };
  } catch {
    return { ok: false, reason: 'the evidence bundle could not be read' };
  }
}

/**
 * Archives a signed envelope by its canonical digest and verifies the stored bytes. The envelope must be well formed.
 *
 * With the pinned `keys`, its signature must verify, and the receipt goes into its chain's folder after claiming its
 * predecessor (`evidenceKeys.chainLink`). The claim holds the whole envelope, and every call first completes the write
 * of the envelope that holds the claim, so an interrupted archive never stalls the chain. When the claim holds another
 * receipt the call throws `receipt_fork`, and the writer reads the new head and signs again; when it holds the same
 * receipt, signed again or by another key, the call returns the stored envelope's key and adds nothing.
 *
 * Without keys it writes the flat layout (`<prefix>/receipts/<digest>.json`) and takes no claim; chain-scoped reads do
 * not see those receipts until `migrateFlatReceipts` moves them into their chains.
 */
export async function archiveReceipt(store: IEvidenceObjectStore, prefix: string, signed: unknown, keys?: ReceiptKeys): Promise<string> {
  const envelope = readEnvelope(signed);
  if (typeof envelope === 'string') throw new Error(`archiveReceipt: ${envelope}`);
  const body = Buffer.from(canonicalJson(envelope));
  if (keys === undefined) {
    const key = evidenceKeys.receipt(prefix, sha256Hex(body));
    if (!await putAndRead(store, key, body, 'application/json')) throw new Error('archiveReceipt: the stored bytes do not match');
    return key;
  }
  const verified = verifySignedReceipt(envelope, keys);
  if (!verified.ok) throw new Error(`archiveReceipt: ${verified.reason}`);
  const link = evidenceKeys.chainLink(prefix, envelope.receipt);
  await store.putIfAbsent(link, body, 'application/json');
  const claimed = await store.get(link);
  let winner: ReturnType<typeof readEnvelope>;
  try {
    winner = claimed === null ? 'missing' : readEnvelope(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(claimed)));
  } catch {
    winner = 'unreadable';
  }
  if (typeof winner === 'string') throw new Error('archiveReceipt: the chain claim cannot be read');
  const winnerBody = Buffer.from(canonicalJson(winner));
  const key = evidenceKeys.receipt(prefix, sha256Hex(winnerBody), receiptNamespace(winner.receipt));
  if (!await putAndRead(store, key, winnerBody, 'application/json')) throw new Error('archiveReceipt: the stored bytes do not match');
  if (receiptDigest(winner.receipt) !== verified.digest) throw new Error('receipt_fork');
  return key;
}

/** A serving or rollback retention reference and the time it was released, if any. */
export interface RetentionReference {
  bundleDigest: string;
  kind: 'serving' | 'rollback';
  receiptDigest: string;
  /** Opening time, copied unchanged into the archived release record. */
  at: string;
  released: string | null;
}

const REFERENCE_FIELDS = ['at', 'bundleDigest', 'kind', 'receiptDigest', 'released'];

function isRetentionReference(value: unknown): value is RetentionReference {
  return isObject(value) && Object.keys(value).sort().join() === REFERENCE_FIELDS.join()
    && isDigest(value.bundleDigest) && isDigest(value.receiptDigest)
    && (value.kind === 'serving' || value.kind === 'rollback')
    && Number.isFinite(utcTimeMs(value.at))
    && (value.released === null || Number.isFinite(utcTimeMs(value.released)));
}

/**
 * Writes and verifies an immutable retention reference beside its bundle. The digests must be SHA-256 hex and both
 * times UTC (`YYYY-MM-DDTHH:MM:SS[.sss]Z`), so `retentionState` can read every reference written here.
 */
export async function addReference(store: IEvidenceObjectStore, prefix: string, reference: RetentionReference): Promise<string> {
  const snapshot: unknown = JSON.parse(canonicalJson(reference));
  if (!isRetentionReference(snapshot)) throw new TypeError('addReference: invalid retention reference');
  const body = Buffer.from(canonicalJson(snapshot));
  const digest = sha256Hex(body);
  const key = evidenceKeys.reference(prefix, snapshot.bundleDigest, digest);
  if (!await putAndRead(store, key, body, 'application/json')) throw new Error('addReference: the stored bytes do not match');
  return key;
}

/** Calculates whether each bundle should be kept as of the supplied time; both times of a reference must be UTC. */
export function retentionState(references: readonly RetentionReference[], now: Date, graceDays: number): Map<string, { retained: boolean; until: string | null }> {
  if (!Number.isFinite(now.getTime()) || !nonnegativeInteger(graceDays)) throw new TypeError('invalid retention time or grace period');
  const byReference = new Map<string, { bundle: string; releasedAt: number | null }>();
  for (const ref of references) {
    if (!Number.isFinite(utcTimeMs(ref.at))) throw new TypeError('invalid reference time');
    const releasedAt = ref.released === null ? null : utcTimeMs(ref.released);
    if (releasedAt !== null && !Number.isFinite(releasedAt)) throw new TypeError('invalid release time');
    const identity = canonicalJson([ref.bundleDigest, ref.kind, ref.receiptDigest, ref.at]);
    const prior = byReference.get(identity);
    if (prior === undefined || (releasedAt !== null && (prior.releasedAt === null || releasedAt > prior.releasedAt))) {
      byReference.set(identity, { bundle: ref.bundleDigest, releasedAt });
    }
  }
  const releaseByBundle = new Map<string, number>();
  for (const { bundle, releasedAt } of byReference.values()) {
    releaseByBundle.set(bundle, Math.max(releasedAt ?? Infinity, releaseByBundle.get(bundle) ?? -Infinity));
  }
  const result = new Map<string, { retained: boolean; until: string | null }>();
  for (const [digest, release] of releaseByBundle) {
    if (release === Infinity) {
      result.set(digest, { retained: true, until: null });
    } else {
      const until = new Date(release + graceDays * 86_400_000);
      result.set(digest, { retained: until.getTime() > now.getTime(), until: until.toISOString() });
    }
  }
  return result;
}
