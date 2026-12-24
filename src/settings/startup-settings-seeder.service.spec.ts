import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { EVAL_SETTINGS_SINGLETON_ID } from '@redbricksoftware/eval-svc-shared-dto/eval/eval-settings.dto';
import { StartupSettingsSeeder } from './startup-settings-seeder.service.js';

/**
 * EVALSVC-TEST-006: StartupSettingsSeeder had no spec at all — the env-var ->
 * entity mapping (including the JUDGE_MODEL_PROVIDER default-to-ANTHROPIC
 * fallback), the encrypt-before-insert step, and the TypeORM-version-sensitive
 * `result.identifiers?.[0]?.id` concurrent-boot detection were all unverified.
 */
function makeQueryBuilder(executeResult: {
  identifiers: Array<{ id?: string }>;
}) {
  const values = jest.fn().mockReturnThis();
  const orIgnore = jest.fn().mockReturnThis();
  const execute = jest.fn().mockResolvedValue(executeResult);
  const insert = jest.fn(() => ({ values, orIgnore, execute }));
  return { insert, values, orIgnore, execute };
}

describe('StartupSettingsSeeder', () => {
  let findOne: jest.Mock;
  let create: jest.Mock<Record<string, unknown>, [Record<string, unknown>]>;
  let qb: ReturnType<typeof makeQueryBuilder>;
  let createQueryBuilder: jest.Mock;
  let seeder: StartupSettingsSeeder;

  const ENV_KEYS = [
    'JUDGE_MODEL_PROVIDER',
    'JUDGE_MODEL_ID',
    'OLLAMA_BASE_URL',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    process.env.EVAL_ENCRYPTION_KEY = '0'.repeat(64); // 32-byte hex — required by encryptKeyForStorage
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }

    findOne = jest.fn();
    create = jest.fn((data: Record<string, unknown>) => data);
    qb = makeQueryBuilder({
      identifiers: [{ id: EVAL_SETTINGS_SINGLETON_ID }],
    });
    createQueryBuilder = jest.fn(() => qb);

    seeder = new StartupSettingsSeeder({
      findOne,
      create,
      createQueryBuilder,
    } as never);
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('skips the env seed entirely when the singleton row already exists', async () => {
    findOne.mockResolvedValue({ id: EVAL_SETTINGS_SINGLETON_ID });

    await seeder.onApplicationBootstrap();

    expect(findOne).toHaveBeenCalledWith({
      where: { id: EVAL_SETTINGS_SINGLETON_ID },
    });
    expect(createQueryBuilder).not.toHaveBeenCalled();
  });

  it.each([
    ['ANTHROPIC', EvalProviderENUM.ANTHROPIC],
    ['OPENAI', EvalProviderENUM.OPENAI],
    ['GEMINI', EvalProviderENUM.GEMINI],
    ['OLLAMA', EvalProviderENUM.OLLAMA],
  ])('maps JUDGE_MODEL_PROVIDER=%s to %s', async (raw, expected) => {
    findOne.mockResolvedValue(null);
    process.env.JUDGE_MODEL_PROVIDER = raw;

    await seeder.onApplicationBootstrap();

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ judgeModelProvider: expected }),
    );
  });

  it.each([undefined, 'GARBAGE'])(
    'defaults to ANTHROPIC when JUDGE_MODEL_PROVIDER is %s',
    async (raw) => {
      findOne.mockResolvedValue(null);
      if (raw === undefined) delete process.env.JUDGE_MODEL_PROVIDER;
      else process.env.JUDGE_MODEL_PROVIDER = raw;

      await seeder.onApplicationBootstrap();

      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          judgeModelProvider: EvalProviderENUM.ANTHROPIC,
        }),
      );
    },
  );

  it('defaults judgeModelId and ollamaBaseUrl when their env vars are unset', async () => {
    findOne.mockResolvedValue(null);

    await seeder.onApplicationBootstrap();

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        judgeModelId: 'claude-sonnet-5-6',
        ollamaBaseUrl: 'http://localhost:11434',
      }),
    );
  });

  it('honors JUDGE_MODEL_ID / OLLAMA_BASE_URL when set', async () => {
    findOne.mockResolvedValue(null);
    process.env.JUDGE_MODEL_ID = 'claude-opus-5-6';
    process.env.OLLAMA_BASE_URL = 'http://ollama.internal:11434';

    await seeder.onApplicationBootstrap();

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        judgeModelId: 'claude-opus-5-6',
        ollamaBaseUrl: 'http://ollama.internal:11434',
      }),
    );
  });

  it('encrypts each provider API key before insert — never the raw env value', async () => {
    findOne.mockResolvedValue(null);
    process.env.ANTHROPIC_API_KEY = 'sk-ant-plaintext-secret';
    process.env.OPENAI_API_KEY = 'sk-openai-plaintext-secret';
    process.env.GEMINI_API_KEY = 'sk-gemini-plaintext-secret';

    await seeder.onApplicationBootstrap();

    const seed = create.mock.calls[0][0];
    // Not the raw plaintext...
    expect(seed.anthropicApiKey).not.toBe('sk-ant-plaintext-secret');
    expect(seed.openaiApiKey).not.toBe('sk-openai-plaintext-secret');
    expect(seed.geminiApiKey).not.toBe('sk-gemini-plaintext-secret');
    // ...and shaped like the iv:tag:ct envelope (eval-key-crypto.ts wire
    // format — three base64 segments, per README.md's documented shape).
    const ivTagCt = /^[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;
    expect(seed.anthropicApiKey).toMatch(ivTagCt);
    expect(seed.openaiApiKey).toMatch(ivTagCt);
    expect(seed.geminiApiKey).toMatch(ivTagCt);
  });

  it('seeds null keys (not an empty-string ciphertext) when a provider env var is unset', async () => {
    findOne.mockResolvedValue(null);
    // ANTHROPIC_API_KEY etc. are deleted in beforeEach — left unset.

    await seeder.onApplicationBootstrap();

    const seed = create.mock.calls[0][0];
    expect(seed.anthropicApiKey).toBeNull();
    expect(seed.openaiApiKey).toBeNull();
    expect(seed.geminiApiKey).toBeNull();
  });

  it('inserts via ON CONFLICT DO NOTHING (orIgnore), never DO UPDATE — must not clobber an admin-configured row', async () => {
    findOne.mockResolvedValue(null);

    await seeder.onApplicationBootstrap();

    expect(qb.insert).toHaveBeenCalled();
    expect(qb.orIgnore).toHaveBeenCalled();
    expect(qb.execute).toHaveBeenCalled();
  });

  it('logs the concurrent-boot path (not an error) when execute() returns no identifiers (ON CONFLICT DO NOTHING no-op)', async () => {
    findOne.mockResolvedValue(null);
    qb.execute.mockResolvedValueOnce({ identifiers: [] });
    const logSpy = jest.spyOn(seeder['logger'], 'log');

    await expect(seeder.onApplicationBootstrap()).resolves.toBeUndefined();

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('concurrent boot'),
    );
  });

  it('logs the normal first-install seed path when this process won the insert race', async () => {
    findOne.mockResolvedValue(null);
    qb.execute.mockResolvedValueOnce({
      identifiers: [{ id: EVAL_SETTINGS_SINGLETON_ID }],
    });
    const logSpy = jest.spyOn(seeder['logger'], 'log');

    await seeder.onApplicationBootstrap();

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('EvalSettings seeded from env'),
    );
  });

  it('treats a missing identifiers array the same as empty (concurrent-boot path, not a throw)', async () => {
    findOne.mockResolvedValue(null);
    // Some TypeORM driver/version combinations resolve `identifiers` as
    // undefined rather than an empty array for a no-op ON CONFLICT insert —
    // the seeder's optional-chaining read must tolerate both shapes.
    qb.execute.mockResolvedValueOnce({});

    await expect(seeder.onApplicationBootstrap()).resolves.toBeUndefined();
  });
});
