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
import { evalDataSource } from '../src/data-source.js';
import { TestCaseEntity } from '../src/test-cases/entities/test-case.entity.js';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-type.enum';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';

const CANONICAL_TEST_CASE_ID = '019e507e-bc3b-7057-bfe7-3e5384d0a96a';
const TEXT_CLOSE_TEST_CASE_ID = '019e507e-bc3b-7057-bfe7-3e5384d0a96b';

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

// H15 — TEXT_CLOSE demo: judge a text output against a gold reference held in
// `expectedText` (not expectedJson). evalPrompt is optional extra criteria.
const textCloseTestCase: Partial<TestCaseEntity> = {
  id: TEXT_CLOSE_TEST_CASE_ID,
  name: 'smoke-test-text-close',
  description:
    'Canonical eval-svc dev TEXT_CLOSE fixture — extract a full name as "Last, First" and judge it against a gold reference. Re-seedable via `npm run seed:dev`.',
  systemPrompt: 'You extract names. Output only the name as "Last, First".',
  userPrompt: 'Extract the full name from the message.',
  inputData: 'Please contact Jane Smith about the renewal.',
  evalType: EvalTypeENUM.TEXT_CLOSE,
  expectedJson: null,
  expectedText: 'Smith, Jane',
  evalPrompt: null,
  models: [{ provider: EvalProviderENUM.OLLAMA, modelId: 'llama3.1:8b' }],
  fieldOverrides: null,
  tags: ['smoke', 'text-close'],
  enabled: true,
};

async function upsert(
  repo: ReturnType<typeof evalDataSource.getRepository<TestCaseEntity>>,
  fixture: Partial<TestCaseEntity>,
): Promise<void> {
  const existing = await repo.findOne({ where: { id: fixture.id } });
  const existed = existing !== null;
  const now = new Date();
  const entity = repo.create({
    ...fixture,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
  await repo.save(entity);
  console.log(
    `[seed] ${existed ? 'Updated' : 'Inserted'} test case ${fixture.id} (${fixture.name})`,
  );
}

async function main(): Promise<void> {
  if (!evalDataSource.isInitialized) {
    await evalDataSource.initialize();
  }
  const repo = evalDataSource.getRepository(TestCaseEntity);

  await upsert(repo, canonicalTestCase);
  await upsert(repo, textCloseTestCase);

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
