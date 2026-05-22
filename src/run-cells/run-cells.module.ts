import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RunCellEntity } from './entities/run-cell.entity';
import { RunCellsService } from './run-cells.service';

// EvalCellQueueService is intentionally NOT listed as a provider here.
// It is provided by the @Global EvalQueueModule (src/workers/eval-queue.module.ts)
// which registers it once with the BullMQ queue injections wired up. The old
// duplicate provider here resolved to a broken instance (all @InjectQueue()
// params were undefined) that made enqueueCell a silent no-op.
@Module({
  imports: [TypeOrmModule.forFeature([RunCellEntity])],
  providers: [RunCellsService],
  exports: [RunCellsService],
})
export class RunCellsModule {}
