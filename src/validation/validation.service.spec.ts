import { ValidationService } from './validation.service.js';
import { EvalPresenceENUM } from '@kineticflux/shared-dto/enums/eval-presence.enum';
import { EvalMatcherENUM } from '@kineticflux/shared-dto/enums/eval-matcher.enum';
import { EvalToolNameMatcherENUM } from '@kineticflux/shared-dto/enums/eval-tool-name-matcher.enum';
import { EvalJudgeInvokeWhenENUM } from '@kineticflux/shared-dto/enums/eval-judge-invoke-when.enum';

const noJudge = () =>
  Promise.resolve({
    equivalent: false,
    reasoning: 'judge not used',
  });

describe('ValidationService', () => {
  it('passes when tool name matches and all field rules pass', async () => {
    const svc = new ValidationService(noJudge);
    const r = await svc.run({
      capturedToolName: 'create_invoice',
      capturedToolArgs: { customer_name: 'Acme', amount_usd: 100 },
      expectedToolName: 'create_invoice',
      expectedArgs: { customer_name: 'Acme', amount_usd: 100 },
      rules: {
        fields: [
          {
            path: '$.customer_name',
            presence: EvalPresenceENUM.REQUIRED,
            matcher: EvalMatcherENUM.EQUALS,
            expected: 'Acme',
          },
          {
            path: '$.amount_usd',
            presence: EvalPresenceENUM.REQUIRED,
            matcher: EvalMatcherENUM.EQUALS,
            expected: 100,
          },
        ],
      },
    });
    expect(r.passed).toBe(true);
    expect(r.toolNamePassed).toBe(true);
    expect(r.fields).toHaveLength(2);
    expect(r.fields.every((f) => f.passed)).toBe(true);
  });

  it('fails fast on tool name mismatch (no field validation)', async () => {
    const svc = new ValidationService(noJudge);
    const r = await svc.run({
      capturedToolName: 'send_email',
      capturedToolArgs: {},
      expectedToolName: 'create_invoice',
      expectedArgs: {},
      rules: { fields: [] },
    });
    expect(r.passed).toBe(false);
    expect(r.toolNamePassed).toBe(false);
    expect(r.fields).toHaveLength(0);
  });

  it('handles toolNameMatcher=ONE_OF', async () => {
    const svc = new ValidationService(noJudge);
    const r = await svc.run({
      capturedToolName: 'create_invoice_v2',
      capturedToolArgs: {},
      expectedToolName: 'create_invoice',
      expectedArgs: {},
      rules: {
        fields: [],
        toolNameMatcher: EvalToolNameMatcherENUM.ONE_OF,
        toolNameOneOf: ['create_invoice', 'create_invoice_v2'],
      },
    });
    expect(r.toolNamePassed).toBe(true);
  });

  it('FORBIDDEN fields fail when present', async () => {
    const svc = new ValidationService(noJudge);
    const r = await svc.run({
      capturedToolName: 't',
      capturedToolArgs: { secret: 'x' },
      expectedToolName: 't',
      expectedArgs: {},
      rules: {
        fields: [
          {
            path: '$.secret',
            presence: EvalPresenceENUM.FORBIDDEN,
            matcher: EvalMatcherENUM.EQUALS,
          },
        ],
      },
    });
    expect(r.passed).toBe(false);
    expect(r.fields[0].passed).toBe(false);
  });

  it('LLM_JUDGE field defers to judge function', async () => {
    let called = false;
    const judge = () => {
      called = true;
      return Promise.resolve({
        equivalent: true,
        reasoning: 'semantically equivalent',
      });
    };
    const svc = new ValidationService(judge);
    const r = await svc.run({
      capturedToolName: 't',
      capturedToolArgs: { memo: 'ann renewal' },
      expectedToolName: 't',
      expectedArgs: { memo: 'Annual renewal' },
      rules: {
        fields: [
          {
            path: '$.memo',
            presence: EvalPresenceENUM.REQUIRED,
            matcher: EvalMatcherENUM.LLM_JUDGE,
            expected: 'Annual renewal',
          },
        ],
      },
    });
    expect(called).toBe(true);
    expect(r.judgeUsed).toBe(true);
    expect(r.passed).toBe(true);
    expect(r.fields[0].judgeReasoning).toContain('semantically');
  });

  it('payload judge ALWAYS runs even when fields pass', async () => {
    let called = 0;
    const judge = () => {
      called++;
      return Promise.resolve({ equivalent: true, reasoning: 'ok' });
    };
    const svc = new ValidationService(judge);
    const r = await svc.run({
      capturedToolName: 't',
      capturedToolArgs: { x: 1 },
      expectedToolName: 't',
      expectedArgs: { x: 1 },
      rules: {
        fields: [
          {
            path: '$.x',
            presence: EvalPresenceENUM.REQUIRED,
            matcher: EvalMatcherENUM.EQUALS,
            expected: 1,
          },
        ],
        payloadJudge: {
          enabled: true,
          invokeWhen: EvalJudgeInvokeWhenENUM.ALWAYS,
        },
      },
    });
    expect(called).toBe(1);
    expect(r.judgeUsed).toBe(true);
    expect(r.passed).toBe(true);
  });

  it('payload judge ANY_FIELD_FAIL flips a strict-fail to pass when judge says equivalent', async () => {
    const judge = () =>
      Promise.resolve({ equivalent: true, reasoning: 'close enough' });
    const svc = new ValidationService(judge);
    const r = await svc.run({
      capturedToolName: 't',
      capturedToolArgs: { x: 'one' },
      expectedToolName: 't',
      expectedArgs: { x: '1' },
      rules: {
        fields: [
          {
            path: '$.x',
            presence: EvalPresenceENUM.REQUIRED,
            matcher: EvalMatcherENUM.EQUALS,
            expected: '1',
          },
        ],
        payloadJudge: {
          enabled: true,
          invokeWhen: EvalJudgeInvokeWhenENUM.ANY_FIELD_FAIL,
        },
      },
    });
    expect(r.passed).toBe(true);
    expect(r.payloadJudgeOverridden).toBe(true);
  });

  it('payload judge vetoes a strict-pass and records payloadJudgeVetoed (H11)', async () => {
    const judge = () =>
      Promise.resolve({ equivalent: false, reasoning: 'not equivalent' });
    const svc = new ValidationService(judge);
    const r = await svc.run({
      capturedToolName: 't',
      capturedToolArgs: { x: 1 },
      expectedToolName: 't',
      expectedArgs: { x: 1 },
      rules: {
        fields: [
          {
            path: '$.x',
            presence: EvalPresenceENUM.REQUIRED,
            matcher: EvalMatcherENUM.EQUALS,
            expected: 1,
          },
        ],
        payloadJudge: {
          enabled: true,
          invokeWhen: EvalJudgeInvokeWhenENUM.ALWAYS,
        },
      },
    });
    expect(r.passed).toBe(false);
    expect(r.payloadJudgeVetoed).toBe(true);
    expect(r.payloadJudgeOverridden).toBeUndefined();
  });

  it('payload judge ANY_FIELD_FAIL does NOT run when all fields pass', async () => {
    let called = 0;
    const judge = () => {
      called++;
      return Promise.resolve({ equivalent: true, reasoning: '' });
    };
    const svc = new ValidationService(judge);
    await svc.run({
      capturedToolName: 't',
      capturedToolArgs: { x: 1 },
      expectedToolName: 't',
      expectedArgs: { x: 1 },
      rules: {
        fields: [
          {
            path: '$.x',
            presence: EvalPresenceENUM.REQUIRED,
            matcher: EvalMatcherENUM.EQUALS,
            expected: 1,
          },
        ],
        payloadJudge: {
          enabled: true,
          invokeWhen: EvalJudgeInvokeWhenENUM.ANY_FIELD_FAIL,
        },
      },
    });
    expect(called).toBe(0);
  });
});
