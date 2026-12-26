import {
  createPublicKey,
  verify as cryptoVerify,
  type JsonWebKeyInput,
  type KeyObject,
} from 'node:crypto';
import { expandRoleScopes, type McpPrincipal } from './mcp-auth.types.js';

export const ALLOWED_JWT_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
] as const;

export type AllowedJwtAlgorithm = (typeof ALLOWED_JWT_ALGORITHMS)[number];

const ALLOWED_ALGS_SET: ReadonlySet<string> = new Set(ALLOWED_JWT_ALGORITHMS);

const DEFAULT_JWKS_TTL_MS = 5 * 60_000;
const DEFAULT_UNKNOWN_KID_COOLDOWN_MS = 30_000;
const MAX_JWKS_BYTES = 256 * 1024;
const CLOCK_SKEW_SECONDS = 30;
const MAX_CLOCK_SKEW_SECONDS = 300;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const EXPECTED_EC_CRV: Readonly<Record<string, string>> = {
  ES256: 'P-256',
  ES384: 'P-384',
  ES512: 'P-521',
};

export interface JwkWithKid extends Record<string, unknown> {
  kid?: string;
  alg?: string;
  use?: string;
  key_ops?: string[];
  crv?: string;
  kty: string;
}

export interface JwksDocument {
  keys: JwkWithKid[];
}

export type JwksFetcher = (jwksUri: string) => Promise<JwksDocument>;

export interface JwksJwtVerifierOptions {
  issuer: string;
  audience?: string | string[];
  resource?: string;
  jwksUri?: string;
  scopesClaim?: string;
  roleClaim?: string;
  jwksTtlMs?: number;
  unknownKidRefreshCooldownMs?: number;
  clockSkewSeconds?: number;
  allowMissingAudience?: boolean;
  jwksFetcher?: JwksFetcher;
  nowSeconds?: () => number;
}

export interface VerifiedJwtResult {
  principal: McpPrincipal;
  expiresAt: number;
  claims: Record<string, unknown>;
}

interface JwtHeader {
  alg: string;
  kid?: string;
  typ?: string;
  crit?: unknown;
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  if (!BASE64URL_RE.test(segment)) return null;
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function normalizeIssuer(issuer: string): string {
  return issuer.replace(/\/+$/, '');
}

function hashAlgForJwt(
  alg: AllowedJwtAlgorithm,
): 'sha256' | 'sha384' | 'sha512' | null {
  switch (alg) {
    case 'RS256':
    case 'ES256':
      return 'sha256';
    case 'RS384':
    case 'ES384':
      return 'sha384';
    case 'RS512':
    case 'ES512':
      return 'sha512';
    case 'EdDSA':
      return null;
  }
}

function isEcdsaAlg(alg: AllowedJwtAlgorithm): boolean {
  return alg === 'ES256' || alg === 'ES384' || alg === 'ES512';
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

async function defaultJwksFetcher(jwksUri: string): Promise<JwksDocument> {
  let parsed: URL;
  try {
    parsed = new URL(jwksUri);
  } catch {
    throw new Error('Invalid JWKS URI');
  }
  if (
    parsed.protocol !== 'https:' &&
    !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
  ) {
    throw new Error('JWKS URI must use HTTPS');
  }
  const res = await fetch(jwksUri, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) {
    throw new Error(`JWKS fetch failed with status ${res.status}`);
  }
  const contentLength = res.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
    if (Number(contentLength.trim()) > MAX_JWKS_BYTES) {
      throw new Error('JWKS document exceeds maximum allowed size');
    }
  }
  let rawText: string;
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_JWKS_BYTES) {
            await reader.cancel('too-large').catch(() => undefined);
            throw new Error('JWKS document exceeds maximum allowed size');
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    rawText = new TextDecoder().decode(merged);
  } else {
    rawText = await res.text();
    if (Buffer.byteLength(rawText, 'utf8') > MAX_JWKS_BYTES) {
      throw new Error('JWKS document exceeds maximum allowed size');
    }
  }
  const body: unknown = JSON.parse(rawText);
  if (
    typeof body !== 'object' ||
    body === null ||
    !Array.isArray((body as { keys?: unknown }).keys)
  ) {
    throw new Error('Invalid JWKS document: missing keys array');
  }
  return body as JwksDocument;
}

function isJwtCandidate(token: string): boolean {
  return token.split('.').length === 3;
}

