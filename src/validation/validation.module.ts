import { Module } from '@nestjs/common';
import { ValidationService, JudgeFn } from './validation.service';

const placeholderJudge: JudgeFn = async () => ({
  equivalent: false,
  reasoning: 'JudgeService not wired (Plan 2 Task 28 will register it)',
});

@Module({
  providers: [
    {
      provide: ValidationService,
      useFactory: () => new ValidationService(placeholderJudge),
    },
  ],
  exports: [ValidationService],
})
export class ValidationModule {}
