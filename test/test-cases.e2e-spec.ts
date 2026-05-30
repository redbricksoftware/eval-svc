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
    process.env.NODE_ENV = 'test';
    process.env.DB_NAME = 'kineticflux_eval_test';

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
    expect(listedBody.items.length).toBeGreaterThanOrEqual(1);

    const cloned = await request(app.getHttpServer() as http.Server)
      .post(`/test-cases/${id}/clone`)
      .set('X-User-Id', 'e2e-user')
      .send({ name: 'e2e-1-clone' })
      .expect(201);
    const clonedBody = cloned.body as TestCaseBody;
    expect(clonedBody.id).not.toBe(id);
    expect(clonedBody.name).toBe('e2e-1-clone');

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

  it('rejects when invariants violated (AGENT must have null expectedJson)', async () => {
    const bad = {
      ...sample,
      name: 'agent-mismatch',
      evalType: EvalTypeENUM.AGENT,
      expectedJson: { x: 1 },
      evalPrompt: 'judge it',
    };
    await request(app.getHttpServer() as http.Server)
      .post('/test-cases')
      .set('X-User-Id', 'e2e-user')
      .send(bad)
      .expect(400);
  });
});
