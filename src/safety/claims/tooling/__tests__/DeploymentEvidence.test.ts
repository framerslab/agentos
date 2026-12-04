import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { digestOf } from '../../digest';
import { InMemoryEvidenceObjectStore, archiveReceipt } from '../EvidenceBundle';
import { verifiedActiveClaims } from '../DeploymentWitness';
import { readReceiptInventory } from '../ReceiptInventory';
import {
  activationAdapter,
  deploymentAdapter,
  matchDeploymentChain,
  receiptDigest,
  signReceipt,
  verifySignedReceipt,
  type ActivationReceipt,
  type DeploymentReceipt,
  type PromotionReceipt,
  type ReceiptKeys,
} from '../DeploymentEvidence';

const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(), priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
};
const ci = pair();
const box = pair();
const keys = new Map([['ci-1', ci.pub], ['box-1', box.pub]]);
const sha = (c: string) => c.repeat(40);
const promotion = (target: string, at: string, previous: string | null, outcome: PromotionReceipt['outcome'] = 'advanced'): PromotionReceipt => ({
  schema: 'promotion/v1', repository: 'example/repo', workflow: 'promote', runId: at, attempt: 1, upstream: { workflow: 'images', runId: '1' }, targetSha: target, evidenceRunId: '9', bundleDigest: 'b'.repeat(64),
  pointer: 'ready', pointerBefore: null, pointerAfter: outcome === 'refused' ? null : target, outcome, artifactDigest: 'a'.repeat(64), at, previous,
});
const deployment = (commit: string, promotionDigest: string, at: string, previous: string | null, outcome: DeploymentReceipt['outcome'] = 'deployed'): DeploymentReceipt => ({
  schema: 'deployment/v1', service: 'web', commit, executableDigest: 'e', configurationDigest: 'g', routeDigest: 'r', promotion: promotionDigest, bundleDigest: 'b'.repeat(64), evidenceRunId: '9', outcome, at, previous,
});

