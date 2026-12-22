import { MigrationInterface, QueryRunner } from 'typeorm';

interface ModelRef {
  provider: string;
  modelId: string;
}

const CURRENT = new Set([
  'claude-fable-5-2',
  'claude-opus-5-6',
  'claude-sonnet-5-6',
  'claude-haiku-5-5',
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6.1-terra',
  'gpt-6-luna',
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-helium',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
]);

/** First match wins; the replacement is the current model of the same class. */
const REPLACEMENTS: Record<string, Array<[RegExp, string]>> = {
  ANTHROPIC: [
    [/^claude-.*fable/, 'claude-fable-5-2'],
    [/^claude-.*opus/, 'claude-opus-5-6'],
    [/^claude-.*sonnet/, 'claude-sonnet-5-6'],
    [/^claude-.*haiku/, 'claude-haiku-5-5'],
  ],
  OPENAI: [
    [/^(gpt-|o\d).*(mini|nano|luna)|^gpt-3\.5/, 'gpt-6-luna'],
    [/^gpt-.*astra/, 'gpt-6.3-astra'],
    [/^gpt-.*sol/, 'gpt-6.2-sol'],
    [/^(gpt-|o\d)/, 'gpt-6.1-terra'],
  ],
  GEMINI: [
    [/^gemini-[12]\..*pro/, 'gemini-3.8-flash'],
    [/^gemini-([12]\.|.*lite)/, 'gemini-3.5-flash-lite'],
    [/^gemini-3/, 'gemini-3.8-flash'],
  ],
};

/** The id to store from now on; a current, Ollama or unrecognised id is kept. */
export function currentModelFor(provider: string, modelId: string): string {
  if (CURRENT.has(modelId)) return modelId;
  const match = REPLACEMENTS[provider]?.find(([old]) => old.test(modelId));
  return match?.[1] ?? modelId;
}

/**
 * Moves the judge model and every test case off models that are no longer
 * offered. Without a price the cost ceiling refuses a run, so a test case that
 * kept an old model could not be run again.
 *
 * `runs` and `run_cells` keep the model each past run used.
 */
export class CurrentModels1779910000000 implements MigrationInterface {
  name = 'CurrentModels1779910000000';

  public async up(qr: QueryRunner): Promise<void> {
    const settings = (await qr.query(
      `SELECT id, "judgeModelProvider", "judgeModelId" FROM eval_settings`,
    )) as Array<{
      id: string;
      judgeModelProvider: string;
      judgeModelId: string;
    }>;
    for (const row of settings) {
      const next = currentModelFor(row.judgeModelProvider, row.judgeModelId);
      if (next === row.judgeModelId) continue;
      await qr.query(`UPDATE eval_settings SET "judgeModelId"=$1 WHERE id=$2`, [
        next,
        row.id,
      ]);
    }

    const testCases = (await qr.query(
      `SELECT id, models FROM test_cases`,
    )) as Array<{ id: string; models: ModelRef[] }>;
    for (const row of testCases) {
      const seen = new Set<string>();
      // Two old models can share a replacement, and a run allows each model once.
      const next = row.models
        .map((m) => ({ ...m, modelId: currentModelFor(m.provider, m.modelId) }))
        .filter((m) => {
          const key = `${m.provider}/${m.modelId}`;
          return !seen.has(key) && seen.add(key);
        });
      if (JSON.stringify(next) === JSON.stringify(row.models)) continue;
      await qr.query(`UPDATE test_cases SET models=$1::jsonb WHERE id=$2`, [
        JSON.stringify(next),
        row.id,
      ]);
    }
  }

  public async down(): Promise<void> {
    // DOWN IS A NO-OP: several old models map to one replacement, so the
    // original ids cannot be restored.
  }
}
