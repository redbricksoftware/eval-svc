import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

/** scripts/audit-gate.mjs with an `npm` that answers with the given report. */
function runGate(report: unknown, exitCode: number) {
  const bin = mkdtempSync(join(tmpdir(), 'audit-gate-'));
  try {
    writeFileSync(join(bin, 'report.json'), JSON.stringify(report));
    writeFileSync(
      join(bin, 'npm'),
      `#!/bin/sh\ncat "${join(bin, 'report.json')}"\nexit ${exitCode}\n`,
    );
    chmodSync(join(bin, 'npm'), 0o755);
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [resolve('scripts/audit-gate.mjs')],
      {
        encoding: 'utf8',
        env: { PATH: `${bin}${delimiter}${process.env.PATH}` },
      },
    );
    return { status, output: stdout + stderr };
  } finally {
    rmSync(bin, { recursive: true });
  }
}

describe('scripts/audit-gate.mjs', () => {
  const metadata = { vulnerabilities: { total: 0 } };

  it('passes a clean report', () => {
    expect(runGate({ vulnerabilities: {}, metadata }, 0).status).toBe(0);
  });

  it('fails on a high advisory', () => {
    const vulnerabilities = {
      lodash: {
        severity: 'high',
        via: [{ url: 'https://github.com/advisories/GHSA-aaaa' }],
      },
    };
    const { status, output } = runGate({ vulnerabilities, metadata }, 1);
    expect(status).toBe(1);
    expect(output).toContain('GHSA-aaaa');
  });

  it.each([
    [
      'an error of npm',
      { message: 'request failed', error: { summary: 'ECONNREFUSED' } },
    ],
    ['no list of vulnerabilities', { metadata }],
    ['no metadata', { vulnerabilities: {} }],
  ])('does not pass %s (eval-svc-007-01)', (_, report) => {
    const { status, output } = runGate(report, 1);
    expect(status).toBe(2);
    expect(output).not.toContain('PASS');
  });
});
