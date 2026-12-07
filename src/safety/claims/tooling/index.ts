/**
 * @module safety/claims/tooling
 *
 * Tooling that turns CI artifacts into claim evidence: browser reports, coverage, source and template text, absence
 * records, catalog dependencies, captures and fixtures, persistence results, analytics transports, receipts and bundles.
 */
export * from './BrowserEvidenceReport';
export * from './ClaimCoverage';
export * from './SourceTextScan';
export * from './AbsenceEvidence';
export * from './CatalogDependencyGraph';
export * from './CaptureEvidence';
export * from './FixtureManifest';
export * from './CaptureDriver';
export * from './HistoricalCaptureEvidence';
export * from './PersistenceEvidence';
export * from './AnalyticsTransportVerifier';
export * from './DeploymentEvidence';
export * from './EvidenceBundle';
export { migrateFlatReceipts, readReceiptInventory, type ReceiptInventoryOptions } from './ReceiptInventory';
export * from './DeploymentWitness';
