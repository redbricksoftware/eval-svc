import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { EvalApiKeyEntity } from './entities/eval-api-key.entity.js';
import { EvalApiKeyService } from './services/eval-api-key.service.js';

function createInMemoryRepo() {
  const rows: EvalApiKeyEntity[] = [];
  let seq = 0;

  const repo = {
    create: (partial: Partial<EvalApiKeyEntity>): EvalApiKeyEntity => {
      const now = new Date();
      return {
        id: partial.id ?? `00000000-0000-7000-8000-00000000000${++seq}`,
        name: partial.name ?? '',
        keyPrefix: partial.keyPrefix ?? '',
        keyHash: partial.keyHash ?? '',
        keyDigest: partial.keyDigest ?? null,
        role: partial.role ?? 'viewer',
        scopes: partial.scopes ?? null,
        lastUsedAt: partial.lastUsedAt ?? null,
        revokedAt: partial.revokedAt ?? null,
        createdAt: partial.createdAt ?? now,
        updatedAt: partial.updatedAt ?? now,
      };
    },
    save: jest.fn((entity: EvalApiKeyEntity) => {
      const dup = rows.find(
        (r) =>
          r.id !== entity.id &&
          r.revokedAt === null &&
          entity.revokedAt === null &&
          (r.name === entity.name ||
            (entity.keyDigest !== null && r.keyDigest === entity.keyDigest)),
      );
      if (dup) {
        return Promise.reject(
          Object.assign(new Error('duplicate'), { code: '23505' }),
        );
      }
      const idx = rows.findIndex((r) => r.id === entity.id);
      if (idx >= 0) {
        rows[idx] = { ...entity };
      } else {
        rows.push({ ...entity });
      }
      return Promise.resolve({ ...entity });
    }),
    find: jest.fn(() => Promise.resolve(rows.map((r) => ({ ...r })))),
    findOne: jest.fn(
      (opts: {
        where: { id?: string; keyDigest?: string; revokedAt?: unknown };
      }) => {
        const match = rows.find((r) => {
          if (opts.where.id && r.id !== opts.where.id) return false;
          if (opts.where.keyDigest && r.keyDigest !== opts.where.keyDigest) {
            return false;
          }
          if (opts.where.revokedAt !== undefined && r.revokedAt !== null) {
            return false;
          }
          return true;
        });
        return Promise.resolve(match ? { ...match } : null);
      },
    ),
    update: jest.fn(
      (where: { id: string }, partial: Partial<EvalApiKeyEntity>) => {
        const row = rows.find((r) => r.id === where.id);
        if (row) Object.assign(row, partial);
        return Promise.resolve({ affected: row ? 1 : 0 });
      },
    ),
  };

  return {
    repo: repo as unknown as Repository<EvalApiKeyEntity>,
    mocks: repo,
    rows,
  };
}

