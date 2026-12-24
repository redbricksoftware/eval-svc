import {
  Column,
  Entity,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  type Relation,
} from 'typeorm';
import { EvalRunKindENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-kind.enum';
import { EvalRunStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-status.enum';
import { TestCaseEntity } from '../../test-cases/entities/test-case.entity.js';
import { RunCellEntity } from '../../run-cells/entities/run-cell.entity.js';

@Entity('runs')
export class RunEntity {
  @PrimaryColumn('uuid')
  id!: string;

  @Column('uuid')
  testCaseId!: string;

  // N3: wrap in Relation<T> (house rule) — erased at runtime, kills the eager
  // design:type class reference that can TDZ-crash circular ESM imports.
  @ManyToOne(() => TestCaseEntity, { onDelete: 'CASCADE' })
  testCase!: Relation<TestCaseEntity>;

  @Column({ type: 'jsonb' })
  testCaseSnapshot!: unknown;

  @Column({
    type: 'enum',
    enum: EvalRunKindENUM,
    enumName: 'eval_run_kind_enum',
  })
  kind!: EvalRunKindENUM;

  @Column({ type: 'varchar', nullable: true })
  triggeredByUserId!: string | null;

  @Column({
    type: 'enum',
    enum: EvalRunStatusENUM,
    enumName: 'eval_run_status_enum',
    default: EvalRunStatusENUM.PENDING,
  })
  status!: EvalRunStatusENUM;

  @Column({ type: 'int', default: 0 })
  totalCells!: number;

  @Column({ type: 'int', default: 0 })
  completedCells!: number;

  @Column({ type: 'int', default: 0 })
  passedCells!: number;

  @Column({ type: 'int', default: 0 })
  failedCells!: number;

  @Column({ type: 'int', default: 0 })
  erroredCells!: number;

  @Column({ type: 'numeric', precision: 12, scale: 6, default: 0 })
  totalCostUsd!: number;

  @Column({ type: 'timestamptz', nullable: true })
  startedAt!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  completedAt!: Date | null;

  @Column({ type: 'timestamptz' })
  createdAt!: Date;

  @OneToMany(() => RunCellEntity, (cell) => cell.run)
  cells!: Relation<RunCellEntity[]>;
}
