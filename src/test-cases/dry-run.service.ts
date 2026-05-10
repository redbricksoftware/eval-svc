import { Injectable, NotFoundException } from '@nestjs/common';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-cell-status.enum';
import type { EvalRunCellDTO } from '@kineticflux/shared-dto/dist/eval/eval-run-cell.dto';
import type { EvalValidationRulesDTO } from '@kineticflux/shared-dto/dist/eval/eval-validation-rule.dto';
import { TestCasesService } from './test-cases.service';
import { CellLoop } from '../llmMcpClient/cellLoop';
import { DriverRegistry } from '../llmMcpClient/drivers';
import { ValidationService } from '../validation/validation.service';
import { LocalCostCalculator } from '../costCalculator/local-cost-calculator';
import { DryRunCostGuard } from '../costCalculator/dry-run-cost-guard';

export interface DryRunInput {
  testCaseId: string;
  provider: EvalProviderENUM;
  modelId: string;
  inputs?: Record<string, unknown>;
}

const SYSTEM_PROMPT_TEMPLATE = `You are an integration assistant. Map the user's input to a single tool call from the catalog. Always call exactly one tool.`;

@Injectable()
export class DryRunService {
  constructor(
    private readonly testCases: TestCasesService,
    private readonly cellLoop: CellLoop,
    private readonly drivers: DriverRegistry,
    private readonly validation: ValidationService,
    private readonly costCalc: LocalCostCalculator,
    private readonly costGuard: DryRunCostGuard,
  ) {}

  async run(input: DryRunInput): Promise<EvalRunCellDTO> {
    const tc = await this.testCases.findById(input.testCaseId);
    if (!tc) {
      throw new NotFoundException(`test case ${input.testCaseId} not found`);
    }

    const inputsSent = input.inputs ?? tc.inputs;
    const userPrompt = renderUserPrompt(inputsSent);
    const systemPrompt = SYSTEM_PROMPT_TEMPLATE;

    await this.costGuard.assertEstimateUnderCeiling({
      provider: input.provider,
      modelId: input.modelId,
      promptChars: systemPrompt.length + userPrompt.length,
    });

    const driver = this.drivers.get(input.provider);
    const apiKey = apiKeyFor(input.provider);
    const baseUrl =
      input.provider === EvalProviderENUM.OLLAMA
        ? (process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434')
        : undefined;

    const cell = await this.cellLoop.execute(
      {
        testCaseId: tc.id,
        testCaseSnapshot: tc as unknown as Record<string, unknown>,
        inputs: inputsSent,
        systemPrompt,
        userPrompt,
        tools: tc.tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      },
      { driver, modelId: input.modelId, apiKey, baseUrl },
    );

    if (cell.errorCode === null || cell.errorCode === 'NO_TOOL_CALL') {
      const v = await this.validation.run({
        capturedToolName: cell.capturedToolName,
        capturedToolArgs: cell.capturedToolArgs,
        expectedToolName: tc.expectedToolName,
        expectedArgs: tc.expectedArgs,
        rules: tc.validationRules as EvalValidationRulesDTO,
      });
      cell.validationDetail = v;
      cell.judgeUsed = v.judgeUsed;
      cell.judgeReasoning = v.payloadJudgeReasoning ?? null;

      if (cell.errorCode === 'NO_TOOL_CALL') {
        cell.status = EvalRunCellStatusENUM.FAILED;
      } else {
        cell.status = v.passed
          ? EvalRunCellStatusENUM.PASSED
          : EvalRunCellStatusENUM.FAILED;
      }
    }

    const cost = await this.costCalc.calculateCost({
      provider: input.provider,
      modelId: input.modelId,
      tokens: {
        in: cell.tokensIn,
        out: cell.tokensOut,
        cached: cell.tokensCached,
      },
    });
    cell.costUsd = cost;
    if (cost === null && cell.errorCode === null) {
      cell.errorCode = 'COST_CALC_UNAVAILABLE';
    }

    return cell;
  }
}

function renderUserPrompt(inputs: Record<string, unknown>): string {
  if (typeof inputs.text === 'string' && Object.keys(inputs).length === 1) {
    return inputs.text;
  }
  return JSON.stringify(inputs, null, 2);
}

function apiKeyFor(provider: EvalProviderENUM): string | undefined {
  switch (provider) {
    case EvalProviderENUM.ANTHROPIC:
      return process.env.ANTHROPIC_API_KEY;
    case EvalProviderENUM.OPENAI:
      return process.env.OPENAI_API_KEY;
    case EvalProviderENUM.GEMINI:
      return process.env.GEMINI_API_KEY;
    case EvalProviderENUM.OLLAMA:
      return undefined;
  }
}
