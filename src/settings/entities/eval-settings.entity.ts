import { Column, Entity, PrimaryColumn } from 'typeorm';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';

/**
 * Singleton row holding platform-wide eval configuration: judge model +
 * API keys + Ollama URL. Exactly one row exists with PK =
 * EVAL_SETTINGS_SINGLETON_ID. Read/written via EvalSettingsService;
 * never directly from controllers or workers.
 */
@Entity('eval_settings')
export class EvalSettingsEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({
    type: 'enum',
    enum: EvalProviderENUM,
    enumName: 'eval_provider_enum',
  })
  judgeModelProvider!: EvalProviderENUM;

  @Column({ type: 'varchar', length: 200 })
  judgeModelId!: string;

  @Column({ type: 'varchar', length: 500, nullable: true })
  ollamaBaseUrl!: string | null;

  // N4: API keys are stored ENCRYPTED, not plaintext. The column is `text`, but
  // the value is an AES-256-GCM ciphertext envelope in the form `iv:tag:ct`
  // (three base64 segments) produced by encryptKey() — see
  // src/settings/crypto/eval-key-crypto.ts. They are gated by PLATFORM_ADMIN via
  // the svc proxy and never returned over the wire (the controller serializes to
  // EvalSettingsDTO, which carries only hasXKey booleans).
  @Column({ type: 'text', nullable: true })
  anthropicApiKey!: string | null;

  @Column({ type: 'text', nullable: true })
  openaiApiKey!: string | null;

  @Column({ type: 'text', nullable: true })
  geminiApiKey!: string | null;

  @Column({ type: 'timestamptz' })
  updatedAt!: Date;
}
