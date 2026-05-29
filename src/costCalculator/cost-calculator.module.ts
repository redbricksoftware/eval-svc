import { Module } from '@nestjs/common';
import { LocalCostCalculator } from './local-cost-calculator.js';
import { DryRunCostGuard } from './dry-run-cost-guard.js';

export const COST_CALCULATOR_TOKEN = Symbol('COST_CALCULATOR');

/**
 * Default hard ceiling (USD) for a single dry-run estimate when
 * EVAL_HARD_CEILING_MAX_USD is unset. Matches .env.example.
 */
const DEFAULT_HARD_CEILING_MAX_USD = 50;

export function resolveHardCeilingUsd(): number {
  const raw = process.env.EVAL_HARD_CEILING_MAX_USD;
  if (raw === undefined || raw === '') return DEFAULT_HARD_CEILING_MAX_USD;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_HARD_CEILING_MAX_USD;
}

@Module({
  providers: [
    LocalCostCalculator,
    { provide: COST_CALCULATOR_TOKEN, useExisting: LocalCostCalculator },
    {
      provide: DryRunCostGuard,
      useFactory: (calc: LocalCostCalculator) =>
        new DryRunCostGuard(calc, resolveHardCeilingUsd()),
      inject: [LocalCostCalculator],
    },
  ],
  exports: [COST_CALCULATOR_TOKEN, LocalCostCalculator, DryRunCostGuard],
})
export class CostCalculatorModule {}
