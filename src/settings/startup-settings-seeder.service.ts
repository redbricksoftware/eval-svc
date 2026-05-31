import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { EVAL_SETTINGS_SINGLETON_ID } from '@kineticflux/shared-dto/eval/eval-settings.dto';
import { EvalSettingsEntity } from './entities/eval-settings.entity.js';
import { encryptKey } from './crypto/eval-key-crypto.js';

/** Encrypt a seed key for storage; null/empty pass through unchanged. */
function encryptForStorage(value: string | null): string | null {
  if (value === null || value === '') return value;
  return encryptKey(value);
}

/**
 * Initial-install bootstrap. If no eval_settings row exists yet, read the
 * legacy env vars (ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY /
 * JUDGE_MODEL_PROVIDER / JUDGE_MODEL_ID / OLLAMA_BASE_URL) and INSERT the
 * singleton row. After that, env is ignored — all reads go through
 * EvalSettingsService and writes go through EvalSettingsController.
 *
 * Lets an existing dev install keep working without manually populating
 * the new settings page.
 */
@Injectable()
export class StartupSettingsSeeder implements OnApplicationBootstrap {
  private readonly logger = new Logger(StartupSettingsSeeder.name);

  constructor(
    @InjectRepository(EvalSettingsEntity)
    private readonly repo: Repository<EvalSettingsEntity>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const existing = await this.repo.findOne({
      where: { id: EVAL_SETTINGS_SINGLETON_ID },
    });
    if (existing) {
      this.logger.log('EvalSettings row already exists; skipping env seed');
      return;
    }

    const provider = parseProvider(process.env['JUDGE_MODEL_PROVIDER']);
    const seed = this.repo.create({
      id: EVAL_SETTINGS_SINGLETON_ID,
      judgeModelProvider: provider,
      judgeModelId: process.env['JUDGE_MODEL_ID'] ?? 'claude-sonnet-4-6',
      ollamaBaseUrl: process.env['OLLAMA_BASE_URL'] ?? 'http://localhost:11434',
      anthropicApiKey: encryptForStorage(
        process.env['ANTHROPIC_API_KEY'] || null,
      ),
      openaiApiKey: encryptForStorage(process.env['OPENAI_API_KEY'] || null),
      geminiApiKey: encryptForStorage(process.env['GEMINI_API_KEY'] || null),
      updatedAt: new Date(),
    });
    await this.repo.save(seed);
    // Normal first-install bootstrap, not an anomaly — log at info, not warn,
    // so it doesn't pollute warning-level alerting on every fresh deploy.
    this.logger.log(
      `EvalSettings seeded from env: provider=${seed.judgeModelProvider} model=${seed.judgeModelId} ` +
        `anthropicKey=${seed.anthropicApiKey ? 'set' : 'unset'} ` +
        `openaiKey=${seed.openaiApiKey ? 'set' : 'unset'} ` +
        `geminiKey=${seed.geminiApiKey ? 'set' : 'unset'}`,
    );
  }
}

function parseProvider(raw: string | undefined): EvalProviderENUM {
  switch (raw) {
    case 'ANTHROPIC':
      return EvalProviderENUM.ANTHROPIC;
    case 'OPENAI':
      return EvalProviderENUM.OPENAI;
    case 'GEMINI':
      return EvalProviderENUM.GEMINI;
    case 'OLLAMA':
      return EvalProviderENUM.OLLAMA;
    case undefined:
    default:
      return EvalProviderENUM.ANTHROPIC;
  }
}