export class JwksJwtVerifier {
  private readonly issuer: string;
  private readonly expectedAudiences: string[];
  private readonly jwksUri: string;
  private readonly scopesClaim: string;
  private readonly roleClaim: string;
  private readonly jwksTtlMs: number;
  private readonly unknownKidRefreshCooldownMs: number;
  private readonly clockSkewSeconds: number;
  private readonly allowMissingAudience: boolean;
  private readonly jwksFetcher: JwksFetcher;
  private readonly nowSeconds: () => number;

  private cachedKeys: JwkWithKid[] = [];
  private cachedAt = 0;
  private lastForcedRefreshAt = 0;
  private inFlightRefresh: Promise<void> | null = null;

  constructor(options: JwksJwtVerifierOptions) {
    this.issuer = normalizeIssuer(options.issuer);
    const audiences = new Set<string>();
    if (typeof options.audience === 'string' && options.audience.trim()) {
      audiences.add(options.audience.trim());
    } else if (Array.isArray(options.audience)) {
      for (const aud of options.audience) {
        if (typeof aud === 'string' && aud.trim()) {
          audiences.add(aud.trim());
        }
      }
    }
    if (typeof options.resource === 'string' && options.resource.trim()) {
      audiences.add(options.resource.trim());
    }
    this.expectedAudiences = [...audiences];
    this.jwksUri = options.jwksUri ?? `${this.issuer}/.well-known/jwks.json`;
    this.scopesClaim = options.scopesClaim ?? 'scope';
    this.roleClaim = options.roleClaim ?? 'role';
    this.jwksTtlMs = options.jwksTtlMs ?? DEFAULT_JWKS_TTL_MS;
    this.unknownKidRefreshCooldownMs =
      options.unknownKidRefreshCooldownMs ?? DEFAULT_UNKNOWN_KID_COOLDOWN_MS;
    const rawSkew = options.clockSkewSeconds ?? CLOCK_SKEW_SECONDS;
    this.clockSkewSeconds = Number.isFinite(rawSkew)
      ? Math.min(MAX_CLOCK_SKEW_SECONDS, Math.max(0, rawSkew))
      : CLOCK_SKEW_SECONDS;
    this.allowMissingAudience = options.allowMissingAudience ?? false;
    this.jwksFetcher = options.jwksFetcher ?? defaultJwksFetcher;
    this.nowSeconds =
      options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  static looksLikeJwt(token: string): boolean {
    return isJwtCandidate(token);
  }

  async verify(token: string): Promise<VerifiedJwtResult | null> {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, signatureB64] = parts;
    if (!headerB64 || !payloadB64 || !signatureB64) return null;

    const header = decodeBase64UrlJson<JwtHeader>(headerB64);
    if (!header || typeof header.alg !== 'string') return null;
    if ('crit' in header && header.crit !== undefined) return null;
    if (!ALLOWED_ALGS_SET.has(header.alg)) return null;
    const alg = header.alg as AllowedJwtAlgorithm;

    const payload = decodeBase64UrlJson<Record<string, unknown>>(payloadB64);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return null;
    }

    if (!BASE64URL_RE.test(signatureB64)) return null;
    let signature: Buffer;
    try {
      signature = Buffer.from(signatureB64, 'base64url');
    } catch {
      return null;
    }

    const jwk = await this.resolveJwk(header.kid, alg);
    if (!jwk) return null;

