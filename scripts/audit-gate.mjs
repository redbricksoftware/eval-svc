#!/usr/bin/env node
// CI-agnostic prod-dependency audit gate. Fails on any HIGH/CRITICAL advisory
// in the production dependency tree EXCEPT those explicitly allowlisted below.
//
// Run: node scripts/audit-gate.mjs   (or `npm run audit:gate`)
//
// Allowlist entries are accepted-risk residuals. Each MUST carry a reason and an
// owner-reviewed expiry intent. Re-evaluate whenever the upstream fix lands.

import { execSync } from 'node:child_process';

/** GHSA advisory IDs we have explicitly accepted (see docs/security-audit). */
const ALLOWLIST = new Set([
  // eval-svc has no accepted high/critical residuals as of 2026-05-28.
]);

const SEVERITIES = new Set(['high', 'critical']);

let raw;
try {
  raw = execSync('npm audit --omit=dev --json', { encoding: 'utf8' });
} catch (e) {
  // npm audit exits non-zero when vulnerabilities exist; stdout still holds JSON.
  raw = e.stdout?.toString() ?? '';
}

let report;
try {
  report = JSON.parse(raw);
} catch {
  console.error('audit-gate: could not parse `npm audit --json` output');
  process.exit(2);
}

// When the audit itself fails, npm still prints JSON: an error, without these.
const isObject = (value) => typeof value === 'object' && value !== null;
if (report?.error || !isObject(report?.vulnerabilities) || !isObject(report.metadata)) {
  const reason = report?.error?.summary || report?.message || 'the report is incomplete';
  console.error(`audit-gate: npm audit did not run: ${reason}`);
  process.exit(2);
}

const vulns = report.vulnerabilities;
const ghsaOf = (url) => (typeof url === 'string' ? url.split('/').pop() : undefined);

const blocking = [];
for (const [name, info] of Object.entries(vulns)) {
  if (!SEVERITIES.has(info.severity)) continue;
  const directIds = (info.via ?? [])
    .filter((v) => typeof v === 'object' && v.url)
    .map((v) => ghsaOf(v.url))
    .filter(Boolean);
  if (directIds.length === 0) continue; // transitive-only edge; source pkg handled separately
  if (directIds.every((id) => ALLOWLIST.has(id))) continue;
  blocking.push({ name, severity: info.severity, ids: directIds });
}

if (blocking.length === 0) {
  console.log('audit-gate: PASS — no un-allowlisted high/critical prod advisories');
  process.exit(0);
}

console.error('audit-gate: FAIL — un-allowlisted high/critical prod advisories:');
for (const b of blocking) {
  console.error(`  [${b.severity.toUpperCase()}] ${b.name}  (${b.ids.join(', ')})`);
}
process.exit(1);
