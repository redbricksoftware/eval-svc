import { Module } from '@nestjs/common';
import { JudgeModule } from '../judge/judge.module';
import { JudgeService } from '../judge/judge.service';
import { ValidationService } from './validation.service';

@Module({
  imports: [JudgeModule],
  providers: [
    {
      provide: ValidationService,
      inject: [JudgeService],
      useFactory: (judge: JudgeService) =>
        new ValidationService((req) => judge.judge(req)),
    },
  ],
  exports: [ValidationService],
})
export class ValidationModule {}
