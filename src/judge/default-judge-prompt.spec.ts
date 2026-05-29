import {
  DEFAULT_JUDGE_PROMPT,
  renderJudgePrompt,
} from './default-judge-prompt.js';

describe('renderJudgePrompt', () => {
  const vars = {
    toolName: 'create_invoice',
    expected: { amount_usd: 2400, customer_name: 'Acme Corp' },
    actual: { amount_usd: 2400, customer_name: 'Acme Corp' },
  };

  it('substitutes TOOL_NAME, EXPECTED, ACTUAL in the default template', () => {
    const out = renderJudgePrompt(DEFAULT_JUDGE_PROMPT, vars);
    expect(out).toContain('create_invoice');
    expect(out).toContain('"amount_usd": 2400');
    expect(out).toContain('"customer_name": "Acme Corp"');
    expect(out).not.toContain('{{TOOL_NAME}}');
    expect(out).not.toContain('{{EXPECTED}}');
    expect(out).not.toContain('{{ACTUAL}}');
  });

  it('appends EXPECTED block when override prompt omits the placeholder', () => {
    // Regression: an operator-authored eval prompt that talks about
    // "the EXPECTED JSON" in prose but doesn't include `{{EXPECTED}}`
    // used to make the judge see no data, which made it answer
    // "no ACTUAL or EXPECTED JSON was provided" and verdict failed.
    const override =
      'Compare semantic equivalence. Differences in date format are OK.';
    const out = renderJudgePrompt(override, vars);
    expect(out).toContain(override);
    expect(out).toMatch(/EXPECTED:\s*\{[\s\S]*"amount_usd": 2400/);
    expect(out).toMatch(/ACTUAL:\s*\{[\s\S]*"customer_name": "Acme Corp"/);
  });

  it('does not double-append when override already includes the placeholders', () => {
    const override =
      'Compare:\nEXPECTED:\n{{EXPECTED}}\n\nACTUAL:\n{{ACTUAL}}';
    const out = renderJudgePrompt(override, vars);
    // Each block exactly once.
    expect(out.match(/"amount_usd": 2400/g)).toHaveLength(2); // once per block
    expect(out.match(/EXPECTED:/g)).toHaveLength(1);
    expect(out.match(/ACTUAL:/g)).toHaveLength(1);
  });

  it('appends only the missing block when override has one placeholder but not the other', () => {
    const override = 'Compare these:\n{{EXPECTED}}';
    const out = renderJudgePrompt(override, vars);
    // EXPECTED appears once (substituted), ACTUAL appended.
    expect(out.match(/"amount_usd": 2400/g)).toHaveLength(2); // one in EXPECTED slot, one in appended ACTUAL
    expect(out).toMatch(/ACTUAL:\s*\{/);
  });
});
