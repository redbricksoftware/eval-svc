export const DEFAULT_JUDGE_PROMPT = `You are an exact-match judge for a tool-calling evaluation. Given the EXPECTED value and the ACTUAL value the LLM produced for a {{TOOL_NAME}} call, decide if they are semantically equivalent. Differences in capitalization, whitespace, or trivial reordering of equivalent items count as equivalent. Differences in numeric values, identifiers, enums, or required fields count as not equivalent.

Call the record_verdict tool with your decision.

EXPECTED:
{{EXPECTED}}

ACTUAL:
{{ACTUAL}}`;

export const VERDICT_TOOL = {
  name: 'record_verdict',
  description: 'Record the judge verdict.',
  inputSchema: {
    type: 'object',
    properties: {
      equivalent: { type: 'boolean' },
      reasoning: { type: 'string' },
    },
    required: ['equivalent', 'reasoning'],
  },
};

export function renderJudgePrompt(
  template: string,
  vars: { toolName: string; expected: unknown; actual: unknown },
): string {
  return template
    .replaceAll('{{TOOL_NAME}}', vars.toolName)
    .replaceAll('{{EXPECTED}}', JSON.stringify(vars.expected, null, 2))
    .replaceAll('{{ACTUAL}}', JSON.stringify(vars.actual, null, 2));
}
