/**
 * Idempotent dev-only fixture seeder for kineticflux_eval.
 *
 * Restores the canonical demo test case after a DB wipe so the eval-admin
 * smoke flow has something to run against. Safe to invoke repeatedly: rows
 * are upserted by primary key.
 *
 * Run: `npm run seed:dev` from eval-svc/.
 */
import 'reflect-metadata';
import { evalDataSource } from '../src/data-source';
import { TestCaseEntity } from '../src/test-cases/entities/test-case.entity';
import { EvalTypeENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-type.enum';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';

const CANONICAL_TEST_CASE_ID = '019e507e-bc3b-7057-bfe7-3e5384d0a96a';

const canonicalTestCase: Partial<TestCaseEntity> = {
  id: CANONICAL_TEST_CASE_ID,
  name: 'smoke-test-soft-close',
  description:
    'Canonical eval-svc dev smoke fixture — Acme Corp invoice mapping with judge-backed close-match validation. Re-seedable via `npm run seed:dev`.',
  systemPrompt: 'You are a billing assistant. Output JSON.',
  userPrompt: 'Convert this email to invoice JSON.',
  inputData: 'Hey, bill Acme Corp $2,400 for renewal due May 31.',
  evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
  expectedJson: {
    customer_name: 'Acme Corp',
    amount_usd: 2400,
    due_date: 'May 31',
  },
  evalPrompt:
    'Compare the EXPECTED JSON to the ACTUAL JSON for semantic equivalence. ' +
    'Minor formatting differences are equivalent: whitespace, indentation, key capitalization, ' +
    'and date normalization (e.g. "May 31" vs "2026-05-31" vs "05/31") all count as ' +
    'equivalent when they refer to the same date. Call the record_verdict tool with your ' +
    'decision.\n\nEXPECTED:\n{{EXPECTED}}\n\nACTUAL:\n{{ACTUAL}}',
  models: [
    { provider: EvalProviderENUM.OLLAMA, modelId: 'llama3.1:8b' },
    { provider: EvalProviderENUM.OLLAMA, modelId: 'gemma4:latest' },
  ],
  fieldOverrides: null,
  tags: ['smoke', 'billing'],
  enabled: true,
};

async function main(): Promise<void> {
  if (!evalDataSource.isInitialized) {
    await evalDataSource.initialize();
  }
  const repo = evalDataSource.getRepository(TestCaseEntity);

  const existing = await repo.findOne({
    where: { id: CANONICAL_TEST_CASE_ID },
  });
  const existed = existing !== null;
  const now = new Date();

  const entity = repo.create({
    ...canonicalTestCase,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
  await repo.save(entity);

  console.log(
    `[seed] ${existed ? 'Updated' : 'Inserted'} test case ${CANONICAL_TEST_CASE_ID} (${canonicalTestCase.name})`,
  );

  const total = await repo.count();
  console.log(`[seed] test_cases row count: ${total}`);
}

main()
  .then(async () => {
    if (evalDataSource.isInitialized) {
      await evalDataSource.destroy();
    }
    process.exit(0);
  })
  .catch(async (err) => {
    console.error('[seed] Failed:', err);
    if (evalDataSource.isInitialized) {
      await evalDataSource.destroy();
    }
    process.exit(1);
  });
