import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RunCellEntity } from './entities/run-cell.entity';
import { RunCellsService } from './run-cells.service';
import { EvalCellQueueService } from '../workers/eval-cell-queue.service';

@Module({
  imports: [TypeOrmModule.forFeature([RunCellEntity])],
  providers: [RunCellsService, EvalCellQueueService],
  exports: [RunCellsService, EvalCellQueueService],
})
export class RunCellsModule {}
