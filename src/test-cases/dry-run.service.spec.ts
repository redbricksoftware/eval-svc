import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'node:http';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EvalTestCase } from '@kineticflux/shared-dto/dist/eval/eval-test-case.entity';
import { EvalTestCaseTool } from '@kineticflux/shared-dto/dist/eval/eval-test-case-tool.entity';
import { EvalInputTypeENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-input-type.enum';
import { EvalMatcherENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-matcher.enum';
import { EvalPresenceENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-presence.enum';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-cell-status.enum';
import { evalDataSource } from '../data-source';
import { TestCasesService } from './test-cases.service';
import { DryRunService } from './dry-run.service';
import { DriverRegistry } from '../llmMcpClient/drivers';
import { MockLLMDriver } from '../llmMcpClient/drivers/mock.driver';
import { McpServerModule } from '../llmMcpClient/mcpServer/mcp-server.module';
import { McpServerService } from '../llmMcpClient/mcpServer/mcp-server.service';
import { McpSessionRegistry } from '../llmMcpClient/mcpServer/mcp-session.registry';
import { CellLoop } from '../llmMcpClient/cellLoop';
import { ValidationService } from '../validation/validation.service';
import { LocalCostCalculator } from '../costCalculator/local-cost-calculator';
import {
  DryRunCostGuard,
  DryRunCostGuardError,
} from '../costCalculator/dry-run-cost-guard';

const noJudge = async () => ({ equivalent: false, reasoning: 'noop' });

describe('DryRunService (integration)', () => {
  let app: INestApplication;
  let service: DryRunService;
  let testCases: TestCasesService;
  let mockDriver: MockLLMDriver;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_NAME = 'kineticflux_eval_test';
    if (!evalDataSource.isInitialized) await evalDataSource.initialize();
    await evalDataSource.synchronize(true);

    const moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          ...evalDataSource.options,
          autoLoadEntities: true,
        }),
        TypeOrmModule.forFeature([EvalTestCase, EvalTestCaseTool]),
        McpServerModule,
      ],
      providers: [
        TestCasesService,
        DryRunService,
        LocalCostCalculator,
        {
          provide: ValidationService,
          useValue: new ValidationService(noJudge),
        },
        {
          provide: DryRunCostGuard,
          useFactory: (c: LocalCostCalculator) => new DryRunCostGuard(c, 1.0),
          inject: [LocalCostCalculator],
        },
        {
          provide: CellLoop,
          inject: [McpSessionRegistry, McpServerService],
          useFactory: (r: McpSessionRegistry, m: McpServerService) =>
            new CellLoop(r, m),
        },
        {
          provide: DriverRegistry,
          useFactory: () => {
            const r = new DriverRegistry();
            mockDriver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
            r.register(EvalProviderENUM.ANTHROPIC, mockDriver);
            return r;
          },
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.listen(0);
    const server = app.getHttpServer() as http.Server;
    const addr = server.address();
    if (typeof addr === 'string' || !addr) throw new Error('no address');
    // CellLoop reads PORT to build the loopback MCP URL
    process.env.PORT = String(addr.port);

    service = app.get(DryRunService);
    testCases = app.get(TestCasesService);
  });

  afterAll(async () => {
    await app?.close();
    if (evalDataSource.isInitialized) await evalDataSource.destroy();
  });

  beforeEach(async () => {
    mockDriver?.reset();
    await evalDataSource.query(
      'TRUNCATE TABLE test_case_tools, test_cases RESTART IDENTITY CASCADE',
    );
  });

  const baseFixture = () => ({
    name: 'dry-run-fixture',
    inputType: EvalInputTypeENUM.JSON,
    inputs: { ask: 'do it' },
    expectedToolName: 'create_invoice',
    expectedArgs: { customer_name: 'Acme' },
    validationRules: {
      fields: [
        {
          path: '$.customer_name',
          presence: EvalPresenceENUM.REQUIRED,
          matcher: EvalMatcherENUM.EQUALS,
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

  it('runs a dry-run end-to-end and returns a PASSED RunCellDTO', async () => {
    const created = await testCases.create(baseFixture(), 'user-1');
    mockDriver.queueResponse({
      toolCalls: [{ name: 'create_invoice', args: { customer_name: 'Acme' } }],
      tokens: { in: 100, out: 50 },
    });
    const cell = await service.run({
      testCaseId: created.id,
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-sonnet-4-6',
    });
    expect(cell.status).toBe(EvalRunCellStatusENUM.PASSED);
    expect(cell.runId).toBeNull();
    expect(cell.testCaseId).toBe(created.id);
    expect(cell.validationDetail.passed).toBe(true);
    expect(cell.tokensIn).toBe(100);
    expect(cell.costUsd).toBeGreaterThan(0);
  });

  it('returns FAILED status when validation fails', async () => {
    const created = await testCases.create(baseFixture(), 'user-1');
    mockDriver.queueResponse({
      toolCalls: [{ name: 'create_invoice', args: { customer_name: 'WRONG' } }],
      tokens: { in: 50, out: 25 },
    });
    const cell = await service.run({
      testCaseId: created.id,
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-sonnet-4-6',
    });
    expect(cell.status).toBe(EvalRunCellStatusENUM.FAILED);
    expect(cell.validationDetail.passed).toBe(false);
  });

  it('honors inputs override (test case inputs ignored when dto.inputs provided)', async () => {
    const created = await testCases.create(baseFixture(), 'user-1');
    mockDriver.queueResponse({
      toolCalls: [{ name: 'create_invoice', args: { customer_name: 'Acme' } }],
    });
    const cell = await service.run({
      testCaseId: created.id,
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-sonnet-4-6',
      inputs: { ask: 'OVERRIDE' },
    });
    expect(cell.inputsSent).toEqual({ ask: 'OVERRIDE' });
  });

  it('throws DryRunCostGuardError when estimated cost exceeds ceiling', async () => {
    const created = await testCases.create(baseFixture(), 'user-1');
    mockDriver.queueResponse({
      toolCalls: [{ name: 'create_invoice', args: { customer_name: 'Acme' } }],
    });
    const big = 'x'.repeat(10_000_000);
    await expect(
      service.run({
        testCaseId: created.id,
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-opus-4-7',
        inputs: { ask: big },
      }),
    ).rejects.toBeInstanceOf(DryRunCostGuardError);
  });

  it('throws NotFoundException when testCaseId is unknown', async () => {
    await expect(
      service.run({
        testCaseId: '00000000-0000-0000-0000-000000000000',
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-sonnet-4-6',
      }),
    ).rejects.toThrow(/not found/i);
  });
});
