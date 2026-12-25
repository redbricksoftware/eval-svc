import { Column, Entity, PrimaryColumn } from 'typeorm';
import {
  type EvalAttachmentRefDTO,
  EvalOutputEnforcementENUM,
  EvalOutputFormatENUM,
  EvalProviderENUM,
  EvalTypeENUM,
} from '@redbricksoftware/eval-svc-sdk/types';

@Entity('test_cases')
export class TestCaseEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ length: 200, unique: true })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'text' })
  systemPrompt!: string;

  @Column({ type: 'text' })
  userPrompt!: string;

  @Column({ type: 'text' })
  inputData!: string;

  @Column({ type: 'enum', enum: EvalTypeENUM, enumName: 'eval_type_enum' })
  evalType!: EvalTypeENUM;

  @Column({ type: 'varchar', length: 16, nullable: true })
  outputFormat!: EvalOutputFormatENUM | null;

  @Column({ type: 'jsonb', nullable: true })
  outputSchema!: Record<string, unknown> | null;

  @Column({ type: 'text', nullable: true })
  outputSample!: string | null;

  @Column({
    type: 'varchar',
    length: 16,
    default: EvalOutputEnforcementENUM.NONE,
  })
  outputEnforcement!: EvalOutputEnforcementENUM;

  @Column({ type: 'varchar', length: 32, nullable: true })
  judgeModelProvider!: EvalProviderENUM | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  judgeModelId!: string | null;

  @Column({ default: false })
  scheduleEnabled!: boolean;

  @Column({ type: 'varchar', length: 100, nullable: true })
  scheduleCron!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  nextScheduledRunAt!: Date | null;

  @Column({ default: false })
  webhookEnabled!: boolean;

  @Column({ type: 'varchar', length: 64, nullable: true })
  webhookTokenHash!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  expectedJson!: unknown;

  // Text gold reference for TEXT_CLOSE evals (H15). Null for all other types
  // (a multi-line body reads wrong in jsonb and gets quoted by JSON.stringify).
  @Column({ type: 'text', nullable: true })
  expectedText!: string | null;

  @Column({ type: 'text', nullable: true })
  evalPrompt!: string | null;

  @Column({ type: 'jsonb' })
  models!: Array<{ provider: EvalProviderENUM; modelId: string }>;

  @Column({ type: 'jsonb', nullable: true })
  fieldOverrides!: unknown;

  @Column({ type: 'text', array: true, default: '{}' })
  tags!: string[];

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  attachments!: EvalAttachmentRefDTO[];

  @Column({ default: true })
  enabled!: boolean;

  @Column({ type: 'varchar', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'varchar', nullable: true })
  updatedBy!: string | null;

  @Column({ type: 'timestamptz' })
  createdAt!: Date;

  @Column({ type: 'timestamptz' })
  updatedAt!: Date;
}
