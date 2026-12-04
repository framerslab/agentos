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
import { isObject, isReceipt, present, readEnvelope, utcTimeMs } from './ReceiptShape';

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

/** The chain a receipt belongs to: its schema and the pointer, service or running tuple it is about. */
export interface ReceiptNamespace {
  schema: ReceiptSchema;
  name: string;
}

/**
 * Names a receipt's chain: a promotion's pointer, a deployment's service, or for an activation the digest of its
 * running tuple (commit, registry, ingress, configuration and deployment), which `verifiedActiveClaims` returns as
 * `tupleDigest`.
 */
export function receiptNamespace(receipt: Receipt): ReceiptNamespace {
  switch (receipt.schema) {
    case 'promotion/v1':
      return { schema: receipt.schema, name: receipt.pointer };
    case 'deployment/v1':
      return { schema: receipt.schema, name: receipt.service };
    case 'activation/v1': {
      const { commit, registryDigest, ingressDigest, configurationDigest, deployment } = receipt;
      return { schema: receipt.schema, name: digestOf({ commit, registryDigest, ingressDigest, configurationDigest, deployment }) };
    }
  }
}

const timeMs = utcTimeMs;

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
    const signed = readEnvelope(value);
    if (typeof signed === 'string') return { ok: false, reason: signed };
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

/**
 * Orders a verified chain by walking its predecessor links from the one root. Every receipt must be reached, and a
 * receipt with two successors is a fork. The signed links fix the order, so the `at` times of two linked receipts
 * may be equal or out of order, as a coarse or skewed clock writes them.
 */
export function orderedReceiptChain<R extends Receipt>(receipts: readonly SignedReceipt<R>[]): SignedReceipt<R>[] {
  const successors = new Map<string | null, SignedReceipt<R>[]>();
  for (const signed of receipts) {
    if (!Number.isFinite(timeMs(signed.receipt.at))) throw new Error('receipt_time');
    const siblings = successors.get(signed.receipt.previous) ?? [];
    siblings.push(signed);
    successors.set(signed.receipt.previous, siblings);
  }
  const chain: SignedReceipt<R>[] = [];
  let previous: string | null = null;
  for (let next = successors.get(previous); next !== undefined && chain.length < receipts.length; next = successors.get(previous)) {
    if (next.length > 1) throw new Error('receipt_fork');
    chain.push(next[0]);
    previous = receiptDigest(next[0].receipt);
  }
  if (chain.length !== receipts.length) throw new Error('receipt_predecessor');
  return chain;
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
      || latest.bundleDigest !== followed.bundleDigest || latest.evidenceRunId !== followed.evidenceRunId) {
      // The deployment names its promotion's digest, so it was signed after it whatever the two clocks read.
      return failed('the deployment does not match its promotion');
    }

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
    if (promotions.indexOf(followed) > promotions.indexOf(effective)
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
