import { Module } from '@nestjs/common';
import type { CostCalculator } from './cost-calculator.interface.js';
import { LocalCostCalculator } from './local-cost-calculator.js';
import { TokenSvcCostCalculator } from './token-svc-cost-calculator.js';
import { TokenSvcRatesClient } from './token-svc-rates.client.js';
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

/**
 * `COST_CALCULATOR_TOKEN` resolves to the LIVE token-svc calculator when
 * token-svc is configured (TOKEN_SVC_BASE_URL + TOKEN_SVC_ADMIN_KEY both set,
 * H12 Plan 3), and otherwise to the static-table calculator. Either way the
 * `CostCalculator` contract is identical, so every consumer — the dry-run
 * ceiling guard AND the cell worker's actual-cost recording — gets the same
 * rate source through one token and needs no per-caller branching.
 */
function selectCostCalculator(
  local: LocalCostCalculator,
  tokenSvc: TokenSvcCostCalculator,
  ratesClient: TokenSvcRatesClient,
): CostCalculator {
  return ratesClient.isConfigured() ? tokenSvc : local;
}

@Module({
  providers: [
    TokenSvcRatesClient,
    LocalCostCalculator,
    TokenSvcCostCalculator,
    {
      provide: COST_CALCULATOR_TOKEN,
      useFactory: selectCostCalculator,
      inject: [
        LocalCostCalculator,
        TokenSvcCostCalculator,
        TokenSvcRatesClient,
      ],
    },
    {
      provide: DryRunCostGuard,
      useFactory: (calc: CostCalculator) =>
        new DryRunCostGuard(calc, resolveHardCeilingUsd()),
      inject: [COST_CALCULATOR_TOKEN],
    },
  ],
  exports: [
    COST_CALCULATOR_TOKEN,
    LocalCostCalculator,
    TokenSvcCostCalculator,
    TokenSvcRatesClient,
    DryRunCostGuard,
  ],
})
export class CostCalculatorModule {}
