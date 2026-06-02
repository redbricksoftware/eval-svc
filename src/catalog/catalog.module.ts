import { Module } from '@nestjs/common';
import { CatalogService } from './catalog.service.js';
import { CatalogController } from './catalog.controller.js';
import { CostCalculatorModule } from '../costCalculator/cost-calculator.module.js';

@Module({
  imports: [CostCalculatorModule],
  controllers: [CatalogController],
  providers: [CatalogService],
  exports: [CatalogService],
})
export class CatalogModule {}
