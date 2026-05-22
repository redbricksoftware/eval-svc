import { Column, Entity, PrimaryColumn } from 'typeorm';
import { EvalTypeENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-type.enum';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';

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

  @Column({ type: 'jsonb', nullable: true })
  expectedJson!: unknown | null;

  @Column({ type: 'text', nullable: true })
  evalPrompt!: string | null;

  @Column({ type: 'jsonb' })
  models!: Array<{ provider: EvalProviderENUM; modelId: string }>;

  @Column({ type: 'jsonb', nullable: true })
  fieldOverrides!: unknown | null;

  @Column({ type: 'text', array: true, default: '{}' })
  tags!: string[];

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
