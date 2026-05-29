import { Module } from '@nestjs/common';
import { JudgeModule } from '../judge/judge.module.js';
import { EvaluatorService } from './evaluator.service.js';

@Module({
  imports: [JudgeModule],
  providers: [EvaluatorService],
  exports: [EvaluatorService],
})
export class EvaluatorModule {}
