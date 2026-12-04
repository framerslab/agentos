/**
 * @module safety/claims/tooling/ReceiptShape
 *
 * Shape checks shared by the receipt signers, readers and the evidence store: the strict UTC time format, the receipt
 * schemas and the signed envelope. Nothing here verifies a signature.
 */
import { canonicalJson } from '../digest';
import type { Receipt, SignedReceipt } from './DeploymentEvidence';

/** A string with a non-blank character. */
export const present = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
/** A lower-case SHA-256 hex digest. */
export const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
/** A plain object: not null and not an array. */
export const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasStrings = (record: Record<string, unknown>, fields: readonly string[]): boolean => fields.every((field) => present(record[field]));

/** Milliseconds for a UTC `YYYY-MM-DDTHH:MM:SS[.sss]Z` time that names a real instant, or NaN for anything else. */
export function utcTimeMs(at: unknown): number {
  if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(at)) return NaN;
  const ms = Date.parse(at);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== at.slice(0, 19)) return NaN;
  return ms;
}

/** A receipt body of a known schema with every field that schema requires; no signature is checked. */
export function isReceipt(value: unknown): value is Receipt {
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

/** A plain copy of a well-formed signed envelope with a valid time, or the reason it is not one. */
export function readEnvelope(value: unknown): SignedReceipt | string {
  let signed: unknown;
  try {
    // Consume the same plain data that is checked, even when the caller supplied getters.
    signed = JSON.parse(canonicalJson(value));
  } catch {
    return 'the receipt cannot be read';
  }
  if (!isObject(signed) || Object.keys(signed).length !== 3 || !isReceipt(signed.receipt)
    || !present(signed.keyId) || typeof signed.signature !== 'string' || signed.signature.length !== 88) {
    return 'invalid receipt envelope';
  }
  if (!Number.isFinite(utcTimeMs(signed.receipt.at))) return 'receipt_time';
  return { receipt: signed.receipt, keyId: signed.keyId, signature: signed.signature };
}
