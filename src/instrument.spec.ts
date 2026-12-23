import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';

const ROOT = process.cwd();

/** What of the libraries is patched once an ES module, as main.ts is one, has imported them. */
const PROBE = `
import express from 'express';
import { Redis } from 'ioredis';
import http from 'node:http';
import pg from 'pg';
console.log(JSON.stringify({
  http: Boolean(http.Server.prototype.emit.__wrapped),
  express: Boolean(express.application.use.__wrapped),
  redis: Boolean(Redis.prototype.sendCommand.__wrapped),
  pg: Boolean(pg.Client.prototype.query.__wrapped),
}));
process.exit(0);
`;

describe('instrument.ts', () => {
  let dir: string;

  beforeAll(async () => {
    // Below node_modules, so that the compiled files find the packages.
    const cache = join(ROOT, 'node_modules', '.cache');
    await mkdir(cache, { recursive: true });
    dir = await mkdtemp(join(cache, 'instrument-'));
    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    for (const name of ['instrument', 'tracing', 'otel-shutdown']) {
      const source = await readFile(join(ROOT, 'src', `${name}.ts`), 'utf8');
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
      });
      await writeFile(join(dir, `${name}.js`), outputText);
    }
    await writeFile(join(dir, 'probe.js'), PROBE);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function patched(otelEnabled: string): Promise<unknown> {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', './instrument.js', 'probe.js'],
      {
        cwd: dir,
        env: {
          ...process.env,
          NODE_OPTIONS: '',
          OTEL_ENABLED: otelEnabled,
          OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9',
        },
      },
    );
    return JSON.parse(stdout.trim().split('\n').at(-1)!);
  }

  it('patches the libraries before the service imports them', async () => {
    expect(await patched('true')).toEqual({
      http: true,
      express: true,
      redis: true,
      pg: true,
    });
  }, 30_000);

  it('does nothing when tracing is off', async () => {
    expect(await patched('false')).toEqual({
      http: false,
      express: false,
      redis: false,
      pg: false,
    });
  }, 30_000);

  it('is preloaded by every start script', async () => {
    const { scripts } = JSON.parse(
      await readFile(join(ROOT, 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    for (const name of ['start', 'start:dev', 'start:debug', 'start:prod']) {
      expect(scripts[name]).toContain('node --import ./dist/instrument.js');
    }
  });
});
