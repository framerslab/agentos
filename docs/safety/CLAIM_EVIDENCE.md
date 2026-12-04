# Claim evidence

Import the verifier and canonical digest from `@framers/agentos/safety/claims`. A claim lists the evidence it requires by kind and reference. `EvidenceClaimVerifier` authorizes the claim only when every record is present, its payload matches its canonical digest, and the registered adapter returns `supported` on a deterministic basis. Missing records, malformed results, timeouts and similarity scores block authorization.

```ts
import { EvidenceClaimVerifier, allAuthorized, digestOf } from '@framers/agentos/safety/claims';
import { activationAdapter } from '@framers/agentos/safety/claims/tooling';

// The host supplies pinned public keys, an observed running tuple and
// a bundle digest it has checked with readBackBundle.
const verifier = new EvidenceClaimVerifier({
  adapters: [activationAdapter(pinnedKeys, { ...observedTuple, bundle: verifiedBundleDigest })],
});
const payload = { signed: activationReceipt };
const report = await verifier.verify(
  [{
    claimId: 'example.primary',
    sentenceDigest: digestOf('The example feature is active.'),
    requirements: [{ kind: 'activation', ref: 'current-release' }],
  }],
  [{ kind: 'activation', ref: 'current-release', digest: digestOf(payload), payload }],
);
const authorized = allAuthorized(report);
```

## Evidence tooling

Import these helpers from `@framers/agentos/safety/claims/tooling`.

| Area | Operations |
| --- | --- |
| Browser reports | `normalizePlaywrightReport` reads browser test results. `reconcileInvocations` checks the reports against the run's invocation manifest. |
| Coverage | `enumerateClaimCases` lists claim variants. `planScenarios` checks case counts against a budget. |
| Source and templates | `scanSourceText` and `htmlTemplateText` extract text from source and templates. The host passes its TypeScript compiler module for source scans. |
| Capability absence | `buildAbsenceRecord` records selectors, scan scope and probe results. `absenceAdapter` checks those records. |
| Catalog dependencies | `dependencyManifest` tracks which catalog nodes a context reaches. `compareManifests` compares dependency and rendered text digests. |
| Captures and fixtures | `validateCaptureSet` and `validateFixtureManifest` validate manifests. `runCaptures` executes the caller's capture driver. `historicalCaptureAdapter` checks dated history placements. |
| Persistence | `sinkObservations` records inspected sinks. `verifyNoContentWrites` and `suppressionResult` evaluate persistence evidence. |
| Analytics | `verifyAnalyticsTransports` checks destinations, consent phases, storage, payloads and CSP observations. |

## Signed receipts

`signReceipt` signs the receipt and its key ID together as canonical JSON with a caller-supplied Ed25519 PKCS #8 PEM private key. `verifySignedReceipt` verifies that signature against the Ed25519 SPKI PEM public key pinned under the same ID. The host supplies and manages the keys, and selects the keys authorized for its evidence sources. Receipt bodies carry UTC timestamps and link to predecessors by the canonical digest returned by `receiptDigest`.

The host pins keys as a `ReceiptKeys` map from key ID to either a PEM string or a `PinnedReceiptKey` (`{ publicKey, schemas }`). A bound key verifies only the receipt schemas it names (`promotion/v1`, `deployment/v1`, `activation/v1`), and every reader refuses a receipt of another schema signed with it: `verifySignedReceipt`, `matchDeploymentChain`, `deploymentAdapter`, `activationAdapter`, `verifiedActiveClaims` and `readReceiptInventory`. A PEM string is an unbound key that verifies any schema. `matchDeploymentChain` refuses an unbound key that signs both a promotion of the pointer and a deployment of the service it checks, so a follower's key never promotes what it deploys; it compares the public keys themselves, so pinning one key under two IDs changes nothing. Bind each key to its role to keep the promotion key from signing activations as well.

```ts
const pinnedKeys: ReceiptKeys = new Map([
  ['ci-1', { publicKey: promoterPublicKeyPem, schemas: ['promotion/v1'] }],
  ['box-1', { publicKey: followerPublicKeyPem, schemas: ['deployment/v1', 'activation/v1'] }],
]);
```

A promotion receipt identifies the pointer and its outcome. A deployment receipt identifies the release observed by the follower. `matchDeploymentChain` requires both complete chains, checks the follower's link to its promotion, and compares the latest deployment with the host's observation. It reports a serving target, a verified supersession, a restored release or a failed check. A restoration must match a prior deployment of the same executable, configuration and routes. It blocks deployment evidence for the intended target. `promotionHead` and `deploymentHead` name the last receipt of each chain in the host's own inventory; a chain that ends anywhere else fails, so a trimmed or replayed chain cannot present an older promotion as the latest. `deploymentAdapter` uses the pointer, service, observation, target and heads supplied by the host. Its chains come from the evidence record, so it contradicts every claim unless the host supplies `target` or `promotionHead`.

An activation receipt ties the named claim IDs to a bundle and to the running commit, registry, ingress, configuration and deployment. `activationAdapter` checks the receipt against the host's expected tuple and bundle. `verifiedActiveClaims` collects the claims in a set of verified activations for the observed tuple. `readReceiptInventory` validates archived envelopes and rejects conflicts. `orderedReceiptChain` checks the complete predecessor chain in the namespace selected by the host.

## Content-addressed bundles

`bundleManifest` describes a CI run and its files in path order. Each entry records its relative path, SHA-256 digest, byte length and content type. `sealBundle` checks the exact file set, writes and reads back each unique blob, then writes and reads back the canonical manifest. Files are addressed by their byte digests and manifests by their canonical JSON digests. The caller supplies a store with atomic put-if-absent writes and read access. A retry reuses matching objects.

`readBackBundle` checks a manifest and its referenced blobs against their addresses and sizes. A missing or changed object makes the read fail. `archiveReceipt` and `addReference` write immutable objects alongside a bundle so its digest stays stable. `retentionState` computes whether a serving or rollback reference retains a bundle and when the grace period expires. A release record keeps the same bundle digest, kind, receipt digest and opening time as the reference it releases. The function considers both archived versions as one reference and uses its release time. A later hold has its own opening time. The host handles deletion.
