import type { QueryRunner } from 'typeorm';
import {
  CurrentModels1779910000000,
  currentModelFor,
} from './1779910000000-current-models.js';

describe('CurrentModels1779910000000', () => {
  it.each([
    ['ANTHROPIC', 'claude-opus-4-7', 'claude-opus-5-6'],
    ['ANTHROPIC', 'claude-sonnet-4-6', 'claude-sonnet-5-6'],
    ['ANTHROPIC', 'claude-haiku-4-5', 'claude-haiku-5-5'],
    ['ANTHROPIC', 'claude-3-5-sonnet-20241022', 'claude-sonnet-5-6'],
    ['ANTHROPIC', 'claude-fable-5-2', 'claude-fable-5-2'],
    ['OPENAI', 'gpt-4o', 'gpt-6.1-terra'],
    ['OPENAI', 'gpt-4-turbo', 'gpt-6.1-terra'],
    ['OPENAI', 'gpt-4o-mini', 'gpt-6-luna'],
    ['OPENAI', 'gpt-6.2-sol', 'gpt-6.2-sol'],
    ['GEMINI', 'gemini-1.5-pro', 'gemini-3.8-flash'],
    ['GEMINI', 'gemini-2.0-flash', 'gemini-3.5-flash-lite'],
    ['GEMINI', 'gemini-4-carbon', 'gemini-4-carbon'],
    ['OLLAMA', 'gpt-4o-lookalike', 'gpt-4o-lookalike'],
  ])('%s %s becomes %s', (provider, from, to) => {
    expect(currentModelFor(provider, from)).toBe(to);
  });

  it('moves settings and test cases, merges duplicates, and leaves runs alone', async () => {
    const opus = { provider: 'ANTHROPIC', modelId: 'claude-opus-5-6' };
    const query = jest.fn((sql: string, _params?: unknown[]) => {
      if (sql.includes('FROM eval_settings')) {
        return Promise.resolve([
          {
            id: 's',
            judgeModelProvider: 'ANTHROPIC',
            judgeModelId: 'claude-sonnet-4-6',
          },
        ]);
      }
      if (sql.includes('FROM test_cases')) {
        return Promise.resolve([
          {
            id: 'old',
            models: [
              { provider: 'ANTHROPIC', modelId: 'claude-opus-4-7' },
              { provider: 'ANTHROPIC', modelId: 'claude-opus-4-6' },
            ],
          },
          { id: 'current', models: [opus] },
        ]);
      }
      return Promise.resolve([]);
    });

    await new CurrentModels1779910000000().up({
      query,
    } as unknown as QueryRunner);

    const updates = query.mock.calls.filter(([sql]) => sql.includes('UPDATE'));
    expect(updates).toEqual([
      [
        expect.stringContaining('UPDATE eval_settings'),
        ['claude-sonnet-5-6', 's'],
      ],
      [
        expect.stringContaining('UPDATE test_cases'),
        [JSON.stringify([opus]), 'old'],
      ],
    ]);
    expect(
      query.mock.calls.some(([sql]) => /\bruns\b|run_cells/.test(sql)),
    ).toBe(false);
  });
});
