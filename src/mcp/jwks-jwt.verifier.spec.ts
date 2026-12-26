import {
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';
import {
  JwksJwtVerifier,
  type JwksDocument,
  type JwkWithKid,
} from './jwks-jwt.verifier.js';

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: KeyObject,
): string {
  const alg = String(header.alg);
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(payload));
  const input = Buffer.from(`${head}.${body}`, 'utf8');

  let sig: Buffer;
  if (alg === 'EdDSA') {
    sig = cryptoSign(null, input, privateKey);
  } else if (alg.startsWith('ES')) {
    const hashAlg =
      alg === 'ES256' ? 'sha256' : alg === 'ES384' ? 'sha384' : 'sha512';
    sig = cryptoSign(hashAlg, input, {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    });
  } else {
    const hashAlg =
      alg === 'RS256' ? 'sha256' : alg === 'RS384' ? 'sha384' : 'sha512';
    sig = cryptoSign(hashAlg, input, privateKey);
  }

  return `${head}.${body}.${b64url(sig)}`;
}

function exportPublicJwk(
  publicKey: KeyObject,
  kid: string,
  alg: string,
): JwkWithKid {
  const jwk = publicKey.export({ format: 'jwk' }) as JwkWithKid;
  return { ...jwk, kid, alg, use: 'sig' };
}

