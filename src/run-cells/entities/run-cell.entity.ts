import { Column, Entity, ManyToOne, PrimaryColumn, Unique } from 'typeorm';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-cell-status.enum';
import { RunEntity } from '../../runs/entities/run.entity';

@Unique('uniq_run_cells_run_provider_model', ['runId', 'provider', 'modelId'])
@Entity('run_cells')
export class RunCellEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column('uuid')
  runId!: string;

  @ManyToOne(() => RunEntity, (run) => run.cells, { onDelete: 'CASCADE' })
  run!: RunEntity;

  @Column({
    type: 'enum',
    enum: EvalProviderENUM,
    enumName: 'eval_provider_enum',
  })
  provider!: EvalProviderENUM;

  @Column({ length: 200 })
  modelId!: string;

  @Column({
    type: 'enum',
    enum: EvalRunCellStatusENUM,
    enumName: 'eval_run_cell_status_enum',
    default: EvalRunCellStatusENUM.PENDING,
  })
  status!: EvalRunCellStatusENUM;

  @Column({ type: 'text', nullable: true })
  capturedOutput!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  capturedJson!: unknown;

  @Column({ type: 'jsonb', nullable: true })
  judgeVerdict!: unknown;

  @Column({ type: 'jsonb', nullable: true })
  diffSummary!: unknown;

  @Column({ type: 'int', default: 0 })
  tokensIn!: number;

  @Column({ type: 'int', default: 0 })
  tokensOut!: number;

  @Column({ type: 'int', default: 0 })
  latencyMs!: number;

  @Column({ type: 'numeric', precision: 12, scale: 6, nullable: true })
  costUsd!: number | null;

  @Column({ type: 'varchar', length: 80, nullable: true })
  errorCode!: string | null;

  @Column({ type: 'text', nullable: true })
  errorMessage!: string | null;

  @Column({ type: 'int', default: 0 })
  attempt!: number;

  @Column({ type: 'timestamptz' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  completedAt!: Date | null;
}
