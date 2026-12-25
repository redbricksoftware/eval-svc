import { NotFoundException } from '@nestjs/common';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalSettingsService } from './eval-settings.service.js';
import { encryptKey } from './crypto/eval-key-crypto.js';

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-0000-0000-000000000001',
    judgeModelProvider: EvalProviderENUM.ANTHROPIC,
    judgeModelId: 'claude-sonnet-5-6',
    ollamaBaseUrl: 'http://localhost:11434',
    // stored encrypted at rest (round-tripped by getResolved)
    anthropicApiKey: encryptKey('sk-test-anth'),
    openaiApiKey: null,
    geminiApiKey: null,
    updatedAt: new Date('2026-05-22T12:00:00Z'),
    ...overrides,
  };
}

describe('EvalSettingsService', () => {
  const originalKey = process.env.EVAL_ENCRYPTION_KEY;
  beforeAll(() => {
    process.env.EVAL_ENCRYPTION_KEY = '0'.repeat(64);
  });
  afterAll(() => {
    if (originalKey === undefined) delete process.env.EVAL_ENCRYPTION_KEY;
    else process.env.EVAL_ENCRYPTION_KEY = originalKey;
  });

  let repo: {
    findOne: jest.Mock;
    save: jest.Mock;
  };
  let service: EvalSettingsService;

  beforeEach(() => {
    repo = { findOne: jest.fn(), save: jest.fn() };
    service = new EvalSettingsService(repo as never);
  });

  describe('getResolved', () => {
    it('returns the full row including raw API keys', async () => {
      repo.findOne.mockResolvedValue(makeRow());
      const resolved = await service.getResolved();
      expect(resolved.judgeModelProvider).toBe(EvalProviderENUM.ANTHROPIC);
      expect(resolved.anthropicApiKey).toBe('sk-test-anth');
      expect(resolved.openaiApiKey).toBeNull();
    });

    it('throws NotFoundException when the singleton row is missing', async () => {
      repo.findOne.mockResolvedValue(null);
      await expect(service.getResolved()).rejects.toThrow(NotFoundException);
      // A failure is not kept.
      repo.findOne.mockResolvedValue(makeRow());
      await expect(service.getResolved()).resolves.toBeDefined();
    });

    it('reads and decrypts once for calls that come together (eval-svc-010-02)', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      repo.findOne.mockResolvedValue(makeRow());
      await Promise.all([service.getResolved(), service.getResolved()]);
      now.mockReturnValue(1_029_999);
      await service.getResolved();
      expect(repo.findOne).toHaveBeenCalledTimes(1);

      // Another process may have changed them.
      now.mockReturnValue(1_030_000);
      await service.getResolved();
      expect(repo.findOne).toHaveBeenCalledTimes(2);
      now.mockRestore();
    });

    it('has the new values after an update (eval-svc-010-02)', async () => {
      const row = makeRow();
      repo.findOne.mockResolvedValue(row);
      await service.getResolved();
      await service.update({ anthropicApiKey: 'sk-corrected' });
      expect((await service.getResolved()).anthropicApiKey).toBe(
        'sk-corrected',
      );
    });
  });

  describe('getDTO', () => {
    it('returns hasXKey booleans, never raw key values', async () => {
      repo.findOne.mockResolvedValue(
        makeRow({ anthropicApiKey: 'sk-leak', openaiApiKey: '' }),
      );
      const dto = await service.getDTO();
      expect(dto.hasAnthropicKey).toBe(true);
      // Empty string is also considered "not set" (consistent with env-style truthiness)
      expect(dto.hasOpenaiKey).toBe(false);
      // The raw key MUST NOT be in the DTO
      expect(JSON.stringify(dto)).not.toContain('sk-leak');
    });
  });

  describe('update', () => {
    it('applies partial patch and persists, leaving omitted fields unchanged', async () => {
      const existing = makeRow();
      repo.findOne.mockResolvedValue(existing);
      repo.save.mockResolvedValue(existing);

      const storedKeyBefore = existing.anthropicApiKey;
      await service.update({ judgeModelProvider: EvalProviderENUM.OLLAMA });

      expect(existing.judgeModelProvider).toBe(EvalProviderENUM.OLLAMA);
      // unrelated fields untouched
      expect(existing.judgeModelId).toBe('claude-sonnet-5-6');
      expect(existing.anthropicApiKey).toBe(storedKeyBefore);
      expect(repo.save).toHaveBeenCalledTimes(1);
    });

    it('encrypts an API key before persisting (ciphertext != plaintext)', async () => {
      const existing = makeRow();
      repo.findOne.mockResolvedValue(existing);
      repo.save.mockResolvedValue(existing);

      await service.update({ openaiApiKey: 'sk-openai-plain' });

      const stored = existing.openaiApiKey as unknown as string;
      expect(stored).not.toBe('sk-openai-plain');
      expect(stored).not.toContain('sk-openai-plain');
      expect(stored.split(':')).toHaveLength(3);
    });

    it('null on an API-key field clears the stored value', async () => {
      const existing = makeRow();
      repo.findOne.mockResolvedValue(existing);
      repo.save.mockResolvedValue(existing);

      await service.update({ anthropicApiKey: null });

      expect(existing.anthropicApiKey).toBeNull();
    });

    it('throws when the singleton row is missing', async () => {
      repo.findOne.mockResolvedValue(null);
      await expect(
        service.update({ judgeModelProvider: EvalProviderENUM.OLLAMA }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('testProvider', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('uses the stored key when no override apiKey is provided', async () => {
      repo.findOne.mockResolvedValue(makeRow());
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response('{}', { status: 200 }));
      const result = await service.testProvider({
        provider: EvalProviderENUM.ANTHROPIC,
      });
      expect(result.ok).toBe(true);
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.anthropic.com/v1/models?limit=1',
        expect.objectContaining({
          headers: {
            'x-api-key': 'sk-test-anth',
            'anthropic-version': '2023-06-01',
          },
        }),
      );
    });

    it('uses the override apiKey when provided', async () => {
      repo.findOne.mockResolvedValue(makeRow());
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response('{}', { status: 200 }));
      const result = await service.testProvider({
        provider: EvalProviderENUM.OPENAI,
        apiKey: 'sk-override-key',
      });
      expect(result.ok).toBe(true);
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.openai.com/v1/models',
        expect.objectContaining({
          headers: { Authorization: 'Bearer sk-override-key' },
        }),
      );
    });
  });
});
