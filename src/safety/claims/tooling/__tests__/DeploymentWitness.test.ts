import { generateKeyPairSync } from 'node:crypto';
import { expect, it } from 'vitest';
import { digestOf } from '../../digest';
import { signReceipt, type ActivationReceipt } from '../DeploymentEvidence';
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
