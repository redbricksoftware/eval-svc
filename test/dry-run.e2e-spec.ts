import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'node:http';
import * as bodyParser from 'body-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { evalDataSource } from '../src/data-source';
import { DriverRegistry } from '../src/llmMcpClient/drivers';
import { MockLLMDriver } from '../src/llmMcpClient/drivers/mock.driver';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { DRIVER_REGISTRY_TOKEN } from '../src/judge/judge.module';

interface CreatedTestCase {
  id: string;
}

interface DryRunResponseBody {
  status: string;
  runId: string | null;
  testCaseId: string;
  validationDetail: { passed: boolean } | null;
  tokensIn: number;
  costUsd: number | null;
}

interface ErrorResponseBody {
  code?: string;
  message?: { code?: string } | string;
}

describe('dry-run e2e', () => {
  let app: INestApplication<App>;
  let mockDriver: MockLLMDriver;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_NAME = 'kineticflux_eval_test';
    process.env.EVAL_DRY_RUN_MAX_USD = '1';

    if (!evalDataSource.isInitialized) await evalDataSource.initialize();
    await evalDataSource.synchronize(true);

    // Single shared mock driver. Both the symbol-token and the class-token
    // overrides register the SAME instance so anything that queues responses
    // to it sees them at invocation time, regardless of which provider Nest
    // resolves through.
    mockDriver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    const buildRegistry = () => {
      const r = new DriverRegistry();
      r.register(EvalProviderENUM.ANTHROPIC, mockDriver);
      return r;
    };

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DRIVER_REGISTRY_TOKEN)
      .useFactory({ factory: buildRegistry })
      .overrideProvider(DriverRegistry)
      .useFactory({ factory: buildRegistry })
      .compile();

    app = moduleRef.createNestApplication({ bodyParser: false });
    // Bump JSON body limit so the ESTIMATE_TOO_HIGH test can POST a ~10MB
    // input without tripping express's default 100KB cap.
    app.use(bodyParser.json({ limit: '20mb' }));
    app.use(bodyParser.urlencoded({ limit: '20mb', extended: true }));
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.listen(0);

    // Inject the bound port back into PORT so CellLoop's default
    // `mcpBaseUrl = http://localhost:${process.env.PORT ?? '3002'}` routes
    // back to the in-test listener instead of a stale dev server.
    const server = app.getHttpServer() as http.Server;
    const addr = server.address();
    if (typeof addr === 'string' || !addr) throw new Error('no address');
    process.env.PORT = String(addr.port);
  });

  afterAll(async () => {
    await app.close();
    if (evalDataSource.isInitialized) await evalDataSource.destroy();
  });

  beforeEach(() => {
    mockDriver?.reset();
  });

  const fixture = (name: string) => ({
    name,
    inputType: 'JSON',
    inputs: { ask: 'do it' } as Record<string, unknown>,
    expectedToolName: 'create_invoice',
    expectedArgs: { customer_name: 'Acme' },
    validationRules: {
      fields: [
        {
          path: '$.customer_name',
          presence: 'REQUIRED',
          matcher: 'EQUALS',
          expected: 'Acme',
        },
      ],
    },
    tools: [
      {
        name: 'create_invoice',
        description: 'd',
        inputSchema: { type: 'object' },
      },
    ],
  });

  it('PASSED dry-run returns inline cell DTO', async () => {
    const created = await request(app.getHttpServer())
      .post('/test-cases')
      .set('X-User-Id', 'e2e')
      .send(fixture('dryrun-pass'))
      .expect(201);
    const createdBody = created.body as CreatedTestCase;

    mockDriver.queueResponse({
      toolCalls: [{ name: 'create_invoice', args: { customer_name: 'Acme' } }],
      tokens: { in: 80, out: 20 },
    });

    const r = await request(app.getHttpServer())
      .post(`/test-cases/${createdBody.id}/dry-run`)
      .send({ provider: 'ANTHROPIC', modelId: 'claude-sonnet-4-6' })
      .expect(201);
    const body = r.body as DryRunResponseBody;

    expect(body.status).toBe('PASSED');
    expect(body.runId).toBeNull();
    expect(body.testCaseId).toBe(createdBody.id);
    expect(body.validationDetail?.passed).toBe(true);
    expect(body.tokensIn).toBe(80);
    expect(body.costUsd ?? 0).toBeGreaterThan(0);
  });

  it('FAILED dry-run when validation fails', async () => {
    const created = await request(app.getHttpServer())
      .post('/test-cases')
      .set('X-User-Id', 'e2e')
      .send(fixture('dryrun-fail'))
      .expect(201);
    const createdBody = created.body as CreatedTestCase;

    mockDriver.queueResponse({
      toolCalls: [{ name: 'create_invoice', args: { customer_name: 'WRONG' } }],
      tokens: { in: 50, out: 25 },
    });

    const r = await request(app.getHttpServer())
      .post(`/test-cases/${createdBody.id}/dry-run`)
      .send({ provider: 'ANTHROPIC', modelId: 'claude-sonnet-4-6' })
      .expect(201);
    const body = r.body as DryRunResponseBody;

    expect(body.status).toBe('FAILED');
    expect(body.validationDetail?.passed).toBe(false);
  });

  it('400 ESTIMATE_TOO_HIGH when estimated cost exceeds EVAL_DRY_RUN_MAX_USD', async () => {
    const f = fixture('dryrun-cost-cap');
    f.inputs = { ask: 'x'.repeat(10_000_000) };
    const created = await request(app.getHttpServer())
      .post('/test-cases')
      .set('X-User-Id', 'e2e')
      .send(f)
      .expect(201);
    const createdBody = created.body as CreatedTestCase;

    mockDriver.queueResponse({
      toolCalls: [{ name: 'create_invoice', args: { customer_name: 'Acme' } }],
    });

    const r = await request(app.getHttpServer())
      .post(`/test-cases/${createdBody.id}/dry-run`)
      .send({ provider: 'ANTHROPIC', modelId: 'claude-opus-4-7' })
      .expect(400);
    const body = r.body as ErrorResponseBody;
    const code =
      body.code ??
      (typeof body.message === 'object' ? body.message?.code : undefined);
    expect(code).toBe('ESTIMATE_TOO_HIGH');
  });

  it('400 from class-validator on invalid payload', async () => {
    const created = await request(app.getHttpServer())
      .post('/test-cases')
      .set('X-User-Id', 'e2e')
      .send(fixture('dryrun-validate'))
      .expect(201);
    const createdBody = created.body as CreatedTestCase;

    await request(app.getHttpServer())
      .post(`/test-cases/${createdBody.id}/dry-run`)
      .send({ provider: 'NOT_A_PROVIDER', modelId: 'm' })
      .expect(400);
  });
});
