import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { evalDataSource } from '../src/data-source';

describe('test-cases e2e', () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_NAME = 'kineticflux_eval_test';

    if (!evalDataSource.isInitialized) await evalDataSource.initialize();
    await evalDataSource.synchronize(true);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    if (evalDataSource.isInitialized) await evalDataSource.destroy();
  });

  const sample = {
    name: 'e2e-1',
    inputType: 'JSON',
    inputs: { foo: 'bar' },
    expectedToolName: 'do_thing',
    expectedArgs: { x: 1 },
    validationRules: { fields: [{ path: '$.x', presence: 'REQUIRED', matcher: 'EQUALS', expected: 1 }] },
    tools: [{ name: 'do_thing', description: 'desc', inputSchema: { type: 'object' } }],
  };

  it('GET /health returns ok', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.service).toBe('eval-svc');
  });

  it('full CRUD lifecycle', async () => {
    const created = await request(app.getHttpServer())
      .post('/test-cases')
      .set('X-User-Id', 'e2e-user')
      .send(sample)
      .expect(201);
    expect(created.body.id).toMatch(/^[0-9a-f-]{36}$/);
    const id = created.body.id;

    const fetched = await request(app.getHttpServer()).get(`/test-cases/${id}`).expect(200);
    expect(fetched.body.name).toBe('e2e-1');
    expect(fetched.body.tools).toHaveLength(1);

    const updated = await request(app.getHttpServer())
      .patch(`/test-cases/${id}`)
      .set('X-User-Id', 'e2e-user-2')
      .send({ description: 'updated' })
      .expect(200);
    expect(updated.body.description).toBe('updated');
    expect(updated.body.updatedBy).toBe('e2e-user-2');

    const listed = await request(app.getHttpServer()).get('/test-cases').expect(200);
    expect(listed.body.items.length).toBeGreaterThanOrEqual(1);

    const cloned = await request(app.getHttpServer())
      .post(`/test-cases/${id}/clone`)
      .set('X-User-Id', 'e2e-user')
      .send({ name: 'e2e-1-clone' })
      .expect(201);
    expect(cloned.body.id).not.toBe(id);
    expect(cloned.body.name).toBe('e2e-1-clone');

    await request(app.getHttpServer()).delete(`/test-cases/${id}`).expect(204);
    await request(app.getHttpServer()).get(`/test-cases/${id}`).expect(404);
  });

  it('rejects invalid create payload via class-validator', async () => {
    const res = await request(app.getHttpServer())
      .post('/test-cases')
      .send({ name: '', inputType: 'BOGUS' })
      .expect(400);
    expect(res.body.message).toBeDefined();
  });

  it('rejects when expectedToolName not in tools[]', async () => {
    const bad = { ...sample, name: 'mismatch', expectedToolName: 'other_tool' };
    await request(app.getHttpServer())
      .post('/test-cases')
      .set('X-User-Id', 'e2e-user')
      .send(bad)
      .expect(409);
  });
});