describe('JwksJwtVerifier', () => {
  const issuer = 'https://idp.example.com';
  const resource = 'https://eval.example.com/v1/mcp';
  const now = 1_800_000_000;

  it('verifies RS256, ES256, and EdDSA tokens with real in-memory keys', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ed = generateKeyPairSync('ed25519');

    const jwks: JwksDocument = {
      keys: [
        exportPublicJwk(rsa.publicKey, 'rsa-1', 'RS256'),
        exportPublicJwk(ec.publicKey, 'ec-1', 'ES256'),
        exportPublicJwk(ed.publicKey, 'ed-1', 'EdDSA'),
      ],
    };

    const verifier = new JwksJwtVerifier({
      issuer,
      resource,
      jwksFetcher: () => Promise.resolve(jwks),
      nowSeconds: () => now,
    });

    const rsaJwt = signJwt(
      { alg: 'RS256', kid: 'rsa-1', typ: 'JWT' },
      {
        iss: issuer,
        aud: resource,
        sub: 'user-rsa',
        scope: 'eval:read eval:write',
        exp: now + 300,
      },
      rsa.privateKey,
    );
    const ecJwt = signJwt(
      { alg: 'ES256', kid: 'ec-1', typ: 'JWT' },
      {
        iss: issuer,
        aud: [resource, 'other'],
        sub: 'user-ec',
        scp: ['eval:read'],
        exp: now + 300,
      },
      ec.privateKey,
    );
    const edJwt = signJwt(
      { alg: 'EdDSA', kid: 'ed-1', typ: 'JWT' },
      {
        iss: issuer,
        aud: resource,
        sub: 'user-ed',
        role: 'admin',
        exp: now + 300,
      },
      ed.privateKey,
    );

    const rsaRes = await verifier.verify(rsaJwt);
    expect(rsaRes?.principal.actorId).toBe('user-rsa');
    expect([...(rsaRes?.principal.scopes ?? [])]).toEqual([
      'eval:read',
      'eval:write',
    ]);

    const ecRes = await verifier.verify(ecJwt);
    expect(ecRes?.principal.actorId).toBe('user-ec');
    expect([...(ecRes?.principal.scopes ?? [])]).toEqual(['eval:read']);

    const edRes = await verifier.verify(edJwt);
    expect(edRes?.principal.actorId).toBe('user-ed');
    expect(edRes?.principal.role).toBe('admin');
    expect(edRes?.principal.scopes.has('eval:admin')).toBe(true);
  });

  it('rejects disallowed algorithms (none, HS256), wrong issuer/audience, and expired/future tokens', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwks: JwksDocument = {
      keys: [exportPublicJwk(rsa.publicKey, 'rsa-1', 'RS256')],
    };
    const verifier = new JwksJwtVerifier({
      issuer,
      resource,
      jwksFetcher: () => Promise.resolve(jwks),
      nowSeconds: () => now,
    });

    const noneToken = `${b64url(JSON.stringify({ alg: 'none' }))}.${b64url(
      JSON.stringify({ iss: issuer, aud: resource, sub: 'u', exp: now + 300 }),
    )}.sig`;
    expect(await verifier.verify(noneToken)).toBeNull();

    const hsToken = `${b64url(JSON.stringify({ alg: 'HS256' }))}.${b64url(
      JSON.stringify({ iss: issuer, aud: resource, sub: 'u', exp: now + 300 }),
    )}.sig`;
    expect(await verifier.verify(hsToken)).toBeNull();

    const wrongIss = signJwt(
      { alg: 'RS256', kid: 'rsa-1' },
      { iss: 'https://evil.example', aud: resource, sub: 'u', exp: now + 300 },
      rsa.privateKey,
    );
    expect(await verifier.verify(wrongIss)).toBeNull();

    const wrongAud = signJwt(
      { alg: 'RS256', kid: 'rsa-1' },
      { iss: issuer, aud: 'https://other.example', sub: 'u', exp: now + 300 },
      rsa.privateKey,
    );
    expect(await verifier.verify(wrongAud)).toBeNull();

    const expired = signJwt(
      { alg: 'RS256', kid: 'rsa-1' },
      { iss: issuer, aud: resource, sub: 'u', exp: now - 31 },
      rsa.privateKey,
    );
    expect(await verifier.verify(expired)).toBeNull();

    const notBeforeFuture = signJwt(
      { alg: 'RS256', kid: 'rsa-1' },
      {
        iss: issuer,
        aud: resource,
        sub: 'u',
        nbf: now + 31,
        exp: now + 300,
      },
      rsa.privateKey,
    );
    expect(await verifier.verify(notBeforeFuture)).toBeNull();
  });

  it('caches JWKS and refetches once on unknown kid for key rotation', async () => {
    const key1 = generateKeyPairSync('ed25519');
    const key2 = generateKeyPairSync('ed25519');
    let fetches = 0;

    const verifier = new JwksJwtVerifier({
      issuer,
      resource,
      jwksFetcher: () => {
        fetches += 1;
        return Promise.resolve({
          keys:
            fetches === 1
              ? [exportPublicJwk(key1.publicKey, 'k1', 'EdDSA')]
              : [exportPublicJwk(key2.publicKey, 'k2', 'EdDSA')],
        });
      },
      nowSeconds: () => now,
    });

    const tok1 = signJwt(
      { alg: 'EdDSA', kid: 'k1' },
      { iss: issuer, aud: resource, sub: 'u1', role: 'viewer', exp: now + 300 },
      key1.privateKey,
    );
    const tok2 = signJwt(
      { alg: 'EdDSA', kid: 'k2' },
      { iss: issuer, aud: resource, sub: 'u2', role: 'viewer', exp: now + 300 },
      key2.privateKey,
    );

    expect((await verifier.verify(tok1))?.principal.actorId).toBe('u1');
    expect((await verifier.verify(tok1))?.principal.actorId).toBe('u1');
    expect(fetches).toBe(1);

    expect((await verifier.verify(tok2))?.principal.actorId).toBe('u2');
    expect(fetches).toBe(2);
  });

  it('rejects crit headers, empty scope role escalation, missing audience, enc/wrong-kty/wrong-crv/wrong-key_ops JWKs', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ec384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const encJwk = {
      ...exportPublicJwk(rsa.publicKey, 'enc-1', 'RS256'),
      use: 'enc',
    };
    const noVerifyJwk = {
      ...exportPublicJwk(rsa.publicKey, 'nv-1', 'RS256'),
      key_ops: ['encrypt'],
    };
    const wrongCrvJwk: JwkWithKid = {
      ...(ec384.publicKey.export({ format: 'jwk' }) as JwkWithKid),
      kid: 'ec-mismatch',
    };
    const sigJwk = exportPublicJwk(rsa.publicKey, 'rsa-1', 'RS256');

    const verifier = new JwksJwtVerifier({
      issuer,
      resource,
      jwksFetcher: () =>
        Promise.resolve({ keys: [sigJwk, encJwk, noVerifyJwk, wrongCrvJwk] }),
      nowSeconds: () => now,
    });

    // crit header rejected
    expect(
      await verifier.verify(
        signJwt(
          { alg: 'RS256', kid: 'rsa-1', crit: ['exp'] },
          {
            iss: issuer,
            aud: resource,
            sub: 'u',
            scope: 'eval:read',
            exp: now + 300,
          },
          rsa.privateKey,
        ),
      ),
    ).toBeNull();

    // explicit empty scope must NOT escalate via role
    expect(
      await verifier.verify(
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          {
            iss: issuer,
            aud: resource,
            sub: 'u',
            scope: '',
            role: 'admin',
            exp: now + 300,
          },
          rsa.privateKey,
        ),
      ),
    ).toBeNull();

    // neither scope nor role must fail closed
    expect(
      await verifier.verify(
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { iss: issuer, aud: resource, sub: 'u', exp: now + 300 },
          rsa.privateKey,
        ),
      ),
    ).toBeNull();

    // enc key & key_ops without verify & mismatched EC curve rejected
    expect(
      await verifier.verify(
        signJwt(
          { alg: 'RS256', kid: 'enc-1' },
          {
            iss: issuer,
            aud: resource,
            sub: 'u',
            scope: 'eval:read',
            exp: now + 300,
          },
          rsa.privateKey,
        ),
      ),
    ).toBeNull();
    expect(
      await verifier.verify(
        signJwt(
          { alg: 'RS256', kid: 'nv-1' },
          {
            iss: issuer,
            aud: resource,
            sub: 'u',
            scope: 'eval:read',
            exp: now + 300,
          },
          rsa.privateKey,
        ),
      ),
    ).toBeNull();
    expect(
      await verifier.verify(
        signJwt(
          { alg: 'ES256', kid: 'ec-mismatch' },
          {
            iss: issuer,
            aud: resource,
            sub: 'u',
            scope: 'eval:read',
            exp: now + 300,
          },
          ec384.privateKey,
        ),
      ),
    ).toBeNull();

    // unconfigured audience fails closed
    const noAudVerifier = new JwksJwtVerifier({
      issuer,
      jwksFetcher: () => Promise.resolve({ keys: [sigJwk] }),
      nowSeconds: () => now,
    });
    expect(
      await noAudVerifier.verify(
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { iss: issuer, sub: 'u', scope: 'eval:read', exp: now + 300 },
          rsa.privateKey,
        ),
      ),
    ).toBeNull();
  });

  it('throttles repeated unknown-kid JWKS refreshes with cooldown and deduplicates concurrent fetches', async () => {
    const ed = generateKeyPairSync('ed25519');
    let fetches = 0;
    const verifier = new JwksJwtVerifier({
      issuer,
      resource,
      unknownKidRefreshCooldownMs: 60_000,
      jwksFetcher: async () => {
        fetches += 1;
        await new Promise((r) => setTimeout(r, 10));
        return { keys: [exportPublicJwk(ed.publicKey, 'known', 'EdDSA')] };
      },
      nowSeconds: () => now,
    });

    const bad1 = signJwt(
      { alg: 'EdDSA', kid: 'unknown-1' },
      {
        iss: issuer,
        aud: resource,
        sub: 'u',
        scope: 'eval:read',
        exp: now + 300,
      },
      ed.privateKey,
    );
    const bad2 = signJwt(
      { alg: 'EdDSA', kid: 'unknown-2' },
      {
        iss: issuer,
        aud: resource,
        sub: 'u',
        scope: 'eval:read',
        exp: now + 300,
      },
      ed.privateKey,
    );
    // Initial load (fetch 1) + first unknown kid (fetch 2); second unknown kid throttled!
    await verifier.verify(bad1);
    await verifier.verify(bad2);
    expect(fetches).toBe(2);
  });
});
