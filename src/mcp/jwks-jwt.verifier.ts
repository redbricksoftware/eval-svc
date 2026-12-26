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
const CLOCK_SKEW_SECONDS = 30;

export interface JwkWithKid extends Record<string, unknown> {
  kid?: string;
  alg?: string;
  use?: string;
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
  clockSkewSeconds?: number;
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
}

function decodeBase64UrlJson<T>(segment: string): T | null {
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

async function defaultJwksFetcher(jwksUri: string): Promise<JwksDocument> {
  const res = await fetch(jwksUri, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) {
    throw new Error(`JWKS fetch failed with status ${res.status}`);
  }
  const body: unknown = await res.json();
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
  private readonly clockSkewSeconds: number;
  private readonly jwksFetcher: JwksFetcher;
  private readonly nowSeconds: () => number;

  private cachedKeys: JwkWithKid[] = [];
  private cachedAt = 0;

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
    this.clockSkewSeconds = options.clockSkewSeconds ?? CLOCK_SKEW_SECONDS;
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
    if (!ALLOWED_ALGS_SET.has(header.alg)) return null;
    const alg = header.alg as AllowedJwtAlgorithm;

    const payload = decodeBase64UrlJson<Record<string, unknown>>(payloadB64);
    if (!payload || typeof payload !== 'object') return null;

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

    // Validate audience / resource
    if (this.expectedAudiences.length > 0) {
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

    // Extract role and scopes
    const rawRole = payload[this.roleClaim];
    const role =
      typeof rawRole === 'string' && rawRole.trim().length > 0
        ? rawRole.trim()
        : 'viewer';

    const extractedScopes = this.extractScopes(payload);
    const scopes =
      extractedScopes.length > 0 ? extractedScopes : expandRoleScopes(role);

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
      // Unknown kid: refetch once to support key rotation.
      await this.refreshJwks(Date.now());
      match = this.findMatchingKey(this.cachedKeys, kid, alg);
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
      if (kid && k.kid !== kid) return false;
      if (k.alg && k.alg !== alg) return false;
      return true;
    });
    return candidates[0] ?? null;
  }

  private async refreshJwks(nowMs: number): Promise<void> {
    const doc = await this.jwksFetcher(this.jwksUri);
    this.cachedKeys = Array.isArray(doc.keys) ? doc.keys : [];
    this.cachedAt = nowMs;
  }
}
