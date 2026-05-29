import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import type { CostCalculator } from './cost-calculator.interface.js';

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

@Injectable()
export class DryRunCostGuard {
  private readonly log = new Logger(DryRunCostGuard.name);

  constructor(
    private readonly calc: CostCalculator,
    private readonly ceilingUsd: number,
  ) {}

  async assertEstimateUnderCeiling(input: {
    provider: EvalProviderENUM;
    modelId: string;
    promptChars: number;
  }): Promise<void> {
    const estimate = await this.calc.estimateCost(input);
    if (estimate === null) {
      this.log.warn(
        `unknown rate for ${input.provider}/${input.modelId}; skipping pre-flight cost check`,
      );
      return;
    }
    if (estimate > this.ceilingUsd) {
      throw new DryRunCostGuardError(estimate, this.ceilingUsd);
    }
  }
}
