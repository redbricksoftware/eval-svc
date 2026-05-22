import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  EvalSettingsDTO,
  UpdateEvalSettingsDTO,
  EvalSettingsResolved,
  EVAL_SETTINGS_SINGLETON_ID,
} from '@kineticflux/shared-dto/dist/eval/eval-settings.dto';
import { EvalSettingsEntity } from './entities/eval-settings.entity';

@Injectable()
export class EvalSettingsService {
  constructor(
    @InjectRepository(EvalSettingsEntity)
    private readonly repo: Repository<EvalSettingsEntity>,
  ) {}

  /**
   * Returns the in-process shape (raw API keys included). Used by
   * JudgeService and the cell worker. Throws if the singleton row hasn't
   * been seeded yet — StartupSettingsSeeder should ensure it exists on
   * boot, so this throw signals a wiring bug.
   */
  async getResolved(): Promise<EvalSettingsResolved> {
    const row = await this.repo.findOne({
      where: { id: EVAL_SETTINGS_SINGLETON_ID },
    });
    if (!row) {
      throw new NotFoundException(
        'EvalSettings singleton row not initialized — restart eval-svc to trigger the env-seed step.',
      );
    }
    return {
      judgeModelProvider: row.judgeModelProvider,
      judgeModelId: row.judgeModelId,
      ollamaBaseUrl: row.ollamaBaseUrl,
      anthropicApiKey: row.anthropicApiKey,
      openaiApiKey: row.openaiApiKey,
      geminiApiKey: row.geminiApiKey,
    };
  }

  /** Public-facing DTO — never includes raw API key values. */
  async getDTO(): Promise<EvalSettingsDTO> {
    const row = await this.repo.findOne({
      where: { id: EVAL_SETTINGS_SINGLETON_ID },
    });
    if (!row) {
      throw new NotFoundException(
        'EvalSettings singleton row not initialized — restart eval-svc to trigger the env-seed step.',
      );
    }
    return {
      judgeModelProvider: row.judgeModelProvider,
      judgeModelId: row.judgeModelId,
      ollamaBaseUrl: row.ollamaBaseUrl,
      hasAnthropicKey: Boolean(row.anthropicApiKey),
      hasOpenaiKey: Boolean(row.openaiApiKey),
      hasGeminiKey: Boolean(row.geminiApiKey),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /** Partial update. Fields absent from `patch` are left unchanged. */
  async update(patch: UpdateEvalSettingsDTO): Promise<EvalSettingsDTO> {
    const row = await this.repo.findOne({
      where: { id: EVAL_SETTINGS_SINGLETON_ID },
    });
    if (!row) {
      throw new NotFoundException(
        'EvalSettings singleton row not initialized — restart eval-svc.',
      );
    }
    if (patch.judgeModelProvider !== undefined)
      row.judgeModelProvider = patch.judgeModelProvider;
    if (patch.judgeModelId !== undefined) row.judgeModelId = patch.judgeModelId;
    if (patch.ollamaBaseUrl !== undefined)
      row.ollamaBaseUrl = patch.ollamaBaseUrl;
    if (patch.anthropicApiKey !== undefined)
      row.anthropicApiKey = patch.anthropicApiKey;
    if (patch.openaiApiKey !== undefined)
      row.openaiApiKey = patch.openaiApiKey;
    if (patch.geminiApiKey !== undefined)
      row.geminiApiKey = patch.geminiApiKey;
    row.updatedAt = new Date();
    await this.repo.save(row);
    return this.getDTO();
  }
}