    let publicKey: KeyObject;
    try {
      publicKey = createPublicKey({
        key: jwk as unknown as JsonWebKeyInput['key'],
        format: 'jwk',
      });
    } catch {
      return null;
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    const hashAlg = hashAlgForJwt(alg);
    let verified: boolean;
    try {
      if (alg === 'EdDSA') {
        verified = cryptoVerify(null, signingInput, publicKey, signature);
      } else if (isEcdsaAlg(alg)) {
        verified = cryptoVerify(
          hashAlg,
          signingInput,
          { key: publicKey, dsaEncoding: 'ieee-p1363' },
          signature,
        );
      } else {
        verified = cryptoVerify(hashAlg, signingInput, publicKey, signature);
      }
    } catch {
      return null;
    }
    if (!verified) return null;

    // Validate issuer
    if (
      typeof payload.iss !== 'string' ||
      normalizeIssuer(payload.iss) !== this.issuer
    ) {
      return null;
    }

    // Validate audience / resource (fail closed if unconfigured unless opted out)
    if (this.expectedAudiences.length === 0) {
      if (!this.allowMissingAudience) return null;
    } else {
      const audClaim = payload.aud;
      const tokenAudiences =
        typeof audClaim === 'string'
          ? [audClaim]
          : Array.isArray(audClaim)
            ? audClaim.filter((a): a is string => typeof a === 'string')
            : [];
      const audMatches = tokenAudiences.some((a) =>
        this.expectedAudiences.includes(a),
      );
      if (!audMatches) return null;
    }

    // Validate exp and nbf with clock skew
    const now = this.nowSeconds();
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return null;
    }
    if (payload.exp + this.clockSkewSeconds <= now) {
      return null;
    }
    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
        return null;
      }
      if (payload.nbf - this.clockSkewSeconds > now) {
        return null;
      }
    }

    // Validate subject
    const sub = payload.sub;
    if (typeof sub !== 'string' || sub.trim().length === 0) {
      return null;
    }

    // Extract role and scopes (fail closed if neither explicit scope nor role is present)
    const rawRole: unknown = payload[this.roleClaim];
    const roleStr = typeof rawRole === 'string' ? rawRole.trim() : '';
    const hasExplicitRole = roleStr.length > 0;
    const role = hasExplicitRole ? roleStr : 'viewer';

    const hasExplicitScopesClaim =
      Object.hasOwn(payload, this.scopesClaim) ||
      (this.scopesClaim !== 'scp' && Object.hasOwn(payload, 'scp'));
    const extractedScopes = this.extractScopes(payload);
    const scopes = hasExplicitScopesClaim
      ? extractedScopes
      : hasExplicitRole
        ? expandRoleScopes(role)
        : [];
    if (scopes.length === 0) {
      return null;
    }

    return {
      principal: {
        actorId: sub.trim(),
        authMode: 'oauth',
        role,
        scopes: new Set(scopes),
      },
      expiresAt: Math.floor(payload.exp),
      claims: payload,
    };
  }

  private extractScopes(payload: Record<string, unknown>): string[] {
    const raw = payload[this.scopesClaim];
    if (typeof raw === 'string') {
      return raw
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (Array.isArray(raw)) {
      return raw
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    // Fallback to standard `scp` claim if primary scopesClaim is absent
    if (this.scopesClaim !== 'scp' && Array.isArray(payload.scp)) {
      return payload.scp
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return [];
  }

  private async resolveJwk(
    kid: string | undefined,
    alg: AllowedJwtAlgorithm,
  ): Promise<JwkWithKid | null> {
    const nowMs = Date.now();
    const expired = nowMs - this.cachedAt >= this.jwksTtlMs;
    if (this.cachedKeys.length === 0 || expired) {
      await this.refreshJwks(nowMs);
    }

    let match = this.findMatchingKey(this.cachedKeys, kid, alg);
    if (!match && kid) {
      const checkMs = Date.now();
      const canForceRefresh =
        this.lastForcedRefreshAt === 0 ||
        checkMs - this.lastForcedRefreshAt >= this.unknownKidRefreshCooldownMs;
      if (canForceRefresh) {
        this.lastForcedRefreshAt = checkMs;
        await this.refreshJwks(checkMs);
        match = this.findMatchingKey(this.cachedKeys, kid, alg);
      }
    }
    return match;
  }

  private findMatchingKey(
    keys: JwkWithKid[],
    kid: string | undefined,
    alg: AllowedJwtAlgorithm,
  ): JwkWithKid | null {
    const candidates = keys.filter((k) => {
      if (k.use && k.use !== 'sig') return false;
      if (Array.isArray(k.key_ops) && !k.key_ops.includes('verify')) {
        return false;
      }
      if (kid && k.kid !== kid) return false;
      if (k.alg && k.alg !== alg) return false;
      if (alg.startsWith('RS') && k.kty !== 'RSA') return false;
      if (alg.startsWith('ES')) {
        if (k.kty !== 'EC') return false;
        const expectedCrv = EXPECTED_EC_CRV[alg];
        if (expectedCrv && k.crv !== expectedCrv) return false;
      }
      if (alg === 'EdDSA') {
        if (k.kty !== 'OKP') return false;
        if (k.crv !== 'Ed25519' && k.crv !== 'Ed448') return false;
      }
      return true;
    });
    return candidates[0] ?? null;
  }

  private async refreshJwks(nowMs: number): Promise<void> {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }
    const promise = (async () => {
      const doc = await this.jwksFetcher(this.jwksUri);
      this.cachedKeys = Array.isArray(doc.keys) ? doc.keys : [];
      this.cachedAt = nowMs;
    })();
    this.inFlightRefresh = promise;
    try {
      await promise;
    } finally {
      this.inFlightRefresh = null;
    }
  }
}
