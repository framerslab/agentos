import { canonicalJson, digestOf } from '../digest';
import { verifySignedReceipt, type ActivationReceipt, type ReceiptKeys, type SignedReceipt } from './DeploymentEvidence';

/** Identities measured on the running deployment. */
export interface DeploymentTuple {
  commit: string;
  registryDigest: string;
  ingressDigest: string;
  configurationDigest: string;
  deployment: string;
}

/** The serving identity and claims intended for a release. */
export interface IntendedDeployment extends DeploymentTuple {
  executableDigest: string;
  service: string;
  audience: string;
  servingMode: string;
  runId: string;
  attempt: number;
  claimIds: readonly string[];
}

const tupleFields = ['commit', 'registryDigest', 'ingressDigest', 'configurationDigest', 'deployment'] as const;
const intendedFields = [...tupleFields, 'executableDigest', 'service', 'audience', 'servingMode', 'runId'] as const;
const present = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** Reports a claim or release identity mismatch against the intended deployment. */
export function intendedDeploymentProblems(actual: IntendedDeployment, claimId: string, expected: IntendedDeployment): string[] {
  const problems: string[] = [];
  if (!present(claimId) || !Array.isArray(actual.claimIds) || !Array.isArray(expected.claimIds)
    || !actual.claimIds.includes(claimId) || !expected.claimIds.includes(claimId)) problems.push('deployment_claim');
  if (!Number.isSafeInteger(actual.attempt) || actual.attempt < 1 || actual.attempt !== expected.attempt
    || intendedFields.some((field) => !present(expected[field]) || actual[field] !== expected[field])) {
    problems.push('deployment_tuple');
  }
  return problems;
}

/**
 * Collects the active claims from verified activations for the observed tuple. Activations link to their predecessor;
 * a predecessor outside the set starts a chain, and each chain's newest activation (its head) decides which bundle and
 * claims it keeps active, so an activation that drops a claim retires it. Activations that name the same bundle and
 * claims and share a predecessor, as a retried job writes them, count as one. Two different successors of one
 * activation throw `activation_chain`; two heads that name one bundle with different claims throw `activation_shape`.
 */
export function verifiedActiveClaims(receipts: readonly SignedReceipt<ActivationReceipt>[], keys: ReceiptKeys, expected: DeploymentTuple): { claimIds: string[]; bundles: string[]; tupleDigest: string } {
  const byDigest = new Map<string, ActivationReceipt>();
  for (const signed of receipts) {
    const snapshot = JSON.parse(canonicalJson(signed)) as SignedReceipt<ActivationReceipt>;
    const checked = verifySignedReceipt(snapshot, keys);
    if (!checked.ok) throw new Error('activation_signature');
    const { receipt } = snapshot;
    if (receipt.schema !== 'activation/v1') throw new Error('activation_shape');
    if (tupleFields.some((field) => !present(expected[field]) || receipt[field] !== expected[field])) {
      throw new Error('activation_tuple');
    }
    byDigest.set(checked.digest, receipt);
  }
  const successors = new Map<string, string[]>();
  const roots: string[] = [];
  for (const [digest, receipt] of byDigest) {
    if (receipt.previous !== null && byDigest.has(receipt.previous)) {
      successors.set(receipt.previous, [...(successors.get(receipt.previous) ?? []), digest]);
    } else {
      roots.push(digest);
    }
  }
  const identity = (digest: string): string => {
    const receipt = byDigest.get(digest) as ActivationReceipt;
    return canonicalJson([receipt.bundle, [...receipt.claimIds].sort()]);
  };
  const heads = new Map<string, readonly string[]>();
  // Each entry is a set of siblings; roots may differ, a later set must collapse to one activation.
  const pending: { siblings: string[]; root: boolean }[] = [{ siblings: roots, root: true }];
  for (let step = pending.pop(); step !== undefined; step = pending.pop()) {
    const groups = new Map<string, string[]>();
    for (const digest of step.siblings) {
      // Roots are retries of one another only when they also name the same predecessor.
      const key = step.root ? canonicalJson([byDigest.get(digest)?.previous ?? null, identity(digest)]) : identity(digest);
      groups.set(key, [...(groups.get(key) ?? []), digest]);
    }
    if (!step.root && groups.size > 1) throw new Error('activation_chain');
    for (const group of groups.values()) {
      const next = group.flatMap((digest) => successors.get(digest) ?? []);
      if (next.length > 0) {
        pending.push({ siblings: next, root: false });
        continue;
      }
      const { bundle, claimIds } = byDigest.get(group[0]) as ActivationReceipt;
      const prior = heads.get(bundle);
      if (prior !== undefined && canonicalJson([...prior].sort()) !== canonicalJson([...claimIds].sort())) throw new Error('activation_shape');
      heads.set(bundle, claimIds);
    }
  }
  const claimIds = new Set([...heads.values()].flat());
  return { claimIds: [...claimIds].sort(), bundles: [...heads.keys()].sort(), tupleDigest: digestOf(expected) };
}

/** The host's safe configuration projection and the process that emitted it. */
export interface EffectiveConfiguration {
  processId: string;
  generation: string;
  values: Readonly<Record<string, unknown>>;
}

/** Requires the process identity and hashes the effective configuration values. */
export function effectiveConfigurationDigest(value: EffectiveConfiguration): string {
  if (!present(value.processId) || !present(value.generation) || !value.values
    || typeof value.values !== 'object' || Array.isArray(value.values) || Object.keys(value.values).length === 0) {
    throw new Error('configuration_identity');
  }
  return digestOf(value.values);
}
