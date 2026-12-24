import {
  Column,
  Entity,
  ManyToOne,
  PrimaryColumn,
  Unique,
  type Relation,
} from 'typeorm';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-cell-status.enum';
import { RunEntity } from '../../runs/entities/run.entity.js';

@Unique('uniq_run_cells_run_provider_model', ['runId', 'provider', 'modelId'])
@Entity('run_cells')
export class RunCellEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column('uuid')
  runId!: string;

  // `Relation<T>` wrapper required under ESM: a bare `run!: RunEntity` makes
  // emitDecoratorMetadata emit an eager `design:type` reference to RunEntity,
  // which lands in the temporal dead zone during the run<->run-cell circular
  // import init and throws `Cannot access 'RunEntity' before initialization`.
  // The wrapper makes TS emit `Object` for design:type, breaking the cycle.
  @ManyToOne(() => RunEntity, (run) => run.cells, { onDelete: 'CASCADE' })
  run!: Relation<RunEntity>;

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
