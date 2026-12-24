import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { EVAL_SETTINGS_SINGLETON_ID } from '@redbricksoftware/eval-svc-shared-dto/eval/eval-settings.dto';
import { EvalSettingsEntity } from './entities/eval-settings.entity.js';
import { encryptKeyForStorage } from './crypto/eval-key-crypto.js';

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
      judgeModelId: process.env['JUDGE_MODEL_ID'] ?? 'claude-sonnet-5-6',
      ollamaBaseUrl: process.env['OLLAMA_BASE_URL'] ?? 'http://localhost:11434',
      anthropicApiKey: encryptKeyForStorage(
        process.env['ANTHROPIC_API_KEY'] || null,
      ),
      openaiApiKey: encryptKeyForStorage(process.env['OPENAI_API_KEY'] || null),
      geminiApiKey: encryptKeyForStorage(process.env['GEMINI_API_KEY'] || null),
      updatedAt: new Date(),
    });
    // L4: the findOne fast-path above is not atomic — two pods cold-starting
    // together can both see no row and both INSERT, PK-conflicting (one crashes
    // at boot, losing its seed). Use INSERT ... ON CONFLICT DO NOTHING so a
    // concurrent boot is a silent no-op. DO NOTHING (not DO UPDATE/upsert) is
    // deliberate: we must NEVER overwrite an existing row, which would clobber
    // admin-configured keys with env values on every boot.
    const result = await this.repo
      .createQueryBuilder()
      .insert()
      .values(seed)
      .orIgnore()
      .execute();
    const inserted = (result.identifiers?.[0] as { id?: string } | undefined)
      ?.id;
    if (!inserted) {
      this.logger.log(
        'EvalSettings row created by a concurrent boot; skipping env seed',
      );
      return;
    }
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
