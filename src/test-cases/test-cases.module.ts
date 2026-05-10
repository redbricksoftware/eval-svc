import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EvalTestCase } from '@kineticflux/shared-dto/dist/eval/eval-test-case.entity';
import { EvalTestCaseTool } from '@kineticflux/shared-dto/dist/eval/eval-test-case-tool.entity';
import { TestCasesService } from './test-cases.service';
import { TestCasesController } from './test-cases.controller';

@Module({
  imports: [TypeOrmModule.forFeature([EvalTestCase, EvalTestCaseTool])],
  controllers: [TestCasesController],
  providers: [TestCasesService],
  exports: [TestCasesService],
})
export class TestCasesModule {}
