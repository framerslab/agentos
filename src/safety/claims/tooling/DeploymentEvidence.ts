/**
 * @module safety/claims/tooling/DeploymentEvidence
 *
 * Signed receipts for what was promoted, what was deployed and what was activated, and the chain between them. Each
 * receipt is signed with Ed25519 over its canonical JSON, names the pinned key that signed it and its predecessor's
 * digest. `matchDeploymentChain` decides what a service serves: the effective promotion target (a refused promotion
 * changes nothing), the latest deployment receipt, whose chain must be unbroken and whose release must be the one
 * observed, and then one verdict: the target is serving, a newer promotion superseded it, an older release was
 * restored after a failure, or the evidence fails. A promoter's own run identity is never the deployment target.
 */
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { canonicalJson, digestOf } from '../digest';
import type { EvidenceAdapter } from '../types';

/** What a promotion did to its pointer. */
export type PromotionOutcome = 'advanced' | 'already_current' | 'superseded' | 'refused';

/** A promoter's receipt. */
export interface PromotionReceipt {
  schema: 'promotion/v1';
  repository: string;
  workflow: string;
  runId: string;
  attempt: number;
  upstream: { workflow: string; runId: string };
  targetSha: string;
  evidenceRunId: string;
  bundleDigest: string;
  pointer: string;
  pointerBefore: string | null;
  pointerAfter: string | null;
  outcome: PromotionOutcome;
  artifactDigest: string;
  at: string;
  previous: string | null;
}

/** A follower's receipt for what it runs. */
export interface DeploymentReceipt {
  schema: 'deployment/v1';
  /** Optional launch binding for hosts that attest effective startup state. */
  processId?: string;
  generation?: string;
  service: string;
  commit: string;
  executableDigest: string;
  configurationDigest: string;
  routeDigest: string;
  /** The digest of the promotion receipt this deployment followed. */
  promotion: string;
  bundleDigest: string;
  evidenceRunId: string;
  outcome: 'deployed' | 'restored' | 'failed';
  at: string;
  previous: string | null;
}

/** A receipt that a bundle of claims was activated on the running tuple. */
export interface ActivationReceipt {
  schema: 'activation/v1';
  bundle: string;
  commit: string;
  registryDigest: string;
  ingressDigest: string;
  configurationDigest: string;
  claimIds: readonly string[];
  deployment: string;
  at: string;
  previous: string | null;
}

/** Any receipt. */
export type Receipt = PromotionReceipt | DeploymentReceipt | ActivationReceipt;

/** A receipt with its key id and its base64 signature. */
export interface SignedReceipt<R extends Receipt = Receipt> {
  receipt: R;
  keyId: string;
  signature: string;
}

/** The schema a receipt names. */
export type ReceiptSchema = Receipt['schema'];

/** A pinned Ed25519 SPKI PEM public key bound to the receipt schemas it may sign. */
export interface PinnedReceiptKey {
  publicKey: string;
  schemas: readonly ReceiptSchema[];
}

/**
 * Pinned public keys by key id. A {@link PinnedReceiptKey} verifies only the schemas it names; a bare PEM string is an
 * unbound key that verifies any schema, and `matchDeploymentChain` refuses an unbound key that signs both promotion
 * and deployment receipts.
 */
export type ReceiptKeys = ReadonlyMap<string, string | PinnedReceiptKey>;

/** The canonical SHA-256 digest used in receipt predecessor and cross-chain links. */
export function receiptDigest(receipt: Receipt): string {
  return digestOf(receipt);
}

const present = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasStrings = (record: Record<string, unknown>, fields: readonly string[]): boolean => fields.every((field) => present(record[field]));

