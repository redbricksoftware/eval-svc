import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TestCaseEntity } from '../test-cases/entities/test-case.entity.js';
import { SuitesController } from './suites.controller.js';
import { SuitesService } from './suites.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([TestCaseEntity])],
  controllers: [SuitesController],
  providers: [SuitesService],
  exports: [SuitesService],
})
export class SuitesModule {}
