import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import * as http from 'node:http';
import { AppModule } from '../src/app.module.js';
import { evalDataSource } from '../src/data-source.js';
import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';

interface TestCaseBody {
  id: string;
  name: string;
  description: string | null;
  updatedBy: string | null;
  models: Array<{ provider: string; modelId: string }>;
}

interface ListBody {
  items: TestCaseBody[];
  nextCursor: string | null;
}

interface ErrorBody {
  message: string | string[];
}

describe('test-cases e2e', () => {
  let app: INestApplication;

  beforeAll(async () => {
    // DB safety is owned centrally by test/e2e-setup.ts (fail-closed assert on
    // DB_NAME), which runs before this file imports data-source.ts. Setting
    // DB_NAME here would be too late to matter anyway.
    if (!evalDataSource.isInitialized) await evalDataSource.initialize();
    // Build the schema via migrations, NOT synchronize(true). synchronize
    // derives DDL from entities and silently skips migrations, masking
    // ordering bugs (memory: "TypeORM synchronize masks migration ordering").
    await evalDataSource.dropDatabase();
    await evalDataSource.runMigrations();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    if (evalDataSource.isInitialized) await evalDataSource.destroy();
  });

  // Current test-case schema: prompt triplet + evalType + expectedJson + models.
  const sample = {
    name: 'e2e-1',
    description: 'map free-text email to invoice JSON',
    systemPrompt: 'You are a billing assistant. Output JSON.',
    userPrompt: 'Convert this email to invoice JSON.',
    inputData: 'Bill Acme Corp $2,400 for renewal due May 31.',
    evalType: EvalTypeENUM.JSON_EXACT,
    expectedJson: { customer_name: 'Acme Corp', amount_usd: 2400 },
    models: [
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-4-6' },
    ],
    tags: ['billing'],
    enabled: true,
  };

  it('GET /health returns ok', async () => {
    const res = await request(app.getHttpServer() as http.Server)
      .get('/health')
      .expect(200);
    const body = res.body as { status: string; service: string };
    expect(body.status).toBe('ok');
    expect(body.service).toBe('eval-svc');
  });

  it('full CRUD lifecycle', async () => {
    const created = await request(app.getHttpServer() as http.Server)
      .post('/test-cases')
      .set('X-User-Id', 'e2e-user')
      .send(sample)
      .expect(201);
    const createdBody = created.body as TestCaseBody;
    expect(createdBody.id).toMatch(/^[0-9a-f-]{36}$/);
    const id = createdBody.id;

    const fetched = await request(app.getHttpServer() as http.Server)
      .get(`/test-cases/${id}`)
      .expect(200);
    const fetchedBody = fetched.body as TestCaseBody;
    expect(fetchedBody.name).toBe('e2e-1');
    expect(fetchedBody.models).toHaveLength(1);

    const updated = await request(app.getHttpServer() as http.Server)
      .patch(`/test-cases/${id}`)
      .set('X-User-Id', 'e2e-user-2')
      .send({ description: 'updated' })
      .expect(200);
    const updatedBody = updated.body as TestCaseBody;
    expect(updatedBody.description).toBe('updated');
    expect(updatedBody.updatedBy).toBe('e2e-user-2');

    const listed = await request(app.getHttpServer() as http.Server)
      .get('/test-cases')
      .expect(200);
    const listedBody = listed.body as ListBody;
    // Assert THIS test's row is present rather than a brittle length floor that
    // would mask cross-test row leakage.
    expect(listedBody.items.some((i) => i.id === id)).toBe(true);

    const cloned = await request(app.getHttpServer() as http.Server)
      .post(`/test-cases/${id}/clone`)
      .set('X-User-Id', 'e2e-user')
      .send({ name: 'e2e-1-clone' })
      .expect(201);
    const clonedBody = cloned.body as TestCaseBody;
    expect(clonedBody.id).not.toBe(id);
    expect(clonedBody.name).toBe('e2e-1-clone');

    // Clean up the clone so it doesn't leak into sibling tests' list views.
    await request(app.getHttpServer() as http.Server)
      .delete(`/test-cases/${clonedBody.id}`)
      .expect(204);

    await request(app.getHttpServer() as http.Server)
      .delete(`/test-cases/${id}`)
      .expect(204);
    await request(app.getHttpServer() as http.Server)
      .get(`/test-cases/${id}`)
      .expect(404);
  });

  it('rejects invalid create payload via class-validator', async () => {
    const res = await request(app.getHttpServer() as http.Server)
      .post('/test-cases')
      .send({ name: '', evalType: 'BOGUS' })
      .expect(400);
    const body = res.body as ErrorBody;
    expect(body.message).toBeDefined();
  });

  it('rejects empty / whitespace / non-string clone name (H16)', async () => {
    // Seed a source case to clone from.
    const created = await request(app.getHttpServer() as http.Server)
      .post('/test-cases')
      .set('X-User-Id', 'e2e-user')
      .send({ ...sample, name: 'clone-source-h16' })
      .expect(201);
    const id = (created.body as TestCaseBody).id;

    try {
      // Empty name → 400 (was silently persisted before CloneTestCaseDTO).
      await request(app.getHttpServer() as http.Server)
        .post(`/test-cases/${id}/clone`)
        .send({ name: '' })
        .expect(400);
      // Whitespace-only name → 400 (@IsNotEmpty trims).
      await request(app.getHttpServer() as http.Server)
        .post(`/test-cases/${id}/clone`)
        .send({ name: '   ' })
        .expect(400);
      // Non-string name → 400 (was a 500 from the inline `{name: string}`).
      await request(app.getHttpServer() as http.Server)
        .post(`/test-cases/${id}/clone`)
        .send({ name: 123 })
        .expect(400);
      // Missing body → 400.
      await request(app.getHttpServer() as http.Server)
        .post(`/test-cases/${id}/clone`)
        .send({})
        .expect(400);
    } finally {
      await request(app.getHttpServer() as http.Server)
        .delete(`/test-cases/${id}`)
        .expect(204);
    }
  });

  it('rejects when invariants violated (RUBRIC must have null expectedJson)', async () => {
    const bad = {
      ...sample,
      name: 'rubric-mismatch',
      evalType: EvalTypeENUM.RUBRIC,
      expectedJson: { x: 1 },
      evalPrompt: 'judge it',
    };
    await request(app.getHttpServer() as http.Server)
      .post('/test-cases')
      .set('X-User-Id', 'e2e-user')
      .send(bad)
      .expect(400);
  });

  it('creates a TEXT_CLOSE test case with a gold expectedText (H15)', async () => {
    const textClose = {
      name: 'text-close-happy',
      description: 'extract a name and judge against a gold reference',
      systemPrompt: 'Output only the name as "Last, First".',
      userPrompt: 'Extract the name.',
      inputData: 'Contact Jane Smith.',
      evalType: EvalTypeENUM.TEXT_CLOSE,
      expectedText: 'Smith, Jane',
      models: [
        { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-4-6' },
      ],
      tags: ['text-close'],
      enabled: true,
    };
    const created = await request(app.getHttpServer() as http.Server)
      .post('/test-cases')
      .set('X-User-Id', 'e2e-user')
      .send(textClose)
      .expect(201);
    const body = created.body as TestCaseBody & {
      evalType: string;
      expectedText: string | null;
      expectedJson: unknown;
    };
    expect(body.evalType).toBe(EvalTypeENUM.TEXT_CLOSE);
    expect(body.expectedText).toBe('Smith, Jane');
    expect(body.expectedJson).toBeNull();

    // Clean up so it doesn't leak into sibling list assertions.
    await request(app.getHttpServer() as http.Server)
      .delete(`/test-cases/${body.id}`)
      .expect(204);
  });

  it('rejects a TEXT_CLOSE test case missing expectedText (H15)', async () => {
    const bad = {
      name: 'text-close-missing-gold',
      systemPrompt: 'Output a name.',
      userPrompt: 'Extract the name.',
      inputData: 'Contact Jane Smith.',
      evalType: EvalTypeENUM.TEXT_CLOSE,
      models: [
        { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-4-6' },
      ],
    };
    await request(app.getHttpServer() as http.Server)
      .post('/test-cases')
      .set('X-User-Id', 'e2e-user')
      .send(bad)
      .expect(400);
  });
});