function isReceipt(value: unknown): value is Receipt {
  if (!isObject(value) || !present(value.at) || !(value.previous === null || isDigest(value.previous))) return false;
  switch (value.schema) {
    case 'promotion/v1':
      return hasStrings(value, ['repository', 'workflow', 'runId', 'targetSha', 'evidenceRunId', 'bundleDigest', 'pointer', 'artifactDigest'])
        && typeof value.attempt === 'number' && Number.isSafeInteger(value.attempt) && value.attempt > 0
        && isObject(value.upstream) && hasStrings(value.upstream, ['workflow', 'runId'])
        && (value.pointerBefore === null || present(value.pointerBefore))
        && (value.pointerAfter === null || present(value.pointerAfter))
        && (value.outcome === 'advanced' || value.outcome === 'already_current' || value.outcome === 'superseded' || value.outcome === 'refused');
    case 'deployment/v1':
      return hasStrings(value, ['service', 'commit', 'executableDigest', 'configurationDigest', 'routeDigest', 'promotion', 'bundleDigest', 'evidenceRunId'])
        && (value.processId === undefined || present(value.processId))
        && (value.generation === undefined || present(value.generation))
        && (value.outcome === 'deployed' || value.outcome === 'restored' || value.outcome === 'failed');
    case 'activation/v1':
      return hasStrings(value, ['bundle', 'commit', 'registryDigest', 'ingressDigest', 'configurationDigest', 'deployment'])
        && Array.isArray(value.claimIds) && value.claimIds.length > 0 && value.claimIds.every(present)
        && new Set(value.claimIds).size === value.claimIds.length;
    default:
      return false;
  }
}

function timeMs(at: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(at)) return NaN;
  const ms = Date.parse(at);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== at.slice(0, 19)) return NaN;
  return ms;
}

function signingBytes(receipt: Receipt, keyId: string): Buffer {
  return Buffer.from(canonicalJson({ keyId, receipt }));
}

/** Signs a receipt and key id with the caller's Ed25519 PKCS #8 private key. */
export function signReceipt<R extends Receipt>(receipt: R, keyId: string, privateKeyPem: string): SignedReceipt<R> {
  const snapshot = JSON.parse(canonicalJson(receipt)) as R;
  if (!isReceipt(snapshot) || !present(keyId) || !Number.isFinite(timeMs(snapshot.at))) {
    throw new TypeError('invalid receipt or key id');
  }
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new TypeError('the signing key must be Ed25519');
  const signature = sign(null, signingBytes(snapshot, keyId), key).toString('base64');
  return { receipt: snapshot, keyId, signature };
}

type ReceiptFailure = { ok: false; reason: string };
/** `signer` is the verifying public key itself (SPKI DER, base64), the same under every key id that pins it. */
type CheckedReceipt = { ok: true; digest: string; signed: SignedReceipt; bound: boolean; signer: string } | ReceiptFailure;

function pinnedKey(keys: ReceiptKeys, keyId: string, schema: ReceiptSchema): { pem: string; bound: boolean } | string {
  const entry: unknown = keys.get(keyId);
  if (entry === undefined) return 'the signing key is not pinned';
  if (typeof entry === 'string') return { pem: entry, bound: false };
  if (!isObject(entry)) return 'the pinned key cannot be read';
  const { publicKey, schemas } = entry;
  if (typeof publicKey !== 'string' || !Array.isArray(schemas)) return 'the pinned key cannot be read';
  if (!schemas.includes(schema)) return 'the signing key is not pinned for this receipt type';
  return { pem: publicKey, bound: true };
}

