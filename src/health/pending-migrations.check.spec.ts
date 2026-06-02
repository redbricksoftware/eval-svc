import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import { PendingMigrationsCheck } from './pending-migrations.check.js';

describe('PendingMigrationsCheck (N1)', () => {
  let showMigrations: jest.Mock;
  let warnSpy: jest.SpiedFunction<typeof Logger.prototype.warn>;

  async function build(): Promise<PendingMigrationsCheck> {
    const module = await Test.createTestingModule({
      providers: [
        PendingMigrationsCheck,
        {
          provide: getDataSourceToken(),
          useValue: { showMigrations },
        },
      ],
    }).compile();
    return module.get(PendingMigrationsCheck);
  }

  beforeEach(() => {
    showMigrations = jest.fn();
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('WARNs (does not throw) when there are pending migrations', async () => {
    showMigrations.mockResolvedValue(true);
    const check = await build();
    await expect(check.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toMatch(/PENDING MIGRATIONS/);
  });

  it('is silent when the schema is up to date', async () => {
    showMigrations.mockResolvedValue(false);
    const check = await build();
    await expect(check.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('WARNs but does not throw when the check itself fails (DB unreachable)', async () => {
    showMigrations.mockRejectedValue(new Error('ECONNREFUSED'));
    const check = await build();
    await expect(check.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toMatch(/Could not check for pending/);
  });
});
