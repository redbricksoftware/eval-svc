import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  EvalSettingsDTO,
  UpdateEvalSettingsDTO,
  EvalSettingsResolved,
  EVAL_SETTINGS_SINGLETON_ID,
  TestProviderKeyDTO,
  TestProviderKeyResultDTO,
  apiKeyForProvider,
} from '../dto/eval-settings.dto.js';
import { EvalSettingsEntity } from './entities/eval-settings.entity.js';
import {
  encryptKeyForStorage,
  decryptKey,
  isEncrypted,
} from './crypto/eval-key-crypto.js';
import { probeProviderConnection } from './provider-key-probe.js';

/** Decrypt a stored key, tolerating a legacy plaintext value (pre-backfill). */
function decryptStored(value: string | null): string | null {
  if (value === null || value === '') return value;
  // H18: strict envelope detection (see isEncrypted) so a plaintext key that
  // happens to contain colons isn't mistaken for ciphertext and fed to decrypt.
  return isEncrypted(value) ? decryptKey(value) : value;
}

/** How long another process's change of the settings may go unnoticed. */
const RESOLVED_TTL_MS = 30_000;

@Injectable()
export class EvalSettingsService {
  constructor(
    @InjectRepository(EvalSettingsEntity)
    private readonly repo: Repository<EvalSettingsEntity>,
  ) {}

  /** The last read of getResolved(), shared by all who ask (eval-svc-010-02). */
  private resolved: {
    value: Promise<EvalSettingsResolved>;
    readAt: number;
  } | null = null;

  /**
   * Returns the in-process shape (raw API keys included). Used by
   * JudgeService and the cell worker, for every cell, so a read and its
   * decryption serve for RESOLVED_TTL_MS or until update(). Throws if the singleton row hasn't
   * been seeded yet — StartupSettingsSeeder should ensure it exists on
   * boot, so this throw signals a wiring bug.
   *
   * EVALSVC-XUX-003: NEVER log the returned object (or any of its *ApiKey
   * fields), or a driver error's `cause`/original-error chain that embeds an
   * outbound Authorization header. The logger redacts keys it knows by name;
   * that is the safety net, not a reason to log them.
   */
  getResolved(): Promise<EvalSettingsResolved> {
    const now = Date.now();
    if (this.resolved && now - this.resolved.readAt < RESOLVED_TTL_MS) {
      return this.resolved.value;
    }
    const value = this.readResolved();
    const entry = { value, readAt: now };
    this.resolved = entry;
    // A failure is not kept.
    value.catch(() => {
      if (this.resolved === entry) this.resolved = null;
    });
    return value;
  }

  private async readResolved(): Promise<EvalSettingsResolved> {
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
    this.resolved = null;
    return this.getDTO();
  }

  /** Validate a provider API key or Ollama URL (override or stored). */
  async testProvider(
    dto: TestProviderKeyDTO,
  ): Promise<TestProviderKeyResultDTO> {
    const resolved = await this.getResolved();
    const apiKey =
      dto.apiKey !== undefined && dto.apiKey.trim().length > 0
        ? dto.apiKey.trim()
        : apiKeyForProvider(resolved, dto.provider);
    const ollamaBaseUrl =
      dto.ollamaBaseUrl !== undefined && dto.ollamaBaseUrl.trim().length > 0
        ? dto.ollamaBaseUrl.trim()
        : resolved.ollamaBaseUrl;
    return probeProviderConnection({
      provider: dto.provider,
      apiKey,
      ollamaBaseUrl,
    });
  }
}
