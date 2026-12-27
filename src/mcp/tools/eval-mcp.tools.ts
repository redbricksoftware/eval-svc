import {
  BadRequestException,
  Injectable,
  Optional,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import {
  EvalOutputEnforcementENUM,
  EvalOutputFormatENUM,
  EvalProviderENUM,
  EvalRunCellStatusENUM,
  EvalRunKindENUM,
  EvalTypeENUM,
} from '@redbricksoftware/eval-svc-sdk/types';
import { z } from 'zod';
import { AttachmentsService } from '../../attachments/attachments.service.js';
import { CatalogService } from '../../catalog/catalog.service.js';
import { RunCellsService } from '../../run-cells/run-cells.service.js';
import { RunsService } from '../../runs/runs.service.js';
import { EvalSettingsService } from '../../settings/eval-settings.service.js';
import { SuitesService } from '../../suites/suites.service.js';
import { TestCasesService } from '../../test-cases/test-cases.service.js';
import { EvalMcpAuditInterceptor } from '../eval-mcp-audit.interceptor.js';
import { EvalMcpScopeGuard } from '../eval-mcp-scope.guard.js';
import {
  EVAL_MCP_ROLES,
  EVAL_MCP_SCOPES,
  McpScopes,
  type McpPrincipal,
  type McpRequestLike,
} from '../mcp-auth.types.js';
import { withOneTimePlaintext } from '../mcp-output-sanitizer.js';
import { EvalApiKeyService } from '../services/eval-api-key.service.js';

const ModelSelectionSchema = z.object({
  provider: z.nativeEnum(EvalProviderENUM),
  modelId: z.string().min(1).max(200),
});

const AttachmentRefSchema = z.object({
  id: z.string().uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  filename: z.string().max(255).optional(),
});

const ListTestCasesSchema = z.object({
  tags: z.array(z.string().min(1).max(64)).max(50).optional(),
  search: z.string().max(200).optional(),
  evalType: z.nativeEnum(EvalTypeENUM).optional(),
  enabledOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().uuid().optional(),
});

const IdSchema = z.object({
  id: z.string().uuid(),
});

const DeleteTestCaseSchema = z.object({
  id: z.string().uuid(),
  dryRun: z.boolean().optional(),
});

const CreateTestCaseSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  systemPrompt: z.string().max(20000),
  userPrompt: z.string().max(20000),
  inputData: z.string().max(50000),
  evalType: z.nativeEnum(EvalTypeENUM),
  outputFormat: z.nativeEnum(EvalOutputFormatENUM).nullable().optional(),
  outputSchema: z.record(z.string(), z.unknown()).nullable().optional(),
  outputSample: z.string().max(50000).nullable().optional(),
  outputEnforcement: z.nativeEnum(EvalOutputEnforcementENUM).optional(),
  judgeModelProvider: z.nativeEnum(EvalProviderENUM).nullable().optional(),
  judgeModelId: z.string().max(200).nullable().optional(),
  scheduleEnabled: z.boolean().optional(),
  scheduleCron: z.string().max(100).nullable().optional(),
  webhookEnabled: z.boolean().optional(),
  expectedJson: z.unknown().optional(),
  expectedText: z.string().max(50000).optional(),
  evalPrompt: z.string().max(20000).optional(),
  models: z.array(ModelSelectionSchema).min(1).max(50),
  fieldOverrides: z.unknown().optional(),
  tags: z.array(z.string().max(64)).max(50).optional(),
  attachments: z.array(AttachmentRefSchema).max(5).optional(),
  enabled: z.boolean().optional(),
});

const UpdateTestCaseSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  systemPrompt: z.string().max(20000).optional(),
  userPrompt: z.string().max(20000).optional(),
  inputData: z.string().max(50000).optional(),
  evalType: z.nativeEnum(EvalTypeENUM).optional(),
  outputFormat: z.nativeEnum(EvalOutputFormatENUM).nullable().optional(),
  outputSchema: z.record(z.string(), z.unknown()).nullable().optional(),
  outputSample: z.string().max(50000).nullable().optional(),
  outputEnforcement: z.nativeEnum(EvalOutputEnforcementENUM).optional(),
  judgeModelProvider: z.nativeEnum(EvalProviderENUM).nullable().optional(),
  judgeModelId: z.string().max(200).nullable().optional(),
  scheduleEnabled: z.boolean().optional(),
  scheduleCron: z.string().max(100).nullable().optional(),
  webhookEnabled: z.boolean().optional(),
  expectedJson: z.unknown().optional(),
  expectedText: z.string().max(50000).optional(),
  evalPrompt: z.string().max(20000).optional(),
  models: z.array(ModelSelectionSchema).min(1).max(50).optional(),
  fieldOverrides: z.unknown().optional(),
  tags: z.array(z.string().max(64)).max(50).optional(),
  attachments: z.array(AttachmentRefSchema).max(5).optional(),
  enabled: z.boolean().optional(),
});

const CloneTestCaseSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(200),
});

const RotateWebhookTokenSchema = z.object({
  id: z.string().uuid(),
  returnPlaintextToken: z.boolean().optional(),
});

const SuitesSummarySchema = z.object({
  tag: z.string().trim().min(1).max(64),
});

const TriggerRunSchema = z.object({
  testCaseId: z.string().uuid(),
  kind: z.nativeEnum(EvalRunKindENUM).optional(),
  dryRun: z.boolean().optional(),
});

const ListLatestRunsSchema = z.object({
  testCaseIds: z.array(z.string().uuid()).max(200),
});

const ListRunsForTestCaseSchema = z.object({
  testCaseId: z.string().uuid(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
});

const ListRunCellsSchema = z.object({
  runId: z.string().uuid(),
  status: z.nativeEnum(EvalRunCellStatusENUM).optional(),
  provider: z.nativeEnum(EvalProviderENUM).optional(),
  modelId: z.string().max(200).optional(),
});

const RunCellRefSchema = z.object({
  runId: z.string().uuid(),
  cellId: z.string().uuid(),
});

const AddRunCellSchema = z.object({
  runId: z.string().uuid(),
  provider: z.nativeEnum(EvalProviderENUM),
  modelId: z.string().min(1).max(200),
});

const HttpUrlSchema = z
  .string()
  .url()
  .max(500)
  .refine(
    (val) => {
      try {
        const protocol = new URL(val).protocol;
        return protocol === 'http:' || protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'URL must use http or https protocol' },
  );

const UpdateSettingsSchema = z.object({
  judgeModelProvider: z.nativeEnum(EvalProviderENUM).optional(),
  judgeModelId: z.string().max(200).optional(),
  ollamaBaseUrl: HttpUrlSchema.nullable().optional(),
  anthropicApiKey: z.string().max(500).nullable().optional(),
  openaiApiKey: z.string().max(500).nullable().optional(),
  geminiApiKey: z.string().max(500).nullable().optional(),
  dryRun: z.boolean().optional(),
});

const TestProviderSchema = z.object({
  provider: z.nativeEnum(EvalProviderENUM),
  apiKey: z.string().max(500).optional(),
  ollamaBaseUrl: HttpUrlSchema.optional(),
});

const CreateApiKeySchema = z.object({
  name: z.string().trim().min(1).max(200),
  role: z.enum(EVAL_MCP_ROLES),
  scopes: z.array(z.enum(EVAL_MCP_SCOPES)).optional(),
  returnPlaintextKey: z.boolean().optional(),
});

const UploadAttachmentSchema = z.object({
  filename: z.string().max(255).optional(),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  dataBase64: z.string().min(1),
});

function getActorId(ctx: McpContext<McpRequestLike>): string | null {
  const fromReq = ctx.request?.mcpPrincipal?.actorId;
  if (fromReq) return fromReq;
  const extra = ctx.authInfo?.extra?.principal as McpPrincipal | undefined;
  return extra?.actorId ?? null;
}

@Injectable()
@UseGuards(EvalMcpScopeGuard)
@UseInterceptors(EvalMcpAuditInterceptor)
export class EvalMcpTools {
  constructor(
    private readonly testCases: TestCasesService,
    private readonly suites: SuitesService,
    private readonly runs: RunsService,
    private readonly runCells: RunCellsService,
    private readonly settings: EvalSettingsService,
    private readonly catalog: CatalogService,
    private readonly apiKeys: EvalApiKeyService,
    @Optional() private readonly attachments?: AttachmentsService,
  ) {}

  // ---------------------------------------------------------------------------
  // Test Cases & Triggers (8)
  // ---------------------------------------------------------------------------

  @Tool({
    name: 'eval_svc_list_test_cases',
    description:
      'List eval-svc test cases with optional tag, search, evalType, enabledOnly filters and cursor pagination.',
    inputSchema: ListTestCasesSchema,
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:read')
  listTestCases(input: z.infer<typeof ListTestCasesSchema>) {
    return this.testCases.findAll(input);
  }

  @Tool({
    name: 'eval_svc_get_test_case',
    description: 'Fetch a single eval-svc test case by UUID.',
    inputSchema: IdSchema,
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:read')
  getTestCase(input: z.infer<typeof IdSchema>) {
    return this.testCases.findById(input.id);
  }

  @Tool({
    name: 'eval_svc_create_test_case',
    description:
      'Create a new eval-svc test case. Stamps createdBy/updatedBy with the authenticated MCP actorId.',
    inputSchema: CreateTestCaseSchema,
  })
  @McpScopes('eval:write')
  createTestCase(
    input: z.infer<typeof CreateTestCaseSchema>,
    ctx: McpContext<McpRequestLike>,
  ) {
    return this.testCases.create(input, getActorId(ctx));
  }

  @Tool({
    name: 'eval_svc_update_test_case',
    description:
      'Update an existing eval-svc test case by UUID. Stamps updatedBy with the authenticated MCP actorId.',
    inputSchema: UpdateTestCaseSchema,
  })
  @McpScopes('eval:write')
  updateTestCase(
    input: z.infer<typeof UpdateTestCaseSchema>,
    ctx: McpContext<McpRequestLike>,
  ) {
    const { id, ...patch } = input;
    return this.testCases.update(id, patch, getActorId(ctx));
  }

  @Tool({
    name: 'eval_svc_clone_test_case',
    description:
      'Deep-clone an existing eval-svc test case under a new unique name.',
    inputSchema: CloneTestCaseSchema,
  })
  @McpScopes('eval:write')
  cloneTestCase(
    input: z.infer<typeof CloneTestCaseSchema>,
    ctx: McpContext<McpRequestLike>,
  ) {
    return this.testCases.clone(input.id, input.name, getActorId(ctx));
  }

  @Tool({
    name: 'eval_svc_delete_test_case',
    description:
      'Delete an eval-svc test case by UUID. Set dryRun=true to preview without deleting.',
    inputSchema: DeleteTestCaseSchema,
    annotations: { destructiveHint: true },
  })
  @McpScopes('eval:write')
  async deleteTestCase(input: z.infer<typeof DeleteTestCaseSchema>) {
    if (input.dryRun) {
      const tc = await this.testCases.findById(input.id);
      return {
        dryRun: true,
        wouldDelete: true,
        testCase: { id: tc.id, name: tc.name },
      };
    }
    await this.testCases.delete(input.id);
    return { deleted: true, id: input.id };
  }

  @Tool({
    name: 'eval_svc_rotate_webhook_token',
    description:
      'Generate or rotate a test case webhook trigger token. Plaintext token is omitted unless returnPlaintextToken=true.',
    inputSchema: RotateWebhookTokenSchema,
  })
  @McpScopes('eval:admin')
  async rotateWebhookToken(
    input: z.infer<typeof RotateWebhookTokenSchema>,
    ctx: McpContext<McpRequestLike>,
  ) {
    const res = await this.testCases.rotateWebhookToken(
      input.id,
      getActorId(ctx),
    );
    if (input.returnPlaintextToken === true) {
      return withOneTimePlaintext(
        {
          rotated: true,
          webhookPath: res.webhookPath,
          webhookToken: res.token,
        },
        'webhookToken',
      );
    }
    return {
      rotated: true,
      webhookPath: res.webhookPath,
      webhookTokenOmitted: true,
    };
  }

  @Tool({
    name: 'eval_svc_revoke_webhook_token',
    description:
      'Revoke a test case webhook token and disable webhook triggering (idempotent).',
    inputSchema: IdSchema,
    annotations: { destructiveHint: true, idempotentHint: true },
  })
  @McpScopes('eval:admin')
  async revokeWebhookToken(
    input: z.infer<typeof IdSchema>,
    ctx: McpContext<McpRequestLike>,
  ) {
    await this.testCases.revokeWebhookToken(input.id, getActorId(ctx));
    return { revoked: true, id: input.id };
  }

  // ---------------------------------------------------------------------------
  // Suites (1)
  // ---------------------------------------------------------------------------

  @Tool({
    name: 'eval_svc_get_suites_summary',
    description:
      'Aggregate pass/error rates, latency, and cost across the latest runs of test cases matching a tag.',
    inputSchema: SuitesSummarySchema,
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:read')
  getSuitesSummary(input: z.infer<typeof SuitesSummarySchema>) {
    return this.suites.getSummary(input.tag);
  }

  // ---------------------------------------------------------------------------
  // Runs & Cells (8)
  // ---------------------------------------------------------------------------

  @Tool({
    name: 'eval_svc_trigger_run',
    description:
      'Trigger a new evaluation run for a test case. Set dryRun=true to preview without creating or queueing a run.',
    inputSchema: TriggerRunSchema,
  })
  @McpScopes('eval:write')
  async triggerRun(
    input: z.infer<typeof TriggerRunSchema>,
    ctx: McpContext<McpRequestLike>,
  ) {
    const actorId = getActorId(ctx);
    if (input.dryRun) {
      const tc = await this.testCases.findById(input.testCaseId);
      return {
        dryRun: true,
        testCaseId: tc.id,
        name: tc.name,
        modelCount: tc.models.length,
        models: tc.models,
        kind: input.kind ?? EvalRunKindENUM.MANUAL,
        triggeredBy: actorId,
      };
    }
    const res = await this.runs.createForTestCase(
      input.testCaseId,
      actorId,
      input.kind ?? EvalRunKindENUM.MANUAL,
    );
    return { dryRun: false, ...res, triggeredBy: actorId };
  }

  @Tool({
    name: 'eval_svc_list_latest_runs',
    description:
      'Batch-fetch the latest run for up to 200 test case UUIDs in a single query.',
    inputSchema: ListLatestRunsSchema,
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:read')
  listLatestRuns(input: z.infer<typeof ListLatestRunsSchema>) {
    return this.runs.getLatestForTestCases(input.testCaseIds);
  }

  @Tool({
    name: 'eval_svc_list_runs_for_test_case',
    description: 'List runs for a test case with cursor pagination.',
    inputSchema: ListRunsForTestCaseSchema,
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:read')
  listRunsForTestCase(input: z.infer<typeof ListRunsForTestCaseSchema>) {
    return this.runs.listForTestCase(input.testCaseId, {
      limit: input.limit,
      cursor: input.cursor,
    });
  }

  @Tool({
    name: 'eval_svc_get_run',
    description: 'Fetch a single evaluation run by UUID.',
    inputSchema: IdSchema,
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:read')
  getRun(input: z.infer<typeof IdSchema>) {
    return this.runs.getById(input.id);
  }

  @Tool({
    name: 'eval_svc_list_run_cells',
    description:
      'List cells for a run with optional status, provider, and modelId filters.',
    inputSchema: ListRunCellsSchema,
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:read')
  listRunCells(input: z.infer<typeof ListRunCellsSchema>) {
    const { runId, status, provider, modelId } = input;
    return this.runCells.listForRun(runId, { status, provider, modelId });
  }

  @Tool({
    name: 'eval_svc_get_run_cell',
    description: 'Fetch a specific run cell scoped to its parent runId.',
    inputSchema: RunCellRefSchema,
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:read')
  getRunCell(input: z.infer<typeof RunCellRefSchema>) {
    return this.runCells.getById(input.cellId, input.runId);
  }

  @Tool({
    name: 'eval_svc_rerun_cell',
    description: 'Re-run a terminal run cell scoped to its parent runId.',
    inputSchema: RunCellRefSchema,
  })
  @McpScopes('eval:write')
  rerunCell(input: z.infer<typeof RunCellRefSchema>) {
    return this.runCells.rerun(input.cellId, input.runId);
  }

  @Tool({
    name: 'eval_svc_add_run_cell',
    description:
      'Add a new provider/model cell to an existing run and enqueue it.',
    inputSchema: AddRunCellSchema,
  })
  @McpScopes('eval:write')
  addRunCell(input: z.infer<typeof AddRunCellSchema>) {
    return this.runCells.addCellAndRun(
      input.runId,
      input.provider,
      input.modelId,
    );
  }

  // ---------------------------------------------------------------------------
  // Settings & Providers (3)
  // ---------------------------------------------------------------------------

  @Tool({
    name: 'eval_svc_get_settings',
    description:
      'Read platform-wide eval settings DTO (judge model, Ollama URL, and has*Key booleans only; never returns raw keys).',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:read')
  getSettings() {
    return this.settings.getDTO();
  }

  @Tool({
    name: 'eval_svc_update_settings',
    description:
      'Partially update eval settings or provider API keys. Set dryRun=true to preview without writing. Never echoes back submitted keys.',
    inputSchema: UpdateSettingsSchema,
  })
  @McpScopes('eval:admin')
  async updateSettings(input: z.infer<typeof UpdateSettingsSchema>) {
    const { dryRun, ...patch } = input;
    if (dryRun) {
      const current = await this.settings.getDTO();
      return {
        dryRun: true,
        current,
        wouldUpdateFields: Object.keys(patch).filter(
          (k) => patch[k as keyof typeof patch] !== undefined,
        ),
        secretsUpdated: {
          anthropicApiKey: patch.anthropicApiKey !== undefined,
          openaiApiKey: patch.openaiApiKey !== undefined,
          geminiApiKey: patch.geminiApiKey !== undefined,
        },
      };
    }
    return this.settings.update(patch);
  }

  @Tool({
    name: 'eval_svc_test_provider',
    description:
      'Probe a provider API key or Ollama base URL (optional override or stored configuration).',
    inputSchema: TestProviderSchema,
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:admin')
  testProvider(input: z.infer<typeof TestProviderSchema>) {
    return this.settings.testProvider(input);
  }

  // ---------------------------------------------------------------------------
  // Catalog (2)
  // ---------------------------------------------------------------------------

  @Tool({
    name: 'eval_svc_get_catalog',
    description:
      'Fetch configured providers and available models (including live Ollama discovery).',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:read')
  getCatalog() {
    return this.catalog.getCatalog();
  }

  @Tool({
    name: 'eval_svc_refresh_ollama_models',
    description: 'Force-refresh the cached Ollama model catalog.',
    inputSchema: z.object({}),
  })
  @McpScopes('eval:write')
  async refreshOllamaModels() {
    await this.catalog.refreshOllamaCache();
    return { refreshed: true };
  }

  // ---------------------------------------------------------------------------
  // API Keys (3)
  // ---------------------------------------------------------------------------

  @Tool({
    name: 'eval_svc_list_api_keys',
    description:
      'List standalone MCP API key metadata (never returns hashes, digests, or plaintext keys).',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:admin')
  listApiKeys() {
    return this.apiKeys.list();
  }

  @Tool({
    name: 'eval_svc_create_api_key',
    description:
      'Issue a standalone RBAC MCP API key. Plaintext key is omitted unless returnPlaintextKey=true.',
    inputSchema: CreateApiKeySchema,
  })
  @McpScopes('eval:admin')
  async createApiKey(input: z.infer<typeof CreateApiKeySchema>) {
    const issued = await this.apiKeys.issue({
      name: input.name,
      role: input.role,
      scopes: input.scopes,
    });
    const { plaintext, ...metadata } = issued;
    if (input.returnPlaintextKey === true) {
      return withOneTimePlaintext({ ...metadata, plaintext }, 'plaintext');
    }
    return { ...metadata, plaintextOmitted: true };
  }

  @Tool({
    name: 'eval_svc_revoke_api_key',
    description: 'Idempotently revoke a standalone MCP API key by UUID.',
    inputSchema: IdSchema,
    annotations: { destructiveHint: true, idempotentHint: true },
  })
  @McpScopes('eval:admin')
  revokeApiKey(input: z.infer<typeof IdSchema>) {
    return this.apiKeys.revoke(input.id);
  }

  // ---------------------------------------------------------------------------
  // Attachments (2)
  // ---------------------------------------------------------------------------

  @Tool({
    name: 'eval_svc_upload_attachment',
    description:
      'Upload a base64-encoded image attachment (image/jpeg, image/png, image/webp) and return its content-addressed metadata.',
    inputSchema: UploadAttachmentSchema,
  })
  @McpScopes('eval:write')
  uploadAttachment(input: z.infer<typeof UploadAttachmentSchema>) {
    if (!this.attachments) {
      throw new BadRequestException('Attachments service is not enabled');
    }
    return this.attachments.uploadFromBase64({
      mimeType: input.mimeType,
      dataBase64: input.dataBase64,
      filename: input.filename,
    });
  }

  @Tool({
    name: 'eval_svc_get_attachment_metadata',
    description:
      'Fetch metadata for an attachment by UUID (omits raw binary bytes).',
    inputSchema: IdSchema,
    annotations: { readOnlyHint: true },
  })
  @McpScopes('eval:read')
  async getAttachmentMetadata(input: z.infer<typeof IdSchema>) {
    if (!this.attachments) {
      throw new BadRequestException('Attachments service is not enabled');
    }
    const entity = await this.attachments.getById(input.id);
    return {
      id: entity.id,
      sha256: entity.sha256,
      mimeType: entity.mimeType,
      byteSize: entity.byteSize,
      width: entity.width ?? null,
      height: entity.height ?? null,
      filename: entity.filename ?? null,
      createdAt:
        entity.createdAt instanceof Date
          ? entity.createdAt.toISOString()
          : entity.createdAt,
    };
  }
}
