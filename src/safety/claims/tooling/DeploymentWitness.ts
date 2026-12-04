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

/** Collects claims from verified activations for the observed tuple, one receipt per bundle. */
export function verifiedActiveClaims(receipts: readonly SignedReceipt<ActivationReceipt>[], keys: ReceiptKeys, expected: DeploymentTuple): { claimIds: string[]; bundles: string[]; tupleDigest: string } {
  const claimIds = new Set<string>();
  const bundles = new Set<string>();
  for (const signed of receipts) {
    const snapshot = JSON.parse(canonicalJson(signed)) as SignedReceipt<ActivationReceipt>;
    if (!verifySignedReceipt(snapshot, keys).ok) throw new Error('activation_signature');
    const { receipt } = snapshot;
    if (receipt.schema !== 'activation/v1' || bundles.has(receipt.bundle)) throw new Error('activation_shape');
    if (tupleFields.some((field) => !present(expected[field]) || receipt[field] !== expected[field])) {
      throw new Error('activation_tuple');
    }
    for (const id of receipt.claimIds) claimIds.add(id);
    bundles.add(receipt.bundle);
  }
  return { claimIds: [...claimIds].sort(), bundles: [...bundles].sort(), tupleDigest: digestOf(expected) };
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