function verifyAndRead(value: unknown, keys: ReceiptKeys): CheckedReceipt {
  try {
    // Consume the same plain data that was verified, even when the caller supplied getters.
    const signed: unknown = JSON.parse(canonicalJson(value));
    if (!isObject(signed) || Object.keys(signed).length !== 3 || !isReceipt(signed.receipt)
      || !present(signed.keyId) || typeof signed.signature !== 'string' || signed.signature.length !== 88) {
      return { ok: false, reason: 'invalid receipt envelope' };
    }
    if (!Number.isFinite(timeMs(signed.receipt.at))) return { ok: false, reason: 'receipt_time' };
    const pinned = pinnedKey(keys, signed.keyId, signed.receipt.schema);
    if (typeof pinned === 'string') return { ok: false, reason: pinned };
    const signature = Buffer.from(signed.signature, 'base64');
    if (signature.length !== 64 || signature.toString('base64') !== signed.signature) {
      return { ok: false, reason: 'invalid receipt signature encoding' };
    }
    const key = createPublicKey({ key: pinned.pem, format: 'pem', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, signingBytes(signed.receipt, signed.keyId), key, signature)) {
      return { ok: false, reason: 'the signature does not match the receipt' };
    }
    const { receipt, keyId } = signed;
    return { ok: true, digest: receiptDigest(receipt), signed: { receipt, keyId, signature: signed.signature }, bound: pinned.bound,
      signer: key.export({ type: 'spki', format: 'der' }).toString('base64') };
  } catch {
    return { ok: false, reason: 'the receipt or key cannot be read' };
  }
}

/** Verifies a receipt against the caller's pinned Ed25519 SPKI public keys and, for a bound key, its schemas. */
export function verifySignedReceipt(signed: unknown, keys: ReceiptKeys): { ok: true; digest: string } | ReceiptFailure {
  const checked = verifyAndRead(signed, keys);
  return checked.ok ? { ok: true, digest: checked.digest } : checked;
}

/** Orders a verified chain and requires a root, distinct instants and every predecessor. */
export function orderedReceiptChain<R extends Receipt>(receipts: readonly SignedReceipt<R>[]): SignedReceipt<R>[] {
  const entries = receipts.map((signed) => {
    const at = timeMs(signed.receipt.at);
    if (!Number.isFinite(at)) throw new Error('receipt_time');
    return { signed, at };
  }).sort((a, b) => a.at - b.at);
  let previous: string | null = null;
  let priorTime = -Infinity;
  for (const { signed, at } of entries) {
    if (at <= priorTime) throw new Error('receipt_order');
    if (signed.receipt.previous !== previous) throw new Error('receipt_predecessor');
    priorTime = at;
    previous = receiptDigest(signed.receipt);
  }
  return entries.map(({ signed }) => signed);
}

/** Release identity measured by a service observer. */
export interface ObservedRelease {
  service: string;
  commit: string;
  configurationDigest: string;
  executableDigest?: string;
  routeDigest?: string;
  processId?: string;
  generation?: string;
}

/** The result of checking the intended deployment against the observed release. */
export type ChainVerdict =
  | { kind: 'serving_target'; promotion: string; deployment: string }
  | { kind: 'superseded'; newer: string; deployment: string }
  | { kind: 'restored_older'; deployment: string; failedTarget: string }
  | { kind: 'failed'; reason: string };

/** Caller-supplied service policy and observed release identity. */
export interface DeploymentExpectation {
  service: string;
  pointer: string;
  observed: ObservedRelease;
  /** Digest of the intended promotion, or the latest effective promotion when omitted. */
  target?: string;
  /** Digest of the last promotion receipt for the pointer in the host's own inventory; the chain must end there. */
  promotionHead?: string;
  /** Digest of the last deployment receipt for the service in the host's own inventory; the chain must end there. */
  deploymentHead?: string;
}

/** Signed evidence and the trusted context in which to compare it. */
export interface ChainInput extends DeploymentExpectation {
  promotions: readonly SignedReceipt<PromotionReceipt>[];
  deployments: readonly SignedReceipt<DeploymentReceipt>[];
  keys: ReceiptKeys;
}

const failed = (reason: string): ChainVerdict => ({ kind: 'failed', reason });

