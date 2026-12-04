#!/usr/bin/env node
/**
 * Fails a wiki memory pass whose JUnit report holds a skipped or failed case, or lacks a passing case of a proof the
 * pass must run (.github/wiki-memory-gates.json). A proof is met only by a case titled for the pass's own backend,
 * `[B5 native] ...` (gateTitle in src/cognition/memory/suppression/__tests__/helpers/backendPass.ts), so a case that
 * also runs in another backend's job never meets that backend's proof.
 * A pass the gate file does not name has no proofs to check, so the script exits 2 for it and never reports it green.
 *
 * Usage: node scripts/wiki-memory-gates.mjs <report.xml> <pass>
 */
import { readFileSync } from 'node:fs';

const [report, pass] = process.argv.slice(2);
if (!report || !pass) {
  console.error('usage: node scripts/wiki-memory-gates.mjs <report.xml> <pass>');
  process.exit(2);
}
const xml = readFileSync(report, 'utf8');
const gates = JSON.parse(readFileSync(new URL('../.github/wiki-memory-gates.json', import.meta.url), 'utf8'));
if (!Object.hasOwn(gates, pass) || !Array.isArray(gates[pass])) {
  console.error(`::error::wiki memory (${pass}): .github/wiki-memory-gates.json names no proofs for this pass`);
  process.exit(2);
}
const required = gates[pass];
const cases = [...xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)].map((match) => ({
  name: (match[1].match(/\bname="([^"]*)"/) ?? [])[1] ?? '',
  skipped: /<skipped\b/.test(match[3] ?? ''),
  failed: /<(failure|error)\b/.test(match[3] ?? ''),
}));
const problems = [];
if (cases.length === 0) problems.push('the report holds no test case');
for (const one of cases) {
  if (one.skipped) problems.push(`skipped: ${one.name}`);
  if (one.failed) problems.push(`failed: ${one.name}`);
}
for (const gate of required) {
  if (!cases.some((one) => one.name.includes(`[${gate} ${pass}]`) && !one.skipped && !one.failed)) {
    problems.push(`no passing case of proof ${gate} on ${pass}`);
  }
}
if (problems.length > 0) {
  for (const line of problems) console.error(`::error::wiki memory (${pass}): ${line}`);
  process.exit(1);
}
console.log(`wiki memory (${pass}): ${cases.length} cases passed; proofs ${required.join(', ') || 'none'} present`);
