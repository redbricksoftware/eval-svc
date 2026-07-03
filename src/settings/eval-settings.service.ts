import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  EvalSettingsDTO,
  UpdateEvalSettingsDTO,
  EvalSettingsResolved,
  EVAL_SETTINGS_SINGLETON_ID,
} from '@kineticflux/shared-dto/eval/eval-settings.dto';
import { EvalSettingsEntity } from './entities/eval-settings.entity.js';
import {
  encryptKeyForStorage,
  decryptKey,
  isEncrypted,
} from './crypto/eval-key-crypto.js';

/** Decrypt a stored key, tolerating a legacy plaintext value (pre-backfill). */
function decryptStored(value: string | null): string | null {
  if (value === null || value === '') return value;
  // H18: strict envelope detection (see isEncrypted) so a plaintext key that
  // happens to contain colons isn't mistaken for ciphertext and fed to decrypt.
  return isEncrypted(value) ? decryptKey(value) : value;
}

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
   *
   * EVALSVC-XUX-003: NEVER log the returned object (or any of its *ApiKey
   * fields) directly, or a driver error's `cause`/original-error chain that
   * embeds an outbound Authorization header — eval-svc has no redacting
   * logger (unlike svc/token-svc/sse-gateway's @kineticflux/logger), so
   * there is no safety net to scrub a raw log of a provider API key.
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
      anthropicApiKey: decryptStored(row.anthropicApiKey),
      openaiApiKey: decryptStored(row.openaiApiKey),
      geminiApiKey: decryptStored(row.geminiApiKey),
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
      row.anthropicApiKey = encryptKeyForStorage(patch.anthropicApiKey);
    if (patch.openaiApiKey !== undefined)
      row.openaiApiKey = encryptKeyForStorage(patch.openaiApiKey);
    if (patch.geminiApiKey !== undefined)
      row.geminiApiKey = encryptKeyForStorage(patch.geminiApiKey);
    row.updatedAt = new Date();
    await this.repo.save(row);
    return this.getDTO();
  }
}
