import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { IsNull, QueryFailedError, Repository } from 'typeorm';
import { EvalApiKeyEntity } from '../entities/eval-api-key.entity.js';
import {
  ROLE_TO_SCOPES,
  isEvalMcpRole,
  isEvalMcpScope,
  type EvalMcpRole,
  type EvalMcpScope,
} from '../mcp-auth.types.js';

export const EVAL_API_KEY_PREFIX = 'eval_mcp_';
const CACHE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 5_000;
const SCRYPT_KEY_LEN = 64;

export interface EvalApiKeyMetadata {
  id: string;
  name: string;
  keyPrefix: string;
  role: EvalMcpRole;
  scopes: EvalMcpScope[];
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IssuedEvalApiKey extends EvalApiKeyMetadata {
  plaintext: string;
}

export interface VerifiedEvalApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  role: EvalMcpRole;
  scopes: EvalMcpScope[];
}

export interface IssueEvalApiKeyInput {
  name: string;
  role: EvalMcpRole;
  scopes?: string[] | null;
}

interface CacheEntry {
  keyId: string;
  verified: VerifiedEvalApiKey;
  expiresAt: number;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hashSecret(plaintext: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(plaintext, salt, SCRYPT_KEY_LEN).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifySecret(plaintext: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) {
    return false;
  }
  let expectedBuf: Buffer;
  try {
    expectedBuf = Buffer.from(expectedHex, 'hex');
  } catch {
    return false;
  }
  if (expectedBuf.length !== SCRYPT_KEY_LEN) {
    return false;
  }
  const derivedBuf = scryptSync(plaintext, salt, expectedBuf.length);
  if (derivedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(derivedBuf, expectedBuf);
}

function effectiveScopes(
  role: EvalMcpRole,
  explicitScopes: string[] | null | undefined,
): EvalMcpScope[] {
  const allowed = new Set<EvalMcpScope>(ROLE_TO_SCOPES[role]);
  if (Array.isArray(explicitScopes) && explicitScopes.length > 0) {
    return explicitScopes.filter(
      (s): s is EvalMcpScope => isEvalMcpScope(s) && allowed.has(s),
    );
  }
  return [...ROLE_TO_SCOPES[role]];
}

function toMetadata(entity: EvalApiKeyEntity): EvalApiKeyMetadata {
  return {
    id: entity.id,
    name: entity.name,
    keyPrefix: entity.keyPrefix,
    role: entity.role,
    scopes: effectiveScopes(entity.role, entity.scopes),
    lastUsedAt: entity.lastUsedAt ? entity.lastUsedAt.toISOString() : null,
    revokedAt: entity.revokedAt ? entity.revokedAt.toISOString() : null,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
  };
}

function isUniqueViolation(err: unknown): boolean {
  if (err instanceof QueryFailedError) {
    const code = (err as QueryFailedError & { driverError?: { code?: string } })
      .driverError?.code;
    return code === '23505';
  }
  if (typeof err === 'object' && err !== null) {
    const record = err as { code?: unknown; driverError?: { code?: unknown } };
    return record.code === '23505' || record.driverError?.code === '23505';
  }
  return false;
}

@Injectable()
export class EvalApiKeyService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly revokeEpoch = new Map<string, number>();

  constructor(
    @InjectRepository(EvalApiKeyEntity)
    private readonly repo: Repository<EvalApiKeyEntity>,
  ) {}

  async issue(input: IssueEvalApiKeyInput): Promise<IssuedEvalApiKey> {
    const name = input.name.trim();
    if (!name) {
      throw new BadRequestException('API key name is required');
    }
    if (!isEvalMcpRole(input.role)) {
      throw new BadRequestException(
        `Invalid API key role: ${String(input.role)}`,
      );
    }

    let normalizedScopes: EvalMcpScope[] | null = null;
    if (input.scopes !== undefined && input.scopes !== null) {
      const roleAllowed = new Set<EvalMcpScope>(ROLE_TO_SCOPES[input.role]);
      const uniqueScopes = [...new Set(input.scopes.map((s) => s.trim()))];
      for (const scope of uniqueScopes) {
        if (!isEvalMcpScope(scope)) {
          throw new BadRequestException(`Invalid MCP scope: ${scope}`);
        }
        if (!roleAllowed.has(scope)) {
          throw new BadRequestException(
            `Scope "${scope}" is not permitted for role "${input.role}"`,
          );
        }
      }
      normalizedScopes = uniqueScopes.filter(isEvalMcpScope);
    }

    const prefix = randomBytes(6).toString('hex');
    const secret = randomBytes(32).toString('base64url');
    const plaintext = `${EVAL_API_KEY_PREFIX}${prefix}_${secret}`;
    const keyDigest = sha256Hex(plaintext);
    const keyHash = hashSecret(plaintext);

    const entity = this.repo.create({
      name,
      keyPrefix: `${EVAL_API_KEY_PREFIX}${prefix}`,
      keyHash,
      keyDigest,
      role: input.role,
      scopes: normalizedScopes,
      lastUsedAt: null,
      revokedAt: null,
    });

    let saved: EvalApiKeyEntity;
    try {
      saved = await this.repo.save(entity);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException(
          `An active API key named "${name}" already exists`,
        );
      }
      throw err;
    }

    return {
      ...toMetadata(saved),
      plaintext,
    };
  }

