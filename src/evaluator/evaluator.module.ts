import { Module } from '@nestjs/common';
import { JudgeModule } from '../judge/judge.module';
import { EvaluatorService } from './evaluator.service';

@Module({
  imports: [JudgeModule],
  providers: [EvaluatorService],
  exports: [EvaluatorService],
})
export class EvaluatorModule {}
