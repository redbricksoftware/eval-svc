import { Injectable } from '@nestjs/common';
import { JSONPath } from 'jsonpath-plus';
import {
  EvalFieldValidationResultDTO,
  EvalValidationResultDTO,
} from '@kineticflux/shared-dto/eval/eval-validation-result.dto';
import {
  EvalValidationRulesDTO,
  EvalValidationRuleDTO,
} from '@kineticflux/shared-dto/eval/eval-validation-rule.dto';
import { EvalMatcherENUM } from '@kineticflux/shared-dto/enums/eval-matcher.enum';
import { EvalJudgeInvokeWhenENUM } from '@kineticflux/shared-dto/enums/eval-judge-invoke-when.enum';
import { evaluatePresence, PresenceOutcome } from './presence.js';
import { applyMatcher, MatcherOutcome } from './matchers.js';
// N6: JudgeRequest has a single canonical definition in judge.service.ts; import
// it rather than maintaining a structurally-identical copy that can drift.
import type { JudgeRequest } from '../judge/judge.service.js';

export type JudgeFn = (
  req: JudgeRequest,
) => Promise<{ equivalent: boolean; reasoning: string }>;

export interface ValidationInput {
  capturedToolName: string | null;
  capturedToolArgs: Record<string, unknown> | null;
  expectedToolName: string;
  expectedArgs: Record<string, unknown>;
  rules: EvalValidationRulesDTO;
}

@Injectable()
export class ValidationService {
  constructor(private readonly judge: JudgeFn) {}

  async run(input: ValidationInput): Promise<EvalValidationResultDTO> {
    const result: EvalValidationResultDTO = {
      passed: false,
      toolNamePassed: false,
      fields: [],
      judgeUsed: false,
    };

    // 1. Tool name check (fail-fast)
    const toolMatcher = input.rules.toolNameMatcher ?? 'EQUALS';
    if (toolMatcher === 'EQUALS') {
      result.toolNamePassed = input.capturedToolName === input.expectedToolName;
    } else {
      const allowed = input.rules.toolNameOneOf ?? [];
      result.toolNamePassed =
        input.capturedToolName !== null &&
        allowed.includes(input.capturedToolName);
    }
    if (!result.toolNamePassed) return result;

    const captured = input.capturedToolArgs ?? {};

    // 2. Per-field validation
    for (const rule of input.rules.fields) {
      const fieldResult = await this.evaluateField(
        rule,
        captured,
        input.capturedToolName ?? '',
      );
      result.fields.push(fieldResult);
      if (fieldResult.judgeReasoning) result.judgeUsed = true;
    }

    const fieldsPassed = result.fields.every((f) => f.passed);

    // 3. Payload judge fallback
    if (input.rules.payloadJudge?.enabled) {
      const trigger =
        input.rules.payloadJudge.invokeWhen ===
          EvalJudgeInvokeWhenENUM.ALWAYS ||
        (input.rules.payloadJudge.invokeWhen ===
          EvalJudgeInvokeWhenENUM.ANY_FIELD_FAIL &&
          !fieldsPassed);

      if (trigger) {
        result.judgeUsed = true;
        const verdict = await this.judge({
          expected: input.expectedArgs,
          actual: captured,
          capturedToolName: input.capturedToolName ?? '',
          judgePromptOverride: input.rules.payloadJudge.judgePrompt,
          judgeModelOverride: input.rules.payloadJudge.judgeModel,
        });
        result.payloadJudgeReasoning = verdict.reasoning;
        if (!fieldsPassed && verdict.equivalent) {
          result.payloadJudgeOverridden = true;
          result.passed = true;
          return result;
        }
        if (!verdict.equivalent && fieldsPassed) {
          // H11: symmetric to payloadJudgeOverridden — record that a stochastic
          // judge vetoed an otherwise-strict PASS so the veto is auditable.
          result.payloadJudgeVetoed = true;
          result.passed = false;
          return result;
        }
      }
    }

    result.passed = fieldsPassed;
    return result;
  }

  private async evaluateField(
    rule: EvalValidationRuleDTO,
    captured: Record<string, unknown>,
    capturedToolName: string,
  ): Promise<EvalFieldValidationResultDTO> {
    // JSONPath defaults its result generic to `any`; with wrap:true it returns
    // a match array, so pin the generic to `unknown[]` and narrow per element.
    const queried = JSONPath<unknown[]>({
      path: rule.path,
      json: captured,
      wrap: true,
    });
    const isPresent = queried.length > 0;
    const actual = isPresent ? queried[0] : undefined;

    const presenceOutcome = evaluatePresence(rule.presence, actual, isPresent);
    if (presenceOutcome === PresenceOutcome.FAIL) {
      return {
        path: rule.path,
        presence: rule.presence,
        matcher: rule.matcher,
        expected: rule.expected,
        actual,
        passed: false,
        reason: `presence ${rule.presence} failed (isPresent=${isPresent}, actual=${JSON.stringify(actual)})`,
      };
    }
    if (presenceOutcome === PresenceOutcome.PASS_NO_CHECK) {
      return {
        path: rule.path,
        presence: rule.presence,
        matcher: rule.matcher,
        expected: rule.expected,
        actual,
        passed: true,
      };
    }

    // CONTINUE → run matcher
    if (rule.matcher === EvalMatcherENUM.LLM_JUDGE) {
      const verdict = await this.judge({
        expected: rule.expected,
        actual,
        capturedToolName,
        judgePromptOverride: rule.judgePrompt,
        judgeModelOverride: rule.judgeModel,
      });
      return {
        path: rule.path,
        presence: rule.presence,
        matcher: rule.matcher,
        expected: rule.expected,
        actual,
        passed: verdict.equivalent,
        judgeReasoning: verdict.reasoning,
        reason: verdict.equivalent ? undefined : 'judge said not equivalent',
      };
    }

    const m = applyMatcher({
      matcher: rule.matcher,
      actual,
      expected: rule.expected,
      values: rule.values,
      pattern: rule.pattern,
      flags: rule.flags,
      jsonPathExpression: rule.jsonPathExpression,
      rootActual: captured,
    });
    if (m.outcome === MatcherOutcome.LLM_JUDGE_DEFER) {
      // Defensive — shouldn't happen since we handle LLM_JUDGE above, but keeps the type system happy.
      return {
        path: rule.path,
        presence: rule.presence,
        matcher: rule.matcher,
        expected: rule.expected,
        actual,
        passed: false,
        reason: 'unexpected judge defer',
      };
    }
    return {
      path: rule.path,
      presence: rule.presence,
      matcher: rule.matcher,
      expected: rule.expected,
      actual,
      passed: m.passed,
      reason: m.reason,
    };
  }
}