describe('EvalApiKeyService', () => {
  it('issues eval_mcp_* keys, stores only hash+digest, verifies via cache, and never lists secrets', async () => {
    const { repo, mocks, rows } = createInMemoryRepo();
    const service = new EvalApiKeyService(repo);

    const issued = await service.issue({ name: 'ci-bot', role: 'operator' });
    expect(issued.plaintext).toMatch(/^eval_mcp_[0-9a-f]{12}_[A-Za-z0-9_-]+$/);
    expect(issued.role).toBe('operator');
    expect(issued.scopes).toEqual(['eval:read', 'eval:write']);

    // Stored row never holds plaintext
    expect(rows[0].keyHash).toMatch(/^scrypt:/);
    expect(rows[0].keyHash).not.toContain(issued.plaintext);
    expect(rows[0].keyDigest).not.toBe(issued.plaintext);

    // list() never exposes hash, digest, or plaintext
    const list = await service.list();
    expect(list).toHaveLength(1);
    const serialized = JSON.stringify(list[0]);
    expect(serialized).not.toContain(issued.plaintext);
    expect(serialized).not.toContain('keyHash');
    expect(serialized).not.toContain('keyDigest');

    // First verify hits DB, second verify hits TTL cache
    const v1 = await service.verify(issued.plaintext);
    const v2 = await service.verify(issued.plaintext);
    expect(v1?.id).toBe(issued.id);
    expect(v2?.scopes).toEqual(['eval:read', 'eval:write']);
    expect(mocks.findOne).toHaveBeenCalledTimes(1);

    // Wrong secret fails
    expect(await service.verify('eval_mcp_000000000000_wrong')).toBeNull();
  });

  it('maps duplicate active name (23505) to ConflictException', async () => {
    const { repo } = createInMemoryRepo();
    const service = new EvalApiKeyService(repo);

    await service.issue({ name: 'dup-key', role: 'viewer' });
    await expect(
      service.issue({ name: 'dup-key', role: 'admin' }),
    ).rejects.toThrow(ConflictException);
  });

  it('revokes idempotently, preserves original revokedAt, and evicts cache immediately', async () => {
    const { repo } = createInMemoryRepo();
    const service = new EvalApiKeyService(repo);

    const issued = await service.issue({ name: 'revokable', role: 'viewer' });
    expect(await service.verify(issued.plaintext)).not.toBeNull();

    const first = await service.revoke(issued.id);
    expect(first.revokedAt).not.toBeNull();
    // Cache evicted immediately
    expect(await service.verify(issued.plaintext)).toBeNull();

    const second = await service.revoke(issued.id);
    expect(second.revokedAt).toBe(first.revokedAt);

    await expect(
      service.revoke('00000000-0000-7000-8000-ffffffffffff'),
    ).rejects.toThrow(NotFoundException);
  });

  it('rejects explicit scopes that exceed the assigned role', async () => {
    const { repo } = createInMemoryRepo();
    const service = new EvalApiKeyService(repo);

    await expect(
      service.issue({
        name: 'bad-viewer',
        role: 'viewer',
        scopes: ['eval:admin'],
      }),
    ).rejects.toThrow(/not permitted for role/);

    await expect(
      service.issue({
        name: 'bad-operator',
        role: 'operator',
        scopes: ['eval:read', 'eval:admin'],
      }),
    ).rejects.toThrow(/not permitted for role/);

    const okOperator = await service.issue({
      name: 'ok-operator',
      role: 'operator',
      scopes: ['eval:read'],
    });
    expect(okOperator.scopes).toEqual(['eval:read']);
  });

  it('rejects empty name, invalid role, and invalid scope names', async () => {
    const { repo } = createInMemoryRepo();
    const service = new EvalApiKeyService(repo);

    await expect(
      service.issue({ name: '   ', role: 'viewer' }),
    ).rejects.toThrow(/name is required/);
    await expect(
      service.issue({ name: 'bad-role', role: 'superadmin' as never }),
    ).rejects.toThrow(/Invalid API key role/);
    await expect(
      service.issue({
        name: 'bad-scope',
        role: 'admin',
        scopes: ['eval:bogus'],
      }),
    ).rejects.toThrow(/Invalid MCP scope/);
  });

  it('rethrows non-unique save errors and returns null for malformed prefixes or stored hashes', async () => {
    const { repo, mocks, rows } = createInMemoryRepo();
    const service = new EvalApiKeyService(repo);

    expect(await service.verify('not_a_key')).toBeNull();

    mocks.save.mockRejectedValueOnce(new Error('disk full'));
    await expect(
      service.issue({ name: 'err-key', role: 'viewer' }),
    ).rejects.toThrow('disk full');

    const issued = await service.issue({ name: 'corrupt', role: 'viewer' });
    // Corrupt stored hash format
    rows[0].keyHash = 'bcrypt:bad';
    expect(await service.verify(issued.plaintext)).toBeNull();
    rows[0].keyHash = 'scrypt::abc';
    expect(await service.verify(issued.plaintext)).toBeNull();
    rows[0].keyHash = 'scrypt:salt:deadbeef'; // wrong derived length
    expect(await service.verify(issued.plaintext)).toBeNull();
  });

  it('re-queries DB after TTL cache expires', async () => {
    jest.useFakeTimers();
    try {
      const { repo, mocks } = createInMemoryRepo();
      const service = new EvalApiKeyService(repo);
      const issued = await service.issue({ name: 'ttl-key', role: 'viewer' });

      expect(await service.verify(issued.plaintext)).not.toBeNull();
      expect(await service.verify(issued.plaintext)).not.toBeNull();
      expect(mocks.findOne).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(31_000);
      expect(await service.verify(issued.plaintext)).not.toBeNull();
      expect(mocks.findOne).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
