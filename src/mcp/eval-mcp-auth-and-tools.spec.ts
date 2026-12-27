import 'reflect-metadata';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import {
  type ExecutionContext,
  type INestApplication,
  Module,
  UseGuards,
} from '@nestjs/common';
import { McpHttpService, McpModule, McpRegistry } from '@nestjs/mcp';
import { Test } from '@nestjs/testing';
import {
  EvalProviderENUM,
  EvalRunCellStatusENUM,
  EvalRunStatusENUM,
  EvalTypeENUM,
} from '@redbricksoftware/eval-svc-sdk/types';
import { AttachmentsService } from '../attachments/attachments.service.js';
import { CatalogService } from '../catalog/catalog.service.js';
import { RunCellsService } from '../run-cells/run-cells.service.js';
import { RunsService } from '../runs/runs.service.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import { SuitesService } from '../suites/suites.service.js';
import { TestCasesService } from '../test-cases/test-cases.service.js';
import { EvalMcpAuditInterceptor } from './eval-mcp-audit.interceptor.js';
import {
  EvalMcpAuthService,
  JWKS_JWT_VERIFIER,
  MCP_OAUTH_RESOURCE_TOKEN,
} from './eval-mcp-auth.service.js';
import { EvalMcpScopeGuard } from './eval-mcp-scope.guard.js';
import { EvalMcpModule, type EvalMcpModuleOptions } from './eval-mcp.module.js';
import { JwksJwtVerifier, type JwkWithKid } from './jwks-jwt.verifier.js';
import {
  EVAL_MCP_SCOPES,
  EVAL_TOOL_SCOPE_REGISTRY,
  MCP_AUTH_VALIDATOR,
  isPrincipalAuthorizedForScopes,
  type McpAuthValidator,
} from './mcp-auth.types.js';
import { EvalApiKeyService } from './services/eval-api-key.service.js';
import { EvalMcpTools } from './tools/eval-mcp.tools.js';

