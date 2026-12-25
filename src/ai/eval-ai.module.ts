import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CatalogModule } from '../catalog/catalog.module.js';
import { JudgeModule } from '../judge/judge.module.js';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import { RunsModule } from '../runs/runs.module.js';
import { TestCasesModule } from '../test-cases/test-cases.module.js';
import { EvalAiController } from './eval-ai.controller.js';
import { EvalAiTools } from './eval-ai.tools.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([RunCellEntity]),
    TestCasesModule,
    RunsModule,
    CatalogModule,
    JudgeModule,
  ],
  controllers: [EvalAiController],
  providers: [EvalAiTools],
})
export class EvalAiModule {}
