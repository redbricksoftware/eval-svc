import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TestCasesService } from './test-cases.service.js';
import { TestCasesController } from './test-cases.controller.js';
import { TestCaseEntity } from './entities/test-case.entity.js';

@Module({
  imports: [TypeOrmModule.forFeature([TestCaseEntity])],
  controllers: [TestCasesController],
  providers: [TestCasesService],
  exports: [TestCasesService],
})
export class TestCasesModule {}