  async list(): Promise<EvalApiKeyMetadata[]> {
    const rows = await this.repo.find({
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        role: true,
        scopes: true,
        lastUsedAt: true,
        revokedAt: true,
        createdAt: true,
        updatedAt: true,
      },
      order: { createdAt: 'DESC' },
    });
    return rows.map(toMetadata);
  }

  async revoke(id: string): Promise<EvalApiKeyMetadata> {
    const existing = await this.repo.findOne({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`API key ${id} not found`);
    }

    this.evictById(id);

    if (existing.revokedAt) {
      return toMetadata(existing);
    }

    const now = new Date();
    existing.revokedAt = now;
    existing.updatedAt = now;
    const saved = await this.repo.save(existing);
    this.evictById(id);
    return toMetadata(saved);
  }

  async verify(plaintext: string): Promise<VerifiedEvalApiKey | null> {
    if (
      typeof plaintext !== 'string' ||
      !plaintext.startsWith(EVAL_API_KEY_PREFIX)
    ) {
      return null;
    }

    const digest = sha256Hex(plaintext);
    const now = Date.now();
    const cached = this.cache.get(digest);
    if (cached) {
      if (cached.expiresAt > now) {
        return {
          ...cached.verified,
          scopes: [...cached.verified.scopes],
        };
      }
      this.cache.delete(digest);
    }

    const row = await this.repo.findOne({
      where: {
        keyDigest: digest,
        revokedAt: IsNull(),
      },
    });
    if (!row || row.revokedAt) {
      return null;
    }
    const epochBefore = this.revokeEpoch.get(row.id) ?? 0;
    if (!verifySecret(plaintext, row.keyHash)) {
      return null;
    }
    if ((this.revokeEpoch.get(row.id) ?? 0) !== epochBefore) {
      return null;
    }

    const verified: VerifiedEvalApiKey = {
      id: row.id,
      name: row.name,
      keyPrefix: row.keyPrefix,
      role: row.role,
      scopes: effectiveScopes(row.role, row.scopes),
    };

    this.setCache(digest, row.id, verified, now);

    if (typeof this.repo.update === 'function') {
      void this.repo
        .update({ id: row.id }, { lastUsedAt: new Date(now) })
        .catch(() => undefined);
    }

    return {
      ...verified,
      scopes: [...verified.scopes],
    };
  }

  private setCache(
    digest: string,
    keyId: string,
    verified: VerifiedEvalApiKey,
    now: number,
  ): void {
    if (this.cache.size >= CACHE_MAX_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(digest, {
      keyId,
      verified,
      expiresAt: now + CACHE_TTL_MS,
    });
  }

  private evictById(id: string): void {
    this.revokeEpoch.set(id, (this.revokeEpoch.get(id) ?? 0) + 1);
    for (const [digest, entry] of this.cache.entries()) {
      if (entry.keyId === id) {
        this.cache.delete(digest);
      }
    }
  }
}
