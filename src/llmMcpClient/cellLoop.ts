import { v7 as uuidv7 } from 'uuid';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-cell-status.enum';
import type { EvalRunCellDTO } from '@kineticflux/shared-dto/dist/eval/eval-run-cell.dto';
import { DriverError } from './errors';
import type { LLMDriver, McpToolDef } from './types';
import { McpServerService } from './mcpServer/mcp-server.service';
import { McpSessionRegistry } from './mcpServer/mcp-session.registry';
import { McpClientWrapper } from './mcpClient';

export interface CellInputSnapshot {
  testCaseId: string | null;
  testCaseSnapshot: Record<string, unknown>;
  inputs: Record<string, unknown>;
  systemPrompt: string;
  userPrompt: string;
  tools: McpToolDef[];
}

export interface CellExecuteOpts {
  driver: LLMDriver;
  modelId: string;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  /** Override how the cell talks to the MCP server. Default: real HTTP loopback at localhost:3002. */
  mcpBaseUrl?: string;
  /** Optional override for the McpClientWrapper used (test seam). */
  clientFactory?: () => McpClientWrapper;
}

const DEFAULT_TIMEOUT_MS = 60_000;

export class CellLoop {
  constructor(
    private readonly registry: McpSessionRegistry,
    private readonly mcp: McpServerService,
  ) {}

  async execute(
    snap: CellInputSnapshot,
    opts: CellExecuteOpts,
  ): Promise<EvalRunCellDTO> {
    const cellId = uuidv7();
    const startedAt = Date.now();
    const { sessionToken, sessionUrl } = this.mcp.open(cellId, snap.tools);
    const client = opts.clientFactory
      ? opts.clientFactory()
      : new McpClientWrapper();
    const mcpBaseUrl =
      opts.mcpBaseUrl ?? `http://localhost:${process.env.PORT ?? '3002'}`;

    let providerStatus: EvalRunCellStatusENUM = EvalRunCellStatusENUM.RUNNING;
    let errorCode: string | null = null;
    let errorMessage: string | null = null;
    let driverResult: Awaited<ReturnType<LLMDriver['invoke']>> | null = null;
    const abort = new AbortController();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer = setTimeout(() => abort.abort(), timeoutMs);

    try {
      await client.connect(sessionUrl, mcpBaseUrl);

      try {
        driverResult = await opts.driver.invoke({
          systemPrompt: snap.systemPrompt,
          userPrompt: snap.userPrompt,
          tools: snap.tools,
          modelId: opts.modelId,
          timeoutMs,
          forceToolUse: 'ANY',
          abortSignal: abort.signal,
          apiKey: opts.apiKey,
          baseUrl: opts.baseUrl,
        });
      } catch (e) {
        if (e instanceof DriverError) {
          errorCode = e.code;
          errorMessage = e.message;
          providerStatus = EvalRunCellStatusENUM.ERRORED;
        } else {
          errorCode = 'PROVIDER_5XX';
          errorMessage = (e as Error).message ?? 'unknown driver failure';
          providerStatus = EvalRunCellStatusENUM.ERRORED;
        }
      }

      if (driverResult && driverResult.toolCalls.length > 0) {
        try {
          await client.callTool(driverResult.toolCalls[0]);
        } catch (e) {
          errorCode = 'MCP_SESSION_LOST';
          errorMessage = (e as Error).message;
          providerStatus = EvalRunCellStatusENUM.ERRORED;
        }
      } else if (
        driverResult &&
        driverResult.toolCalls.length === 0 &&
        errorCode === null
      ) {
        errorCode = 'NO_TOOL_CALL';
        errorMessage = 'LLM responded but called no tool';
        providerStatus = EvalRunCellStatusENUM.FAILED;
      }
    } finally {
      clearTimeout(timer);
      try {
        await client.close();
      } catch {
        // best-effort
      }
    }

    const captured = this.registry.getCapture(cellId);
    this.mcp.close(sessionToken);

    const completedAt = Date.now();
    const tokens = driverResult?.tokens ?? { in: 0, out: 0 };
    const validationDetail = {
      passed: false,
      toolNamePassed: false,
      fields: [],
      judgeUsed: false,
    };

    return {
      id: cellId,
      runId: null,
      testCaseId: snap.testCaseId,
      testCaseSnapshot: snap.testCaseSnapshot,
      provider: opts.driver.provider as EvalProviderENUM,
      modelId: opts.modelId,
      status: providerStatus,
      inputsSent: snap.inputs,
      toolCatalogExposed: snap.tools as unknown as Record<string, unknown>[],
      promptSystem: snap.systemPrompt,
      promptUser: snap.userPrompt,
      rawProviderResponse: driverResult?.rawResponse ?? null,
      capturedToolName: captured?.name ?? null,
      capturedToolArgs: captured?.args ?? null,
      validationDetail,
      judgeUsed: false,
      judgeReasoning: null,
      tokensIn: tokens.in,
      tokensOut: tokens.out,
      tokensCached: tokens.cached ?? 0,
      latencyProviderMs: driverResult?.latencyMs ?? 0,
      latencyTotalMs: completedAt - startedAt,
      costUsd: null,
      errorCode,
      errorMessage,
      attempt: 0,
      createdAt: new Date(startedAt).toISOString(),
      completedAt: new Date(completedAt).toISOString(),
      driverResult: driverResult,
    };
  }
}