function checkedChain<R extends Receipt>(input: readonly SignedReceipt<R>[], schema: R['schema'], keys: ReceiptKeys, select: (receipt: R) => boolean): { receipts: R[]; unboundSigners: Set<string> } {
  const selected: SignedReceipt<R>[] = [];
  const unboundSigners = new Set<string>();
  for (const envelope of input) {
    const result = verifyAndRead(envelope, keys);
    if (!result.ok || result.signed.receipt.schema !== schema) throw new Error('receipt_signature');
    const signed = result.signed as SignedReceipt<R>;
    if (!select(signed.receipt)) continue;
    if (!result.bound) unboundSigners.add(result.signer);
    selected.push(signed);
  }
  return { receipts: orderedReceiptChain(selected).map(({ receipt }) => receipt), unboundSigners };
}

function activatesPointer(receipt: PromotionReceipt): boolean {
  return (receipt.outcome === 'advanced' || receipt.outcome === 'already_current') && receipt.pointerAfter === receipt.targetSha;
}

function effectivePromotion(receipt: PromotionReceipt): boolean {
  return activatesPointer(receipt)
    || (receipt.outcome === 'superseded' && receipt.pointerAfter !== null && receipt.pointerAfter !== receipt.targetSha);
}

/** Verifies chain integrity and compares the signed deployment with the observed release. */
export function matchDeploymentChain(input: ChainInput): ChainVerdict {
  try {
    const promotionChain = checkedChain(input.promotions, 'promotion/v1', input.keys, (p) => p.pointer === input.pointer);
    const deploymentChain = checkedChain(input.deployments, 'deployment/v1', input.keys, (d) => d.service === input.service);
    // An unbound key that signs on both sides, under one key id or several, lets one signer such as the follower
    // promote what it deploys.
    if ([...promotionChain.unboundSigners].some((signer) => deploymentChain.unboundSigners.has(signer))) {
      return failed('one unbound key signs both promotions and deployments');
    }
    const promotions = promotionChain.receipts;
    const deployments = deploymentChain.receipts;
    const head = (chain: readonly Receipt[]) => { const last = chain.at(-1); return last === undefined ? undefined : receiptDigest(last); };
    if (input.promotionHead !== undefined && head(promotions) !== input.promotionHead) {
      return failed('the promotion chain does not end at its pinned head');
    }
    if (input.deploymentHead !== undefined && head(deployments) !== input.deploymentHead) {
      return failed('the deployment chain does not end at its pinned head');
    }
    if (new Set(promotions.map((p) => p.repository)).size > 1) return failed('the pointer chain mixes repositories');
    if (promotions.some((p) => p.outcome !== 'refused' && !effectivePromotion(p))) {
      return failed('the promotion chain has an invalid pointer outcome');
    }
    const byDigest = new Map(promotions.map((p) => [receiptDigest(p), p]));
    const effective = input.target === undefined ? promotions.filter(effectivePromotion).at(-1) : byDigest.get(input.target);
    if (!effective) return failed('no promotion receipt names the target');
    if (effective.outcome === 'refused') return failed('the intended promotion was refused');

    const latest = deployments.at(-1);
    const { observed } = input;
    if (!latest || observed.service !== input.service || !present(observed.commit) || !present(observed.configurationDigest)
      || latest.commit !== observed.commit || latest.configurationDigest !== observed.configurationDigest
      || (['executableDigest', 'routeDigest', 'processId', 'generation'] as const).some((key) => observed[key] !== undefined && observed[key] !== latest[key])) {
      return failed('the serving release has no deployment receipt');
    }
    if (latest.outcome === 'failed') return failed('the latest deployment failed');
    const followed = byDigest.get(latest.promotion);
    if (!followed || !activatesPointer(followed) || latest.commit !== followed.pointerAfter
      || latest.bundleDigest !== followed.bundleDigest || latest.evidenceRunId !== followed.evidenceRunId
      || timeMs(latest.at) < timeMs(followed.at)) return failed('the deployment does not match its promotion');

    const deployment = receiptDigest(latest);
    if (latest.outcome === 'restored') {
      const restored = latest.commit !== effective.pointerAfter
        && deployments.some((entry) => entry.outcome === 'deployed' && entry.promotion === latest.promotion
          && entry.commit === latest.commit && entry.executableDigest === latest.executableDigest
          && entry.configurationDigest === latest.configurationDigest && entry.routeDigest === latest.routeDigest
          && entry.bundleDigest === latest.bundleDigest && entry.evidenceRunId === latest.evidenceRunId);
      return restored && effective.pointerAfter !== null
        ? { kind: 'restored_older', deployment, failedTarget: effective.pointerAfter }
        : failed('the restoration has no matching earlier deployment');
    }
    if (followed === effective || (activatesPointer(effective) && followed.pointerAfter === effective.pointerAfter
      && followed.bundleDigest === effective.bundleDigest && followed.evidenceRunId === effective.evidenceRunId)) {
      return { kind: 'serving_target', promotion: receiptDigest(effective), deployment };
    }
    if (timeMs(followed.at) > timeMs(effective.at)
      || (effective.outcome === 'superseded' && followed.pointerAfter === effective.pointerAfter)) {
      return { kind: 'superseded', newer: latest.promotion, deployment };
    }
    return failed('the serving release is neither the target nor a newer promotion');
  } catch {
    return failed('the promotion or deployment receipt chain is invalid');
  }
}

