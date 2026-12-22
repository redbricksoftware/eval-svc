/**
 * What fetchOllamaPinned really sends, over real sockets. The host name exists
 * nowhere: it resolves, by the stub below, to addresses on this machine, so a
 * response proves that the validated addresses were used.
 */
import { jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tls from 'node:tls';

const HOST = 'ollama.example.com';
const lookupMock =
  jest.fn<
    (
      hostname: string,
      opts: { all: true },
    ) => Promise<Array<{ address: string; family: number }>>
  >();
jest.unstable_mockModule('node:dns/promises', () => ({ lookup: lookupMock }));
// The servers listen on 127.0.0.1, which must count as a public address here.
jest.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  isBlockedIp: () => false,
}));
const { fetchOllamaPinned } = await import('./ollama-ssrf.guard.js');

function selfSignedCertificate(name: string): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'kf-test-cert-'));
  try {
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      // prettier-ignore
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
        '-subj', '/CN=kf-test-ollama', '-addext', `subjectAltName=DNS:${name}`,
        '-keyout', key, '-out', cert,
      ],
      { stdio: 'pipe' },
    );
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('fetchOllamaPinned over real sockets', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const certificate = selfSignedCertificate(HOST);
  const trusted = tls.getCACertificates('default');
  let server: http.Server | https.Server;
  let requests: Array<{ url?: string; host?: string }>;

  const answer: http.RequestListener = (req, res) => {
    requests.push({ url: req.url, host: req.headers.host });
    if (req.url === '/moved') {
      res.writeHead(302, { location: '/api/tags' }).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end('{"models":[]}');
  };
  const listen = async (
    created: http.Server | https.Server,
  ): Promise<number> => {
    server = created;
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    return (server.address() as AddressInfo).port;
  };

  beforeAll(() => {
    process.env.NODE_ENV = 'production'; // no unpinned loopback
    tls.setDefaultCACertificates([...trusted, certificate.cert]);
  });
  afterAll(() => {
    process.env.NODE_ENV = prevNodeEnv;
    tls.setDefaultCACertificates(trusted);
  });
  beforeEach(() => {
    requests = [];
    lookupMock
      .mockReset()
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('reaches an https host, whose certificate names the host and not the address', async () => {
    const port = await listen(https.createServer(certificate, answer));
    const res = await fetchOllamaPinned(`https://${HOST}:${port}`, '/api/tags');
    expect(await res.json()).toEqual({ models: [] });
    expect(requests).toEqual([{ url: '/api/tags', host: `${HOST}:${port}` }]);
    expect(lookupMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a certificate for another host', async () => {
    const port = await listen(https.createServer(certificate, answer));
    await expect(
      fetchOllamaPinned(`https://other.example.com:${port}`, '/api/tags'),
    ).rejects.toMatchObject({
      cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
    });
    expect(requests).toEqual([]);
  });

  it('reaches an http host, and sends its name', async () => {
    const port = await listen(http.createServer(answer));
    const res = await fetchOllamaPinned(`http://${HOST}:${port}`, '/api/tags');
    expect(res.status).toBe(200);
    expect(requests).toEqual([{ url: '/api/tags', host: `${HOST}:${port}` }]);
  });

  it('ignores a user name in the base URL', async () => {
    const port = await listen(http.createServer(answer));
    const res = await fetchOllamaPinned(
      `http://user:pass@${HOST}:${port}`,
      '/api/tags',
    );
    expect(res.status).toBe(200);
  });

  it('tries the next address when the first cannot be reached', async () => {
    lookupMock.mockResolvedValue([
      { address: '::1', family: 6 },
      { address: '127.0.0.1', family: 4 },
    ]);
    const port = await listen(http.createServer(answer));
    const res = await fetchOllamaPinned(`http://${HOST}:${port}`, '/api/tags');
    expect(res.status).toBe(200);
  });

  it('does not follow a redirect', async () => {
    const port = await listen(http.createServer(answer));
    await expect(
      fetchOllamaPinned(`http://${HOST}:${port}`, '/moved'),
    ).rejects.toThrow();
    expect(requests.map((r) => r.url)).toEqual(['/moved']);
  });
});
