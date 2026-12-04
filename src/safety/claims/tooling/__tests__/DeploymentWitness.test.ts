import { generateKeyPairSync } from 'node:crypto';
import { expect, it } from 'vitest';
import { digestOf } from '../../digest';
import { receiptDigest, signReceipt, type ActivationReceipt } from '../DeploymentEvidence';
import { intendedDeploymentProblems, verifiedActiveClaims, effectiveConfigurationDigest, type IntendedDeployment } from '../DeploymentWitness';
const pair = generateKeyPairSync('ed25519');
const keys = new Map([['one', pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()]]);
const priv = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const tuple = { commit: 'a'.repeat(40), registryDigest: 'r', ingressDigest: 'i', configurationDigest: 'c', deployment: 'd' };
const receipt: ActivationReceipt = { schema: 'activation/v1', bundle: 'example', ...tuple, claimIds: ['example.primary'], at: '2026-01-01T00:00:00Z', previous: null };
it('requires the exact observed tuple and never lends a sibling its activation', () => {
  const signed = signReceipt(receipt, 'one', priv);
  expect(verifiedActiveClaims([signed], keys, tuple).claimIds).toEqual(['example.primary']);
  for (const field of ['commit', 'registryDigest', 'ingressDigest', 'configurationDigest', 'deployment'] as const)
    expect(() => verifiedActiveClaims([signed], keys, { ...tuple, [field]: 'changed' })).toThrow('activation_tuple');
  expect(() => verifiedActiveClaims([{ ...signed, signature: 'bad' }], keys, tuple)).toThrow('activation_signature');
  expect(verifiedActiveClaims([], keys, tuple).claimIds).toEqual([]);
});
it('requires the intended deployment identity and the requesting claim', () => {
  const expected: IntendedDeployment = { ...tuple, executableDigest: 'e', runId: '1', attempt: 1, service: 'example', audience: 'account', servingMode: 'direct', claimIds: ['example.primary'] };
  expect(intendedDeploymentProblems(expected, 'example.primary', expected)).toEqual([]);
  expect(intendedDeploymentProblems(expected, 'sibling.primary', expected)).toContain('deployment_claim');
  expect(intendedDeploymentProblems({ ...expected, configurationDigest: 'desired-only' }, 'example.primary', expected)).toContain('deployment_tuple');
});
it('hashes effective defaults and overrides canonically and binds the process generation', () => {
  const values = { demo: false, hours: 2 };
  const a = { processId: 'process-a', generation: 'one', values };
  expect(effectiveConfigurationDigest(a)).toBe(digestOf(values));
  expect(effectiveConfigurationDigest({ ...a, values: { hours: 2, demo: false } })).toBe(effectiveConfigurationDigest(a));
  expect(effectiveConfigurationDigest({ ...a, values: { ...values, hours: 3 } })).not.toBe(effectiveConfigurationDigest(a));
  expect(effectiveConfigurationDigest({ ...a, generation: 'two' })).toBe(effectiveConfigurationDigest(a));
  expect(() => effectiveConfigurationDigest({ ...a, processId: '' })).toThrow('configuration_identity');
});
it('counts a retried activation once and takes the claims from the newest activation of a chain', () => {
  const first = signReceipt(receipt, 'one', priv);
  const retry = signReceipt({ ...receipt, at: '2026-01-01T00:00:05Z' }, 'one', priv);
  expect(verifiedActiveClaims([first, retry], keys, tuple)).toMatchObject({ claimIds: ['example.primary'], bundles: ['example'] });
  const wide: ActivationReceipt = { ...receipt, bundle: 'b1', claimIds: ['c1', 'c2'] };
  const narrow: ActivationReceipt = { ...receipt, bundle: 'b2', claimIds: ['c1'], at: '2026-01-02T00:00:00Z', previous: receiptDigest(wide) };
  const chain = [signReceipt(wide, 'one', priv), signReceipt(narrow, 'one', priv)];
  expect(verifiedActiveClaims(chain, keys, tuple)).toMatchObject({ claimIds: ['c1'], bundles: ['b2'] });
  expect(verifiedActiveClaims([...chain].reverse(), keys, tuple)).toMatchObject({ claimIds: ['c1'], bundles: ['b2'] });
  const sibling: ActivationReceipt = { ...narrow, bundle: 'b3', claimIds: ['c2'] };
  expect(() => verifiedActiveClaims([...chain, signReceipt(sibling, 'one', priv)], keys, tuple)).toThrow('activation_chain');
  const conflicting = signReceipt({ ...receipt, claimIds: ['other.primary'] }, 'one', priv);
  expect(() => verifiedActiveClaims([first, conflicting], keys, tuple)).toThrow('activation_shape');
});
it('keeps an independent chain whose look-alike root has a successor', () => {
  const r1: ActivationReceipt = { ...receipt, bundle: 'b1', claimIds: ['c1'], previous: 'e'.repeat(64) };
  const r2: ActivationReceipt = { ...r1, previous: 'f'.repeat(64) };
  const next: ActivationReceipt = { ...receipt, bundle: 'b2', claimIds: ['c2'], at: '2026-01-02T00:00:00Z', previous: receiptDigest(r1) };
  const result = verifiedActiveClaims([r1, r2, next].map((r) => signReceipt(r, 'one', priv)), keys, tuple);
  expect(result).toMatchObject({ claimIds: ['c1', 'c2'], bundles: ['b1', 'b2'] });
});