/**
 * Checks deployment evidence against the host's observation and intended promotion. The chains come from the evidence
 * record, so the host pins where they end: a check with neither `target` nor `promotionHead` is contradicted, because
 * a replayed or trimmed record could otherwise present an older promotion as the latest.
 */
export function deploymentAdapter(keys: ReceiptKeys, expected: DeploymentExpectation): EvidenceAdapter {
  return {
    kind: 'deployment',
    check: async (record) => {
      if (!present(expected.target) && !present(expected.promotionHead)) {
        return { verdict: 'contradicted', basis: 'deterministic', detail: 'unpinned_head' };
      }
      const payload: Record<string, unknown> = isObject(record.payload) ? record.payload : {};
      const promotions = Array.isArray(payload.promotions) ? payload.promotions as SignedReceipt<PromotionReceipt>[] : [];
      const deployments = Array.isArray(payload.deployments) ? payload.deployments as SignedReceipt<DeploymentReceipt>[] : [];
      const result = matchDeploymentChain({ ...expected, keys, promotions, deployments });
      const supported = result.kind === 'serving_target' || result.kind === 'superseded';
      return { verdict: supported ? 'supported' : 'contradicted', basis: 'deterministic', detail: result.kind };
    },
  };
}

/** The running tuple and bundle selected by the host for the claim being checked. */
export interface ActivationExpectation {
  commit: string;
  registryDigest: string;
  ingressDigest: string;
  configurationDigest: string;
  deployment: string;
  bundle: string;
}

/** Checks an activation signature, binding to the host's running tuple, bundle and claim id. */
export function activationAdapter(keys: ReceiptKeys, expected: ActivationExpectation): EvidenceAdapter {
  return {
    kind: 'activation',
    check: async (record, claim) => {
      const envelope = isObject(record.payload) ? record.payload.signed : undefined;
      const checked = verifyAndRead(envelope, keys);
      if (!checked.ok || checked.signed.receipt.schema !== 'activation/v1') {
        return { verdict: 'contradicted', basis: 'deterministic', detail: 'invalid activation receipt' };
      }
      const receipt = checked.signed.receipt;
      for (const field of ['commit', 'registryDigest', 'ingressDigest', 'configurationDigest', 'deployment', 'bundle'] as const) {
        if (!present(expected[field]) || receipt[field] !== expected[field]) {
          return { verdict: 'contradicted', basis: 'deterministic', detail: `activation tuple mismatch: ${field}` };
        }
      }
      if (!receipt.claimIds.includes(claim.claimId)) {
        return { verdict: 'contradicted', basis: 'deterministic', detail: 'the activation does not name this claim' };
      }
      return { verdict: 'supported', basis: 'deterministic', detail: 'the activation matches the running tuple' };
    },
  };
}
