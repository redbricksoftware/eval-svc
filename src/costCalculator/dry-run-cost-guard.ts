import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import type {
  CostCalculator,
  CostEstimateInput,
} from './cost-calculator.interface.js';

/**
 * Extends BadRequestException so Nest maps it to HTTP 400 automatically — a run
 * that would blow the cost ceiling is a client error, not a 500.
 */
export class DryRunCostGuardError extends BadRequestException {
  constructor(
    public readonly estimatedUsd: number,
    public readonly ceilingUsd: number,
  ) {
    super(
      `dry-run estimated cost $${estimatedUsd.toFixed(4)} exceeds ceiling $${ceilingUsd.toFixed(4)}`,
    );
    this.name = 'DryRunCostGuardError';
  }
}

/**
 * Thrown (also 400) when a non-free provider model has no known rate, so the
 * cost ceiling cannot be enforced. A cost CEILING that silently skips unknown
 * models is no ceiling at all — fail closed (H12).
 */
export class UnknownModelRateError extends BadRequestException {
  constructor(
    public readonly provider: EvalProviderENUM,
    public readonly modelId: string,
  ) {
    super(
      `cannot estimate cost for ${provider}/${modelId}: no known rate, refusing the run (cost ceiling cannot be enforced)`,
    );
    this.name = 'UnknownModelRateError';
  }
}

@Injectable()
export class DryRunCostGuard {
  private readonly log = new Logger(DryRunCostGuard.name);

  constructor(
    private readonly calc: CostCalculator,
    private readonly ceilingUsd: number,
  ) {}

  /** The calls of one cell, which share the ceiling. */
  async assertEstimateUnderCeiling(
    ...calls: CostEstimateInput[]
  ): Promise<void> {
    let total = 0;
    for (const call of calls) {
      const estimate = await this.calc.estimateCost(call);
      if (estimate === null) {
        // H12: fail closed. An unknown rate means the ceiling can't be enforced;
        // a CEILING guard that skips unknown models provides no protection.
        // (OLLAMA never reaches here — rateFor returns an explicit 0 rate.)
        this.log.warn(
          `unknown rate for ${call.provider}/${call.modelId}; refusing run (fail-closed cost ceiling)`,
        );
        throw new UnknownModelRateError(call.provider, call.modelId);
      }
      total += estimate;
    }
    if (total > this.ceilingUsd) {
      throw new DryRunCostGuardError(total, this.ceilingUsd);
    }
  }
}
