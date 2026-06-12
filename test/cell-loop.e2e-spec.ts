import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'node:http';
import { AppModule } from '../src/app.module.js';
import { CellLoop } from '../src/llmMcpClient/cellLoop.js';
import { MockLLMDriver } from '../src/llmMcpClient/drivers/mock.driver.js';
import { McpServerService } from '../src/llmMcpClient/mcpServer/mcp-server.service.js';
import { McpSessionRegistry } from '../src/llmMcpClient/mcpServer/mcp-session.registry.js';
import { DriverError } from '../src/llmMcpClient/errors.js';
import { evalDataSource } from '../src/data-source.js';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-cell-status.enum';

describe('CellLoop end-to-end', () => {
  let app: INestApplication;
  let baseUrl: string;
  let registry: McpSessionRegistry;
  let mcp: McpServerService;

  beforeAll(async () => {
    // eval-svc-06-F3: build this suite's own schema before AppModule boots
    // (StartupReconciler queries run_cells; the settings seeder queries
    // eval_settings). Previously this suite relied on the alphabetically-earlier
    // app.e2e having built the schema and left it in place, so `jest cell-loop.e2e`
    // in isolation failed AppModule boot with "relation eval_settings does not
    // exist". Now it is self-contained and order-independent.
    const dbName = (evalDataSource.options as { database?: string }).database;
    if (dbName !== 'kineticflux_eval_test') {
      throw new Error(
        `Refusing to run cell-loop e2e against database "${dbName}". Expected ` +
          `"kineticflux_eval_test" (set NODE_ENV=test before jest imports data-source.ts).`,
      );
    }
    if (!evalDataSource.isInitialized) await evalDataSource.initialize();
    await evalDataSource.dropDatabase();
    await evalDataSource.runMigrations();
    await evalDataSource.destroy();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.listen(0);
    const server = app.getHttpServer() as http.Server;
    const addr = server.address();
    if (typeof addr === 'string' || !addr) throw new Error('no address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    registry = app.get(McpSessionRegistry);
    mcp = app.get(McpServerService);
  });

  afterAll(async () => {
    await app.close();
  });

  it('happy path: MockLLMDriver returns a tool call → server captures → cell DTO populated', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC).queueResponse({
      toolCalls: [
        {
          name: 'create_invoice',
          args: { customer_name: 'Acme', amount_usd: 100 },
        },
      ],
      tokens: { in: 50, out: 25 },
      latencyMs: 5,
    });

    const loop = new CellLoop(registry, mcp);
    const cell = await loop.execute(
      {
        testCaseId: 'tc-1',
        testCaseSnapshot: { name: 'snap' },
        inputs: { foo: 'bar' },
        systemPrompt: 'sys',
        userPrompt: 'user',
        tools: [
          {
            name: 'create_invoice',
            description: 'd',
            inputSchema: { type: 'object' },
          },
        ],
      },
      { driver, modelId: 'mock-1', mcpBaseUrl: baseUrl },
    );

    expect(cell.capturedToolName).toBe('create_invoice');
    expect(cell.capturedToolArgs).toEqual({
      customer_name: 'Acme',
      amount_usd: 100,
    });
    expect(cell.tokensIn).toBe(50);
    expect(cell.errorCode).toBeNull();
    expect(cell.status).toBe(EvalRunCellStatusENUM.RUNNING); // cellLoop leaves status as RUNNING on the happy path; DryRunService (Task 31) sets terminal PASSED/FAILED based on validation
  });

  it('NO_TOOL_CALL: driver returns empty toolCalls → errorCode set, capture null', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC).queueResponse({
      toolCalls: [],
      tokens: { in: 10, out: 5 },
    });
    const loop = new CellLoop(registry, mcp);
    const cell = await loop.execute(
      {
        testCaseId: 'tc-2',
        testCaseSnapshot: {},
        inputs: {},
        systemPrompt: '',
        userPrompt: '',
        tools: [{ name: 't', description: 'd', inputSchema: {} }],
      },
      { driver, modelId: 'mock-1', mcpBaseUrl: baseUrl },
    );
    expect(cell.errorCode).toBe('NO_TOOL_CALL');
    expect(cell.capturedToolName).toBeNull();
    expect(cell.status).toBe(EvalRunCellStatusENUM.FAILED);
  });

  it('PROVIDER_5XX: driver throws DriverError → errorCode set, status ERRORED', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueError(new DriverError('PROVIDER_5XX', 'simulated'));
    const loop = new CellLoop(registry, mcp);
    const cell = await loop.execute(
      {
        testCaseId: 'tc-3',
        testCaseSnapshot: {},
        inputs: {},
        systemPrompt: '',
        userPrompt: '',
        tools: [],
      },
      { driver, modelId: 'mock-1', mcpBaseUrl: baseUrl },
    );
    expect(cell.errorCode).toBe('PROVIDER_5XX');
    expect(cell.status).toBe(EvalRunCellStatusENUM.ERRORED);
  });
});
