import { Module } from '@nestjs/common';
import { LocalCostCalculator } from './local-cost-calculator';

export const COST_CALCULATOR_TOKEN = Symbol('COST_CALCULATOR');

@Module({
  providers: [
    LocalCostCalculator,
    { provide: COST_CALCULATOR_TOKEN, useExisting: LocalCostCalculator },
  ],
  exports: [COST_CALCULATOR_TOKEN, LocalCostCalculator],
})
export class CostCalculatorModule {}