describe('deployment evidence', () => {
  it('signs and verifies a receipt, and refuses a changed field, a foreign key and an unknown key id', () => {
    const p = promotion(sha('a'), '2026-01-01T00:00:00Z', null);
    const signed = signReceipt(p, 'ci-1', ci.priv);
    expect(verifySignedReceipt(signed, keys)).toEqual({ ok: true, digest: receiptDigest(p) });
    expect(verifySignedReceipt({ ...signed, receipt: { ...p, targetSha: sha('b') } }, keys)).toEqual({ ok: false, reason: 'the signature does not match the receipt' });
    expect(verifySignedReceipt({ ...signReceipt(p, 'ci-1', box.priv) }, keys)).toEqual({ ok: false, reason: 'the signature does not match the receipt' });
    expect(verifySignedReceipt({ ...signed, keyId: 'ci-9' }, keys)).toMatchObject({ ok: false });
    expect(verifySignedReceipt({ ...signed, keyId: 'alias' }, new Map([...keys, ['alias', ci.pub]]))).toMatchObject({ ok: false });
    expect(verifySignedReceipt({ ...signed, signature: signed.signature + '!' }, keys)).toMatchObject({ ok: false });
  });

  it('finds the serving target, a supersession, a restored older release, a broken chain and an unreceipted release', () => {
    const p1 = promotion(sha('a'), '2026-01-01T00:00:00Z', null);
    const p2 = promotion(sha('b'), '2026-01-02T00:00:00Z', receiptDigest(p1));
    const d1 = deployment(sha('a'), receiptDigest(p1), '2026-01-01T00:05:00Z', null);
    const d2 = deployment(sha('b'), receiptDigest(p2), '2026-01-02T00:05:00Z', receiptDigest(d1));
    const promotions = [signReceipt(p1, 'ci-1', ci.priv), signReceipt(p2, 'ci-1', ci.priv)];
    const base = { service: 'web', pointer: 'ready', promotions, keys };
    expect(matchDeploymentChain({ ...base, deployments: [signReceipt(d1, 'box-1', box.priv), signReceipt(d2, 'box-1', box.priv)], observed: { service: 'web', commit: sha('b'), configurationDigest: 'g' } }).kind).toBe('serving_target');
    expect(matchDeploymentChain({ ...base, deployments: [signReceipt(d2, 'box-1', box.priv)], observed: { service: 'web', commit: sha('b'), configurationDigest: 'g' } }).kind).toBe('failed');
    expect(matchDeploymentChain({ ...base, deployments: [signReceipt(d1, 'box-1', box.priv), signReceipt({ ...d2, bundleDigest: digestOf('different') }, 'box-1', box.priv)], observed: { service: 'web', commit: sha('b'), configurationDigest: 'g' } }).kind).toBe('failed');
    const restored = deployment(sha('a'), receiptDigest(p1), '2026-01-02T00:09:00Z', receiptDigest(d2), 'restored');
    expect(matchDeploymentChain({ ...base, deployments: [signReceipt(d1, 'box-1', box.priv), signReceipt(d2, 'box-1', box.priv), signReceipt(restored, 'box-1', box.priv)], observed: { service: 'web', commit: sha('a'), configurationDigest: 'g' } })).toMatchObject({ kind: 'restored_older', failedTarget: sha('b') });
    for (const change of [{ configurationDigest: 'changed' }, { routeDigest: 'changed' }]) {
      const unrecognized = { ...restored, ...change };
      expect(matchDeploymentChain({
        ...base,
        deployments: [signReceipt(d1, 'box-1', box.priv), signReceipt(d2, 'box-1', box.priv), signReceipt(unrecognized, 'box-1', box.priv)],
        observed: { service: 'web', commit: sha('a'), configurationDigest: unrecognized.configurationDigest, routeDigest: unrecognized.routeDigest },
      })).toMatchObject({ kind: 'failed' });
    }
    // A failed deployment and its restoration written in the same second.
    const failedRollout = deployment(sha('b'), receiptDigest(p2), '2026-01-02T00:05:00Z', receiptDigest(d1), 'failed');
    const sameSecond = deployment(sha('a'), receiptDigest(p1), '2026-01-02T00:05:00Z', receiptDigest(failedRollout), 'restored');
    expect(matchDeploymentChain({ ...base, deployments: [signReceipt(d1, 'box-1', box.priv), signReceipt(failedRollout, 'box-1', box.priv), signReceipt(sameSecond, 'box-1', box.priv)], observed: { service: 'web', commit: sha('a'), configurationDigest: 'g' } })).toMatchObject({ kind: 'restored_older', failedTarget: sha('b') });
    // The follower's clock reads 300 ms before its promotion's.
    const early = deployment(sha('b'), receiptDigest(p2), '2026-01-01T23:59:59.700Z', receiptDigest(d1));
    expect(matchDeploymentChain({ ...base, deployments: [signReceipt(d1, 'box-1', box.priv), signReceipt(early, 'box-1', box.priv)], observed: { service: 'web', commit: sha('b'), configurationDigest: 'g' } })).toMatchObject({ kind: 'serving_target' });
    const broken = deployment(sha('b'), receiptDigest(p2), '2026-01-02T00:05:00Z', 'f'.repeat(64));
    expect(matchDeploymentChain({ ...base, deployments: [signReceipt(d1, 'box-1', box.priv), signReceipt(broken, 'box-1', box.priv)], observed: { service: 'web', commit: sha('b'), configurationDigest: 'g' } })).toMatchObject({ kind: 'failed' });
    expect(matchDeploymentChain({ ...base, deployments: [signReceipt(d1, 'box-1', box.priv)], observed: { service: 'web', commit: sha('c'), configurationDigest: 'g' } })).toEqual({ kind: 'failed', reason: 'the serving release has no deployment receipt' });
    const p3 = promotion(sha('c'), '2026-01-03T00:00:00Z', receiptDigest(p2));
    const d3 = deployment(sha('c'), receiptDigest(p3), '2026-01-03T00:05:00Z', receiptDigest(d2));
    const three = [signReceipt(d1, 'box-1', box.priv), signReceipt(d2, 'box-1', box.priv), signReceipt(d3, 'box-1', box.priv)];
    const named = { ...base, promotions: [...promotions, signReceipt(p3, 'ci-1', ci.priv)], deployments: three, observed: { service: 'web', commit: sha('c'), configurationDigest: 'g' } };
    expect(matchDeploymentChain({ ...named, target: receiptDigest(p2) })).toMatchObject({ kind: 'superseded', newer: receiptDigest(p3) });
    expect(matchDeploymentChain(named)).toMatchObject({ kind: 'serving_target', promotion: receiptDigest(p3) });
    const refused = promotion(sha('d'), '2026-01-04T00:00:00Z', receiptDigest(p3), 'refused');
    expect(matchDeploymentChain({ ...named, promotions: [...named.promotions, signReceipt(refused, 'ci-1', ci.priv)], target: receiptDigest(refused) })).toEqual({ kind: 'failed', reason: 'the intended promotion was refused' });
  });

  it('supports an activation only for the running tuple and a claim it names', async () => {
    const receipt: ActivationReceipt = { schema: 'activation/v1', bundle: 'routes', commit: sha('a'), registryDigest: 'r', ingressDigest: 'i', configurationDigest: 'g', claimIds: ['example-feature.primary'], deployment: 'd'.repeat(64), at: '2026-01-01T00:00:00Z', previous: null };
    const expected = { commit: sha('a'), registryDigest: 'r', ingressDigest: 'i', configurationDigest: 'g', deployment: receipt.deployment, bundle: 'routes' };
    const check = (signed: ReturnType<typeof signReceipt<ActivationReceipt>>, claimId = 'example-feature.primary') => {
      const payload = { signed, expected: { ...expected, configurationDigest: signed.receipt.configurationDigest } };
      return activationAdapter(keys, expected).check({ kind: 'activation', ref: 'routes', digest: digestOf(payload), payload }, { claimId, sentenceDigest: 'x', requirements: [] }, new AbortController().signal);
    };
    const signed = signReceipt(receipt, 'box-1', box.priv);
    expect((await check(signed)).verdict).toBe('supported');
    expect((await check(signReceipt({ ...receipt, configurationDigest: 'changed' }, 'box-1', box.priv))).verdict).toBe('contradicted');
    expect((await check(signReceipt({ ...receipt, bundle: 'other' }, 'box-1', box.priv))).verdict).toBe('contradicted');
    expect((await check(signed, 'other-feature.primary')).verdict).toBe('contradicted');
  });

  describe('key roles and chain heads', () => {
    const p1 = promotion(sha('a'), '2026-01-01T00:00:00Z', null);
    const p2 = promotion(sha('b'), '2026-01-02T00:00:00Z', receiptDigest(p1));
    const d1 = deployment(sha('a'), receiptDigest(p1), '2026-01-01T00:05:00Z', null);
    const d2 = deployment(sha('b'), receiptDigest(p2), '2026-01-02T00:05:00Z', receiptDigest(d1));
    // The follower signs a promotion of a commit CI never promoted, then a deployment that follows it.
    const forgedPromotion = promotion(sha('f'), '2026-01-02T01:00:00Z', receiptDigest(p2));
    const forgedDeployment = deployment(sha('f'), receiptDigest(forgedPromotion), '2026-01-02T01:05:00Z', receiptDigest(d2));
    const realPromotions = [signReceipt(p1, 'ci-1', ci.priv), signReceipt(p2, 'ci-1', ci.priv)];
    const realDeployments = [signReceipt(d1, 'box-1', box.priv), signReceipt(d2, 'box-1', box.priv)];
    const forged = {
      service: 'web', pointer: 'ready',
      promotions: [...realPromotions, signReceipt(forgedPromotion, 'box-1', box.priv)],
      deployments: [...realDeployments, signReceipt(forgedDeployment, 'box-1', box.priv)],
      observed: { service: 'web', commit: sha('f'), configurationDigest: 'g' },
    };
    const bound: ReceiptKeys = new Map([
      ['ci-1', { publicKey: ci.pub, schemas: ['promotion/v1'] }],
      ['box-1', { publicKey: box.pub, schemas: ['deployment/v1', 'activation/v1'] }],
    ]);
    const record = (payload: unknown) => ({ kind: 'deployment' as const, ref: 'release', digest: digestOf(payload), payload });
    const claim = { claimId: 'example-feature.primary', sentenceDigest: 'x', requirements: [] };

    it('refuses a promotion signed by the follower key, with plain or bound keys, with or without a target', async () => {
      for (const pinned of [keys, bound] as ReceiptKeys[]) {
        expect(matchDeploymentChain({ ...forged, keys: pinned })).toMatchObject({ kind: 'failed' });
        expect(matchDeploymentChain({ ...forged, keys: pinned, target: receiptDigest(p2) })).toMatchObject({ kind: 'failed' });
        const adapter = deploymentAdapter(pinned, { service: 'web', pointer: 'ready', observed: forged.observed, target: receiptDigest(p2) });
        const result = await adapter.check(record({ promotions: forged.promotions, deployments: forged.deployments }), claim, new AbortController().signal);
        expect(result.verdict).toBe('contradicted');
      }
      expect(matchDeploymentChain({ ...forged, keys })).toEqual({ kind: 'failed', reason: 'one unbound key signs both promotions and deployments' });
      // The follower's public key pinned again under a second id signs the promotion.
      const aliased = new Map([...keys, ['box-alias', box.pub]]);
      const viaAlias = { ...forged, promotions: [...realPromotions, signReceipt(forgedPromotion, 'box-alias', box.priv)] };
      expect(matchDeploymentChain({ ...viaAlias, keys: aliased })).toEqual({ kind: 'failed', reason: 'one unbound key signs both promotions and deployments' });
      expect(verifySignedReceipt(signReceipt(forgedPromotion, 'box-1', box.priv), bound)).toEqual({ ok: false, reason: 'the signing key is not pinned for this receipt type' });
    });

    it('verifies a valid chain with plain and with bound keys', async () => {
      const valid = { service: 'web', pointer: 'ready', promotions: realPromotions, deployments: realDeployments, observed: { service: 'web', commit: sha('b'), configurationDigest: 'g' } };
      // The follower key signing a promotion of another pointer leaves this pointer's chain to CI alone.
      const otherPointer = signReceipt({ ...promotion(sha('c'), '2026-01-01T00:00:00Z', null), pointer: 'other' }, 'box-1', box.priv);
      expect(matchDeploymentChain({ ...valid, promotions: [...realPromotions, otherPointer], keys })).toMatchObject({ kind: 'serving_target', promotion: receiptDigest(p2) });
      for (const pinned of [keys, bound] as ReceiptKeys[]) {
        expect(matchDeploymentChain({ ...valid, keys: pinned })).toMatchObject({ kind: 'serving_target', promotion: receiptDigest(p2) });
        const adapter = deploymentAdapter(pinned, { service: 'web', pointer: 'ready', observed: valid.observed, promotionHead: receiptDigest(p2), deploymentHead: receiptDigest(d2) });
        const result = await adapter.check(record({ promotions: realPromotions, deployments: realDeployments }), claim, new AbortController().signal);
        expect(result).toMatchObject({ verdict: 'supported', detail: 'serving_target' });
      }
    });

    it('refuses an activation signed by a key bound to promotions, in every reader', async () => {
      const tuple = { commit: sha('a'), registryDigest: 'r', ingressDigest: 'i', configurationDigest: 'g', deployment: 'd'.repeat(64) };
      const activation: ActivationReceipt = { schema: 'activation/v1', bundle: 'routes', ...tuple, claimIds: ['example-feature.primary'], at: '2026-01-01T00:00:00Z', previous: null };
      const byPromoter = signReceipt(activation, 'ci-1', ci.priv);
      const payload = { signed: byPromoter };
      const adapter = activationAdapter(bound, { ...tuple, bundle: 'routes' });
      expect((await adapter.check({ kind: 'activation', ref: 'routes', digest: digestOf(payload), payload }, claim, new AbortController().signal)).verdict).toBe('contradicted');
      expect(() => verifiedActiveClaims([byPromoter], bound, tuple)).toThrow('activation_signature');
      expect(verifiedActiveClaims([signReceipt(activation, 'box-1', box.priv)], bound, tuple).claimIds).toEqual(['example-feature.primary']);
      const store = new InMemoryEvidenceObjectStore();
      await expect(archiveReceipt(store, 'example', byPromoter, bound)).rejects.toThrow('the signing key is not pinned for this receipt type');
      await archiveReceipt(store, 'example', byPromoter);
      await expect(readReceiptInventory(store, 'example', bound)).rejects.toThrow('receipt_signature:the signing key is not pinned for this receipt type');
    });

    it('fails a trimmed or stale chain against the host-pinned heads', async () => {
      // B was promoted but never rolled out, so the service still serves A.
      const observed = { service: 'web', commit: sha('a'), configurationDigest: 'g' };
      const base = { service: 'web', pointer: 'ready', keys, observed, deployments: [signReceipt(d1, 'box-1', box.priv)] };
      expect(matchDeploymentChain({ ...base, promotions: realPromotions }).kind).toBe('failed');
      const trimmed = [signReceipt(p1, 'ci-1', ci.priv)];
      expect(matchDeploymentChain({ ...base, promotions: trimmed, promotionHead: receiptDigest(p2) })).toEqual({ kind: 'failed', reason: 'the promotion chain does not end at its pinned head' });
      expect(matchDeploymentChain({ ...base, promotions: realPromotions, deploymentHead: receiptDigest(d2) })).toEqual({ kind: 'failed', reason: 'the deployment chain does not end at its pinned head' });
      const payload = { promotions: trimmed, deployments: base.deployments };
      const unpinned = deploymentAdapter(keys, { service: 'web', pointer: 'ready', observed });
      expect(await unpinned.check(record(payload), claim, new AbortController().signal)).toMatchObject({ verdict: 'contradicted', detail: 'unpinned_head' });
      const pinned = deploymentAdapter(keys, { service: 'web', pointer: 'ready', observed, promotionHead: receiptDigest(p2) });
      expect(await pinned.check(record(payload), claim, new AbortController().signal)).toMatchObject({ verdict: 'contradicted', detail: 'failed' });
    });
  });
});
