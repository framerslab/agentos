/**
 * @fileoverview Isomorphic, zero-Node-dependency Social Simulation, Epistemic Mind,
 * Multi-Actor Ensemble Banter, Off-Screen Life-Card, and Two-Horizon Director Core.
 *
 * Shared across interactive narrative/companion worlds, multi-agent digital-twin
 * simulations, and continuous 24/7 AI broadcast ensembles.
 *
 * Architectural Guarantees:
 * 1. Pure reducers: never calls `Date.now()` or `Math.random()` internally; all time
 *    and randomness flow through explicit `SimulationClock` and seeded `mulberry32`.
 * 2. Browser & SSR safe: zero `node:*` built-ins, `Buffer`, or `process.env` reads;
 *    `sideEffects: false` tree-shakeable subpath (`@framers/agentos/social-simulation`).
 * 3. Defamation & realm safety: `EntityRealm` (`fictional | cast | real`) blocks
 *    rumors and uncited allegations targeting `real` entities.
 *
 * @module agentos/cognition/social-simulation
 */

export * from './kernel.js';
export * from './mind.js';
export * from './ensemble.js';
export * from './director.js';
export * from './voice.js';