interface McpToolCallResult {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

interface JsonRpcResponse<T> {
  jsonrpc: string;
  id?: number | string | null;
  result?: T;
  error?: { code: number; message: string };
}

interface McpTestClient {
  listTools(): Promise<{ tools: Array<{ name: string }> }>;
  callTool(params: {
    name: string;
    arguments: Record<string, unknown>;
  }): Promise<McpToolCallResult>;
  close(): Promise<void>;
}

/**
 * In-memory MCP Streamable HTTP client exercising `McpHttpService.fetch(...)`
 * directly (the exact handler `@nestjs/mcp/testing`'s `connectMcpClient` wraps).
 * Avoids requiring the optional `@modelcontextprotocol/client` peer dependency.
 */
async function connectInMemoryMcpClient(
  app: INestApplication,
  opts: { token?: string; headers?: Record<string, string> } = {},
): Promise<McpTestClient> {
  await app.init();
  const http = app.get(McpHttpService, { strict: false });
  let nextId = 1;

  const baseHeaders: Record<string, string> = {
    host: 'localhost',
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...opts.headers,
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
  };

  async function rpc<T>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const id = nextId++;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const url = 'http://localhost/v1/mcp';
    const webReq = new Request(url, {
      method: 'POST',
      headers: baseHeaders,
      body,
    });
    const platformRequest = {
      method: 'POST',
      url: '/v1/mcp',
      headers: Object.fromEntries(webReq.headers),
    };
    const res = await http.fetch(webReq, { platformRequest });
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status}: ${await res.text()}`);
    }
    const text = await res.text();
    const contentType = res.headers.get('content-type') ?? '';
    let parsed: JsonRpcResponse<T>;
    if (contentType.includes('text/event-stream')) {
      const dataLine = text
        .split('\n')
        .find((line) => line.startsWith('data: '));
      if (!dataLine) {
        throw new Error(`No SSE data frame in response: ${text}`);
      }
      parsed = JSON.parse(
        dataLine.slice('data: '.length),
      ) as JsonRpcResponse<T>;
    } else {
      parsed = JSON.parse(text) as JsonRpcResponse<T>;
    }
    if (parsed.error) {
      throw new Error(
        `MCP JSON-RPC error ${parsed.error.code}: ${parsed.error.message}`,
      );
    }
    return parsed.result as T;
  }

  await rpc('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'eval-svc-mcp-test', version: '0.0.0' },
  });

  return {
    listTools: () => rpc<{ tools: Array<{ name: string }> }>('tools/list', {}),
    callTool: (params) => rpc<McpToolCallResult>('tools/call', params),
    close: () => Promise.resolve(),
  };
}

const TC_ID = '01900000-0000-7000-8000-000000000010';
const RUN_ID = '01900000-0000-7000-8000-000000000020';
const CELL_ID = '01900000-0000-7000-8000-000000000030';
const KEY_ID = '01900000-0000-7000-8000-000000000040';

function createMocks() {
  const testCases = {
    findAll: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
    findById: jest.fn().mockResolvedValue({
      id: TC_ID,
      name: 'Sample Case',
      models: [{ provider: EvalProviderENUM.OPENAI, modelId: 'gpt-4o-mini' }],
    }),
    create: jest
      .fn()
      .mockImplementation(
        (dto: Record<string, unknown>, userId: string | null) =>
          Promise.resolve({
            id: TC_ID,
            ...dto,
            createdBy: userId,
            updatedBy: userId,
          }),
      ),
    update: jest
      .fn()
      .mockImplementation(
        (id: string, patch: Record<string, unknown>, userId: string | null) =>
          Promise.resolve({ id, ...patch, updatedBy: userId }),
      ),
    clone: jest
      .fn()
      .mockImplementation((_id: string, name: string, userId: string | null) =>
        Promise.resolve({
          id: '01900000-0000-7000-8000-000000000011',
          name,
          createdBy: userId,
        }),
      ),
    delete: jest.fn().mockResolvedValue(undefined),
    rotateWebhookToken: jest.fn().mockResolvedValue({
      token: 'eval_wh_secret_123456',
      webhookPath: `/webhooks/test-cases/${TC_ID}/trigger`,
    }),
    revokeWebhookToken: jest.fn().mockResolvedValue(undefined),
  };

  const suites = {
    getSummary: jest.fn().mockResolvedValue({
      tag: 'smoke',
      testCaseCount: 1,
      latestRunCount: 1,
      models: [],
    }),
  };

  const runs = {
    createForTestCase: jest.fn().mockResolvedValue({ runId: RUN_ID }),
    getLatestForTestCases: jest.fn().mockResolvedValue([]),
    listForTestCase: jest
      .fn()
      .mockResolvedValue({ items: [], nextCursor: null }),
    getById: jest.fn().mockResolvedValue({
      id: RUN_ID,
      testCaseId: TC_ID,
      status: EvalRunStatusENUM.COMPLETED,
    }),
  };

  const runCells = {
    listForRun: jest.fn().mockResolvedValue({
      items: [
        {
          id: CELL_ID,
          runId: RUN_ID,
          status: EvalRunCellStatusENUM.PASSED,
          tokensIn: 50,
          tokensOut: 20,
          anthropicApiKey: 'sk-should-be-redacted-1234567890',
        },
      ],
    }),
    getById: jest.fn().mockResolvedValue({
      id: CELL_ID,
      runId: RUN_ID,
      status: EvalRunCellStatusENUM.PASSED,
      tokensIn: 50,
      tokensOut: 20,
    }),
    rerun: jest.fn().mockResolvedValue({
      id: CELL_ID,
      runId: RUN_ID,
      status: EvalRunCellStatusENUM.PENDING,
    }),
    addCellAndRun: jest.fn().mockResolvedValue({
      id: CELL_ID,
      runId: RUN_ID,
      status: EvalRunCellStatusENUM.PENDING,
    }),
  };

  const settings = {
    getDTO: jest.fn().mockResolvedValue({
      judgeModelProvider: EvalProviderENUM.ANTHROPIC,
      judgeModelId: 'claude-sonnet-4-20250514',
      ollamaBaseUrl: null,
      hasAnthropicKey: true,
      hasOpenaiKey: false,
      hasGeminiKey: false,
      updatedAt: new Date().toISOString(),
    }),
    update: jest.fn().mockResolvedValue({
      judgeModelProvider: EvalProviderENUM.ANTHROPIC,
      judgeModelId: 'claude-sonnet-4-20250514',
      ollamaBaseUrl: null,
      hasAnthropicKey: true,
      hasOpenaiKey: true,
      hasGeminiKey: false,
      updatedAt: new Date().toISOString(),
    }),
    testProvider: jest.fn().mockResolvedValue({
      provider: EvalProviderENUM.OPENAI,
      ok: true,
      latencyMs: 42,
      message: 'OK',
    }),
  };

  const catalog = {
    getCatalog: jest.fn().mockResolvedValue({ providers: [] }),
    refreshOllamaCache: jest.fn().mockResolvedValue(undefined),
  };

  const attachments = {
    uploadFromBase64: jest.fn().mockResolvedValue({
      id: '01900000-0000-7000-8000-000000000099',
      sha256: 'a'.repeat(64),
      mimeType: 'image/png',
      byteSize: 68,
      width: 1,
      height: 1,
      filename: 'dot.png',
    }),
    getById: jest.fn().mockResolvedValue({
      id: '01900000-0000-7000-8000-000000000099',
      sha256: 'a'.repeat(64),
      mimeType: 'image/png',
      byteSize: 68,
      width: 1,
      height: 1,
      filename: 'dot.png',
      data: Buffer.from('secret-raw-bytes'),
      createdAt: new Date('2026-12-25T12:00:00.000Z'),
    }),
  };

  const apiKeys = {
    list: jest.fn().mockResolvedValue([
      {
        id: KEY_ID,
        name: 'viewer-key',
        keyPrefix: 'eval_mcp_1234567890ab',
        role: 'viewer',
        scopes: ['eval:read'],
        lastUsedAt: null,
        revokedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]),
    issue: jest.fn().mockResolvedValue({
      id: KEY_ID,
      name: 'new-key',
      keyPrefix: 'eval_mcp_1234567890ab',
      role: 'operator',
      scopes: ['eval:read', 'eval:write'],
      plaintext: 'eval_mcp_1234567890ab_secretplaintext',
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
    revoke: jest.fn().mockResolvedValue({
      id: KEY_ID,
      revokedAt: new Date().toISOString(),
    }),
    verify: jest.fn((plaintext: string) => {
      if (plaintext === 'eval_mcp_viewer') {
        return Promise.resolve({
          id: 'k-viewer',
          name: 'viewer',
          keyPrefix: 'eval_mcp_viewer',
          role: 'viewer',
          scopes: ['eval:read'],
        });
      }
      if (plaintext === 'eval_mcp_operator') {
        return Promise.resolve({
          id: 'k-operator',
          name: 'operator',
          keyPrefix: 'eval_mcp_operator',
          role: 'operator',
          scopes: ['eval:read', 'eval:write'],
        });
      }
      if (plaintext === 'eval_mcp_admin') {
        return Promise.resolve({
          id: 'k-admin',
          name: 'admin',
          keyPrefix: 'eval_mcp_admin',
          role: 'admin',
          scopes: ['eval:read', 'eval:write', 'eval:admin'],
        });
      }
      return Promise.resolve(null);
    }),
  };

  return {
    testCases,
    suites,
    runs,
    runCells,
    settings,
    catalog,
    attachments,
    apiKeys,
  };
}

async function createTestApp(
  mocks: ReturnType<typeof createMocks>,
  opts: EvalMcpModuleOptions = {},
) {
  const useNativeOAuth = Boolean(opts.oauthIssuer && opts.oauthResource);

  @Module({
    providers: [
      EvalMcpAuthService,
      EvalMcpScopeGuard,
      EvalMcpAuditInterceptor,
      ...(opts.authValidator
        ? [{ provide: MCP_AUTH_VALIDATOR, useValue: opts.authValidator }]
        : []),
      ...(opts.jwtVerifier
        ? [{ provide: JWKS_JWT_VERIFIER, useValue: opts.jwtVerifier }]
        : []),
      ...(opts.oauthResource
        ? [{ provide: MCP_OAUTH_RESOURCE_TOKEN, useValue: opts.oauthResource }]
        : []),
      { provide: EvalApiKeyService, useValue: mocks.apiKeys },
    ],
    exports: [
      EvalMcpAuthService,
      EvalMcpScopeGuard,
      EvalMcpAuditInterceptor,
      EvalApiKeyService,
    ],
  })
  class TestAuthModule {}

  @Module({
    imports: [
      TestAuthModule,
      McpModule.forRootAsync({
        path: 'v1/mcp',
        imports: [TestAuthModule],
        inject: [EvalMcpAuthService],
        ...(useNativeOAuth
          ? {}
          : { decorators: [UseGuards(EvalMcpScopeGuard)] }),
        useFactory: (authService: EvalMcpAuthService) => ({
          name: 'eval-svc-admin',
          version: '1.0.0',
          filter: async (primitives, serving) => {
            const principal =
              await authService.resolvePrincipalForServing(serving);
            if (!principal) return { tools: [] };
            return {
              tools: primitives.tools.filter((t) =>
                isPrincipalAuthorizedForScopes(
                  principal,
                  EVAL_TOOL_SCOPE_REGISTRY.get(t.name),
                ),
              ),
            };
          },
          ...(useNativeOAuth && opts.oauthIssuer && opts.oauthResource
            ? {
                auth: {
                  verifier: authService,
                  resource: opts.oauthResource,
                  authorizationServers: [opts.oauthIssuer],
                  scopesSupported: [...EVAL_MCP_SCOPES],
                },
              }
            : {}),
        }),
      }),
    ],
    providers: [
      EvalMcpTools,
      { provide: TestCasesService, useValue: mocks.testCases },
      { provide: SuitesService, useValue: mocks.suites },
      { provide: RunsService, useValue: mocks.runs },
      { provide: RunCellsService, useValue: mocks.runCells },
      { provide: EvalSettingsService, useValue: mocks.settings },
      { provide: CatalogService, useValue: mocks.catalog },
      { provide: AttachmentsService, useValue: mocks.attachments },
    ],
  })
  class TestMcpAppModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [TestMcpAppModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  return app;
}

function parseToolJson(result: McpToolCallResult): Record<string, unknown> {
  const text = result.content?.find((c) => c.type === 'text')?.text ?? '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

describe('EvalMcpModule auth, scope registry & tools', () => {
  const origToken = process.env.EVAL_INTERNAL_TOKEN;
  const origMode = process.env.MCP_AUTH_MODE;
  const origRo = process.env.MCP_EVAL_READONLY;

  afterEach(() => {
    if (origToken === undefined) delete process.env.EVAL_INTERNAL_TOKEN;
    else process.env.EVAL_INTERNAL_TOKEN = origToken;
    if (origMode === undefined) delete process.env.MCP_AUTH_MODE;
    else process.env.MCP_AUTH_MODE = origMode;
    if (origRo === undefined) delete process.env.MCP_EVAL_READONLY;
    else process.env.MCP_EVAL_READONLY = origRo;
  });

  it('keeps EvalMcpModule.register export surface valid', () => {
    const dyn = EvalMcpModule.register({ enabled: false });
    expect(dyn.module).toBe(EvalMcpModule);
  });

  it('registers every McpRegistry tool in EVAL_TOOL_SCOPE_REGISTRY and enforces standalone RBAC', async () => {
    process.env.MCP_AUTH_MODE = 'standalone';
    process.env.EVAL_INTERNAL_TOKEN = 'internal-secret-token';
    delete process.env.MCP_EVAL_READONLY;

    const mocks = createMocks();
    const app = await createTestApp(mocks);

    const registry = app.get(McpRegistry);
    expect(registry.tools.length).toBe(27);
    for (const tool of registry.tools) {
      expect(EVAL_TOOL_SCOPE_REGISTRY.has(tool.name)).toBe(true);
    }

    // Viewer sees only eval:read tools and cannot invoke write/admin tools
    const viewer = await connectInMemoryMcpClient(app, {
      token: 'eval_mcp_viewer',
    });
    const viewerList = await viewer.listTools();
    const viewerNames = new Set(viewerList.tools.map((t) => t.name));
    expect(viewerNames.has('eval_svc_list_test_cases')).toBe(true);
    expect(viewerNames.has('eval_svc_create_test_case')).toBe(false);
    expect(viewerNames.has('eval_svc_update_settings')).toBe(false);

    // Unlisted/filtered write tool fails closed on call
    await expect(
      viewer.callTool({
        name: 'eval_svc_trigger_run',
        arguments: { testCaseId: TC_ID },
      }),
    ).rejects.toThrow();
    await viewer.close();

    // Operator sees read+write, not admin
    const operator = await connectInMemoryMcpClient(app, {
      token: 'eval_mcp_operator',
    });
    const opList = await operator.listTools();
    const opNames = new Set(opList.tools.map((t) => t.name));
    expect(opNames.has('eval_svc_trigger_run')).toBe(true);
    expect(opNames.has('eval_svc_rotate_webhook_token')).toBe(false);
    await operator.close();

    // Admin sees all 27 tools
    const admin = await connectInMemoryMcpClient(app, {
      token: 'eval_mcp_admin',
    });
    const adminList = await admin.listTools();
    expect(adminList.tools).toHaveLength(27);
    await admin.close();

    // EVAL_INTERNAL_TOKEN respects MCP_EVAL_READONLY=true
    process.env.MCP_EVAL_READONLY = 'true';
    const roInternal = await connectInMemoryMcpClient(app, {
      token: 'internal-secret-token',
    });
    const roList = await roInternal.listTools();
    expect(roList.tools.map((t) => t.name)).not.toContain(
      'eval_svc_delete_test_case',
    );
    expect(roList.tools.map((t) => t.name)).toContain('eval_svc_get_catalog');
    await roInternal.close();

    // Unauthenticated HTTP context fails closed with UnauthorizedException
    const scopeGuard = app.get(EvalMcpScopeGuard);
    await expect(
      scopeGuard.canActivate({
        getType: () => 'http',
        switchToHttp: () => ({
          getRequest: () => ({ headers: {}, url: '/v1/mcp', method: 'POST' }),
        }),
      } as unknown as ExecutionContext),
    ).rejects.toThrow('MCP authentication required');

    await app.close();
  });

  it('supports custom injected MCP_AUTH_VALIDATOR', async () => {
    process.env.MCP_AUTH_MODE = 'custom';
    const validator: McpAuthValidator = {
      validate: (req) => {
        if (req.headers?.['x-custom-actor'] === 'alice') {
          return {
            actorId: 'alice',
            authMode: 'custom',
            role: 'operator',
            scopes: new Set(['eval:read', 'eval:write']),
          };
        }
        return null;
      },
    };
    const mocks = createMocks();
    const app = await createTestApp(mocks, { authValidator: validator });

    const client = await connectInMemoryMcpClient(app, {
      headers: { 'x-custom-actor': 'alice' },
    });
    const res = await client.callTool({
      name: 'eval_svc_create_test_case',
      arguments: {
        name: 'Custom Auth Case',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        inputData: 'in',
        evalType: EvalTypeENUM.RUBRIC,
        models: [{ provider: EvalProviderENUM.OPENAI, modelId: 'gpt-4o-mini' }],
      },
    });
    expect(res.isError).toBeFalsy();
    expect(mocks.testCases.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Custom Auth Case' }),
      'alice',
    );
    await client.close();
    await app.close();
  });

  it('supports OAuth 2.1 JWKS verification and RFC 9728 metadata', async () => {
    process.env.MCP_AUTH_MODE = 'oauth';
    const issuer = 'https://idp.example.com';
    const resource = 'https://eval.example.com/v1/mcp';
    const ed = generateKeyPairSync('ed25519');
    const jwk: JwkWithKid = {
      ...ed.publicKey.export({ format: 'jwk' }),
      kid: 'ed-test',
      alg: 'EdDSA',
      use: 'sig',
    } as JwkWithKid;
    const jwtVerifier = new JwksJwtVerifier({
      issuer,
      resource,
      jwksFetcher: () => Promise.resolve({ keys: [jwk] }),
    });
    const now = Math.floor(Date.now() / 1000);
    const head = Buffer.from(
      JSON.stringify({ alg: 'EdDSA', kid: 'ed-test' }),
    ).toString('base64url');
    const body = Buffer.from(
      JSON.stringify({
        iss: issuer,
        aud: resource,
        sub: 'oauth-admin',
        scope: 'eval:read eval:write eval:admin',
        exp: now + 300,
      }),
    ).toString('base64url');
    const sig = cryptoSign(
      null,
      Buffer.from(`${head}.${body}`, 'utf8'),
      ed.privateKey,
    ).toString('base64url');
    const token = `${head}.${body}.${sig}`;

    const mocks = createMocks();
    const app = await createTestApp(mocks, {
      oauthIssuer: issuer,
      oauthResource: resource,
      jwtVerifier,
    });

    // Verify RFC 9728 protected resource metadata registered by McpHttpService
    const http = app.get<
      McpHttpService,
      {
        fetch: (req: Request) => Promise<Response>;
        auth?: {
          metadata: Record<string, unknown>;
          metadataPaths: string[];
        };
      }
    >(McpHttpService, { strict: false });
    expect(http.auth?.metadataPaths).toContain(
      '/.well-known/oauth-protected-resource/v1/mcp',
    );
    expect(http.auth?.metadataPaths).toContain(
      '/.well-known/oauth-protected-resource',
    );
    expect(http.auth?.metadata).toEqual(
      expect.objectContaining({
        resource,
        authorization_servers: [issuer],
        scopes_supported: [...EVAL_MCP_SCOPES],
      }),
    );

    // Unauthenticated request gets 401 with WWW-Authenticate challenge
    const unauthRes = await http.fetch(
      new Request('http://localhost/v1/mcp', {
        method: 'POST',
        headers: {
          host: 'localhost',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {},
        }),
      }),
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('www-authenticate')).toContain('Bearer');

    // Valid JWT connects and sees all 27 tools
    const client = await connectInMemoryMcpClient(app, { token });
    const list = await client.listTools();
    expect(list.tools).toHaveLength(27);
    await client.close();
    await app.close();
  });

  it('executes end-to-end mocked workflow with redaction and opt-in plaintext returns', async () => {
    process.env.MCP_AUTH_MODE = 'standalone';
    const mocks = createMocks();
    const app = await createTestApp(mocks);
    const admin = await connectInMemoryMcpClient(app, {
      token: 'eval_mcp_admin',
    });

    const created = await admin.callTool({
      name: 'eval_svc_create_test_case',
      arguments: {
        name: 'WF Case',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        inputData: 'in',
        evalType: EvalTypeENUM.RUBRIC,
        models: [{ provider: EvalProviderENUM.OPENAI, modelId: 'gpt-4o-mini' }],
      },
    });
    expect(created.isError).toBeFalsy();
    expect(parseToolJson(created).createdBy).toBe('apiKey:k-admin');

    const updated = await admin.callTool({
      name: 'eval_svc_update_test_case',
      arguments: { id: TC_ID, name: 'WF Case v2' },
    });
    expect(updated.isError).toBeFalsy();
    expect(mocks.testCases.update).toHaveBeenCalledWith(
      TC_ID,
      { name: 'WF Case v2' },
      'apiKey:k-admin',
    );

    const cloned = await admin.callTool({
      name: 'eval_svc_clone_test_case',
      arguments: { id: TC_ID, name: 'WF Case Clone' },
    });
    expect(cloned.isError).toBeFalsy();

    // Trigger dry run does not call createForTestCase
    const dryRun = await admin.callTool({
      name: 'eval_svc_trigger_run',
      arguments: { testCaseId: TC_ID, dryRun: true },
    });
    expect(parseToolJson(dryRun).dryRun).toBe(true);
    expect(mocks.runs.createForTestCase).not.toHaveBeenCalled();

    // Trigger live run
    const liveRun = await admin.callTool({
      name: 'eval_svc_trigger_run',
      arguments: { testCaseId: TC_ID },
    });
    expect(parseToolJson(liveRun).runId).toBe(RUN_ID);
    expect(mocks.runs.createForTestCase).toHaveBeenCalledWith(
      TC_ID,
      'apiKey:k-admin',
      'MANUAL',
    );

    // Inspect run & cells — verifies secret redaction AND preserved token metrics
    const cells = await admin.callTool({
      name: 'eval_svc_list_run_cells',
      arguments: { runId: RUN_ID },
    });
    const cellsJson = parseToolJson(cells);
    const firstCell = (cellsJson.items as Array<Record<string, unknown>>)[0];
    expect(firstCell.anthropicApiKey).toBe('[REDACTED]');
    expect(firstCell.tokensIn).toBe(50);
    expect(firstCell.tokensOut).toBe(20);

    // Rerun cell
    const rerun = await admin.callTool({
      name: 'eval_svc_rerun_cell',
      arguments: { runId: RUN_ID, cellId: CELL_ID },
    });
    expect(rerun.isError).toBeFalsy();

    // Settings & test provider
    const curSettings = await admin.callTool({
      name: 'eval_svc_get_settings',
      arguments: {},
    });
    expect(parseToolJson(curSettings).hasAnthropicKey).toBe(true);

    const updSettings = await admin.callTool({
      name: 'eval_svc_update_settings',
      arguments: { openaiApiKey: 'sk-new-secret-key-999999', dryRun: true },
    });
    expect(JSON.stringify(parseToolJson(updSettings))).not.toContain(
      'sk-new-secret-key-999999',
    );
    expect(mocks.settings.update).not.toHaveBeenCalled();

    const probe = await admin.callTool({
      name: 'eval_svc_test_provider',
      arguments: { provider: EvalProviderENUM.OPENAI },
    });
    expect(parseToolJson(probe).ok).toBe(true);

    // One-time plaintext defaults to omitted, returned strictly on opt-in
    const whOmitted = await admin.callTool({
      name: 'eval_svc_rotate_webhook_token',
      arguments: { id: TC_ID },
    });
    expect(parseToolJson(whOmitted).webhookToken).toBeUndefined();
    expect(parseToolJson(whOmitted).webhookTokenOmitted).toBe(true);

    const whShown = await admin.callTool({
      name: 'eval_svc_rotate_webhook_token',
      arguments: { id: TC_ID, returnPlaintextToken: true },
    });
    expect(parseToolJson(whShown).webhookToken).toBe('eval_wh_secret_123456');

    const keyOmitted = await admin.callTool({
      name: 'eval_svc_create_api_key',
      arguments: { name: 'new-key', role: 'operator' },
    });
    expect(parseToolJson(keyOmitted).plaintext).toBeUndefined();

    const keyShown = await admin.callTool({
      name: 'eval_svc_create_api_key',
      arguments: {
        name: 'new-key',
        role: 'operator',
        returnPlaintextKey: true,
      },
    });
    expect(parseToolJson(keyShown).plaintext).toBe(
      'eval_mcp_1234567890ab_secretplaintext',
    );

    await admin.close();
    await app.close();
  });

  it('clamps MCP_EVAL_READONLY=true across standalone API key, custom, and oauth modes', async () => {
    process.env.MCP_EVAL_READONLY = 'true';

    // Standalone API key admin clamped to viewer / eval:read
    process.env.MCP_AUTH_MODE = 'standalone';
    const mocks = createMocks();
    const standaloneApp = await createTestApp(mocks);
    const apiKeyAdmin = await connectInMemoryMcpClient(standaloneApp, {
      token: 'eval_mcp_admin',
    });
    const apiKeyTools = (await apiKeyAdmin.listTools()).tools.map(
      (t) => t.name,
    );
    expect(apiKeyTools).toContain('eval_svc_list_test_cases');
    expect(apiKeyTools).not.toContain('eval_svc_create_test_case');
    expect(apiKeyTools).not.toContain('eval_svc_update_settings');
    await apiKeyAdmin.close();
    await standaloneApp.close();

    // Custom validator admin clamped to viewer / eval:read
    process.env.MCP_AUTH_MODE = 'custom';
    const validator: McpAuthValidator = {
      validate: () => ({
        actorId: 'custom-admin',
        authMode: 'custom',
        role: 'admin',
        scopes: new Set(['eval:read', 'eval:write', 'eval:admin']),
      }),
    };
    const customApp = await createTestApp(createMocks(), {
      authValidator: validator,
    });
    const customClient = await connectInMemoryMcpClient(customApp);
    const customTools = (await customClient.listTools()).tools.map(
      (t) => t.name,
    );
    expect(customTools).toContain('eval_svc_get_catalog');
    expect(customTools).not.toContain('eval_svc_delete_test_case');
    expect(customTools).not.toContain('eval_svc_create_api_key');
    await customClient.close();
    await customApp.close();

    // OAuth JWT admin clamped to viewer / eval:read
    process.env.MCP_AUTH_MODE = 'oauth';
    const issuer = 'https://idp.example.com';
    const resource = 'https://eval.example.com/v1/mcp';
    const ed = generateKeyPairSync('ed25519');
    const jwk: JwkWithKid = {
      ...ed.publicKey.export({ format: 'jwk' }),
      kid: 'ed-ro-test',
      alg: 'EdDSA',
      use: 'sig',
    } as JwkWithKid;
    const header = Buffer.from(
      JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: 'ed-ro-test' }),
    ).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(
      JSON.stringify({
        iss: issuer,
        aud: resource,
        sub: 'oauth-admin',
        role: 'admin',
        scope: 'eval:read eval:write eval:admin',
        iat: now,
        exp: now + 300,
      }),
    ).toString('base64url');
    const sig = cryptoSign(
      null,
      Buffer.from(`${header}.${payload}`),
      ed.privateKey,
    ).toString('base64url');
    const jwtVerifier = new JwksJwtVerifier({
      issuer,
      resource,
      jwksFetcher: () => Promise.resolve({ keys: [jwk] }),
    });
    const oauthApp = await createTestApp(createMocks(), {
      jwtVerifier,
      oauthIssuer: issuer,
      oauthResource: resource,
    });
    const oauthClient = await connectInMemoryMcpClient(oauthApp, {
      token: `${header}.${payload}.${sig}`,
    });
    const oauthTools = (await oauthClient.listTools()).tools.map((t) => t.name);
    expect(oauthTools).toContain('eval_svc_list_test_cases');
    expect(oauthTools).not.toContain('eval_svc_create_test_case');
    expect(oauthTools).not.toContain('eval_svc_update_settings');
    await oauthClient.close();
    await oauthApp.close();
  });

  it('fails closed when MCP_AUTH_MODE is invalid', async () => {
    process.env.MCP_AUTH_MODE = 'bogus-mode';
    process.env.EVAL_INTERNAL_TOKEN = 'internal-secret-token';
    const app = await createTestApp(createMocks());
    const authService = app.get(EvalMcpAuthService);
    const principal = await authService.authenticateRequest({
      headers: { authorization: 'Bearer internal-secret-token' },
    });
    expect(principal).toBeNull();
    const verified = await authService.verifyAccessToken('eval_mcp_admin');
    expect(verified).toBeNull();
    await app.close();
  });

  it('rejects non-http(s) ollamaBaseUrl schemes on update_settings and test_provider', async () => {
    process.env.MCP_AUTH_MODE = 'standalone';
    delete process.env.MCP_EVAL_READONLY;
    const mocks = createMocks();
    const app = await createTestApp(mocks);
    const admin = await connectInMemoryMcpClient(app, {
      token: 'eval_mcp_admin',
    });

    for (const badUrl of ['file:///etc/passwd', 'ftp://internal.host/x']) {
      const updRes = await admin.callTool({
        name: 'eval_svc_update_settings',
        arguments: { ollamaBaseUrl: badUrl },
      });
      expect(updRes.isError).toBe(true);
      expect(updRes.content?.[0]?.text).toMatch(/http or https/i);

      const probeRes = await admin.callTool({
        name: 'eval_svc_test_provider',
        arguments: {
          provider: EvalProviderENUM.OLLAMA,
          ollamaBaseUrl: badUrl,
        },
      });
      expect(probeRes.isError).toBe(true);
      expect(probeRes.content?.[0]?.text).toMatch(/http or https/i);
    }

    expect(mocks.settings.update).not.toHaveBeenCalled();
    expect(mocks.settings.testProvider).not.toHaveBeenCalled();
    await admin.close();
    await app.close();
  });

  it('exercises remaining MCP tools (read, delete dryRun/live, webhook revoke, settings live, catalog, API keys)', async () => {
    process.env.MCP_AUTH_MODE = 'standalone';
    delete process.env.MCP_EVAL_READONLY;
    const mocks = createMocks();
    const app = await createTestApp(mocks);
    const admin = await connectInMemoryMcpClient(app, {
      token: 'eval_mcp_admin',
    });

    expect(
      (
        await admin.callTool({
          name: 'eval_svc_list_test_cases',
          arguments: {},
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await admin.callTool({
          name: 'eval_svc_get_test_case',
          arguments: { id: TC_ID },
        })
      ).isError,
    ).toBeFalsy();
    const delDry = await admin.callTool({
      name: 'eval_svc_delete_test_case',
      arguments: { id: TC_ID, dryRun: true },
    });
    expect(parseToolJson(delDry).dryRun).toBe(true);
    expect(mocks.testCases.delete).not.toHaveBeenCalled();

    const delLive = await admin.callTool({
      name: 'eval_svc_delete_test_case',
      arguments: { id: TC_ID },
    });
    expect(parseToolJson(delLive).deleted).toBe(true);

    const revWh = await admin.callTool({
      name: 'eval_svc_revoke_webhook_token',
      arguments: { id: TC_ID },
    });
    expect(parseToolJson(revWh).revoked).toBe(true);

    expect(
      (
        await admin.callTool({
          name: 'eval_svc_get_suites_summary',
          arguments: { tag: 'smoke' },
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await admin.callTool({
          name: 'eval_svc_list_latest_runs',
          arguments: { testCaseIds: [TC_ID] },
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await admin.callTool({
          name: 'eval_svc_list_runs_for_test_case',
          arguments: { testCaseId: TC_ID, limit: 10 },
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await admin.callTool({
          name: 'eval_svc_get_run',
          arguments: { id: RUN_ID },
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await admin.callTool({
          name: 'eval_svc_get_run_cell',
          arguments: { runId: RUN_ID, cellId: CELL_ID },
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await admin.callTool({
          name: 'eval_svc_add_run_cell',
          arguments: {
            runId: RUN_ID,
            provider: EvalProviderENUM.OPENAI,
            modelId: 'gpt-4o-mini',
          },
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (
        await admin.callTool({
          name: 'eval_svc_update_settings',
          arguments: { judgeModelId: 'claude-sonnet-4-20250514' },
        })
      ).isError,
    ).toBeFalsy();
    expect(mocks.settings.update).toHaveBeenCalledTimes(1);
    expect(
      (await admin.callTool({ name: 'eval_svc_get_catalog', arguments: {} }))
        .isError,
    ).toBeFalsy();
    const refresh = await admin.callTool({
      name: 'eval_svc_refresh_ollama_models',
      arguments: {},
    });
    expect(parseToolJson(refresh).refreshed).toBe(true);
    expect(
      (await admin.callTool({ name: 'eval_svc_list_api_keys', arguments: {} }))
        .isError,
    ).toBeFalsy();
    expect(
      (
        await admin.callTool({
          name: 'eval_svc_revoke_api_key',
          arguments: { id: KEY_ID },
        })
      ).isError,
    ).toBeFalsy();

    const uploadRes = await admin.callTool({
      name: 'eval_svc_upload_attachment',
      arguments: {
        filename: 'dot.png',
        mimeType: 'image/png',
        dataBase64: 'iVBORw0KGgo=',
      },
    });
    expect(uploadRes.isError).toBeFalsy();
    expect(parseToolJson(uploadRes)).toMatchObject({
      mimeType: 'image/png',
      filename: 'dot.png',
      byteSize: 68,
    });
    expect(mocks.attachments.uploadFromBase64).toHaveBeenCalledWith({
      mimeType: 'image/png',
      dataBase64: 'iVBORw0KGgo=',
      filename: 'dot.png',
    });

    const metaRes = await admin.callTool({
      name: 'eval_svc_get_attachment_metadata',
      arguments: { id: '01900000-0000-7000-8000-000000000099' },
    });
    expect(metaRes.isError).toBeFalsy();
    const metaJson = parseToolJson(metaRes);
    expect(metaJson).toMatchObject({
      id: '01900000-0000-7000-8000-000000000099',
      mimeType: 'image/png',
      createdAt: '2026-12-25T12:00:00.000Z',
    });
    expect(metaJson).not.toHaveProperty('data');

    // Missing optional AttachmentsService fails cleanly with BadRequestException
    const withoutAttachments = new EvalMcpTools(
      mocks.testCases as unknown as TestCasesService,
      mocks.suites as unknown as SuitesService,
      mocks.runs as unknown as RunsService,
      mocks.runCells as unknown as RunCellsService,
      mocks.settings as unknown as EvalSettingsService,
      mocks.catalog as unknown as CatalogService,
      mocks.apiKeys as unknown as EvalApiKeyService,
    );
    expect(() =>
      withoutAttachments.uploadAttachment({
        mimeType: 'image/png',
        dataBase64: 'iVBORw0KGgo=',
      }),
    ).toThrow(/Attachments service is not enabled/);
    await expect(
      withoutAttachments.getAttachmentMetadata({
        id: '01900000-0000-7000-8000-000000000099',
      }),
    ).rejects.toThrow(/Attachments service is not enabled/);

    await admin.close();
    await app.close();
  });

  it('covers EvalMcpAuthService auto mode fallback, cached env JWKS verifier, and resolvePrincipalForServing branches', async () => {
    const prevIssuer = process.env.MCP_OAUTH_ISSUER;
    const prevAud = process.env.MCP_OAUTH_AUDIENCE;
    try {
      process.env.MCP_AUTH_MODE = 'auto';
      process.env.EVAL_INTERNAL_TOKEN = 'internal-secret-token';
      process.env.MCP_OAUTH_ISSUER = 'https://idp.example.com';
      process.env.MCP_OAUTH_AUDIENCE = 'https://eval.example.com/v1/mcp';
      delete process.env.MCP_EVAL_READONLY;

      const mocks = createMocks();
      const customValidator: McpAuthValidator = {
        validate: (req) =>
          req.headers?.['x-actor'] === 'custom-ok'
            ? {
                actorId: 'custom-ok',
                authMode: 'custom',
                role: 'viewer',
                scopes: new Set(['eval:read']),
              }
            : null,
      };
      const auth = new EvalMcpAuthService(
        customValidator,
        mocks.apiKeys as unknown as EvalApiKeyService,
      );

      // Empty token / missing req
      expect(await auth.verifyAccessToken('')).toBeNull();
      expect(await auth.authenticateRequest(undefined)).toBeNull();

      // Custom validator succeeds in auto mode
      const customPrincipal = await auth.authenticateRequest({
        headers: { 'x-actor': 'custom-ok' },
      });
      expect(customPrincipal?.actorId).toBe('custom-ok');

      // Already-attached mcpPrincipal is returned immediately
      expect(
        await auth.authenticateRequest({ mcpPrincipal: customPrincipal! }),
      ).toBe(customPrincipal);

      // Non-JWT falls back to standalone internal token in auto mode
      const internal = await auth.authenticateRequest({
        headers: { authorization: 'Bearer internal-secret-token' },
      });
      expect(internal?.actorId).toBe('internal-token');

      // Cached env verifier path is exercised cleanly
      expect(await auth.authenticateRequest({ headers: {} })).toBeNull();

      // resolvePrincipalForServing: authInfo.extra, request, requestInfo, none
      expect(
        await auth.resolvePrincipalForServing({
          authInfo: {
            token: 't',
            clientId: 'c',
            scopes: ['eval:read'],
            extra: { principal: customPrincipal },
          },
        } as never),
      ).toBe(customPrincipal);

      expect(
        await auth.resolvePrincipalForServing({
          request: {
            headers: { authorization: 'Bearer eval_mcp_viewer' },
          },
        } as never),
      ).toMatchObject({ actorId: 'apiKey:k-viewer' });

      expect(
        await auth.resolvePrincipalForServing({
          requestInfo: {
            headers: new Headers({
              Authorization: 'Bearer eval_mcp_operator',
            }),
            url: '/v1/mcp',
            method: 'POST',
          },
        } as never),
      ).toMatchObject({ actorId: 'apiKey:k-operator' });

      expect(await auth.resolvePrincipalForServing({} as never)).toBeNull();
    } finally {
      if (prevIssuer === undefined) delete process.env.MCP_OAUTH_ISSUER;
      else process.env.MCP_OAUTH_ISSUER = prevIssuer;
      if (prevAud === undefined) delete process.env.MCP_OAUTH_AUDIENCE;
      else process.env.MCP_OAUTH_AUDIENCE = prevAud;
    }
  });
});
