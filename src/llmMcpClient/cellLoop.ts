/**
 * DRY-RUN / EXPERIMENTAL ONLY — this loop is NOT used by the production
 * cell worker (eval-cell.worker.ts). The live run path calls driver.invoke()
 * directly with tools:[] and grades the raw JSON output via EvaluatorService.
 * CellLoop and the MCP server+client machinery are exercised only by the
 * dry-run e2e (cell-loop.e2e-spec.ts) and unit specs.
 *
 * To promote this to the production path: replace the direct driver.invoke()
 * call in eval-cell.worker.ts with a CellLoop.execute() call and update the
 * cell worker's constructor injections accordingly (tracked follow-up in
 * todo_and_plans/eval-svc-3-cellloop-production-wiring.md).
 */
import { v7 as uuidv7 } from 'uuid';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-cell-status.enum';
import type { EvalRunCellDTO } from '@redbricksoftware/eval-svc-shared-dto/eval/eval-run-cell.dto';
import { DriverError } from './errors.js';
import type { LLMDriver, McpToolDef } from './types.js';
import { McpServerService } from './mcpServer/mcp-server.service.js';
import { McpSessionRegistry } from './mcpServer/mcp-session.registry.js';
import { McpClientWrapper } from './mcpClient.js';
import { EVAL_CELL_TIMEOUT_MS } from './cell-timeout.js';
import { truncationErrorCodeForFinishReason } from '../evaluator/evaluator-error-codes.js';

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
  /**
   * N7: how hard to push the model toward a tool call. 'ANY' forces a tool call
   * (the default — most eval cases assert a specific mapping); 'AUTO' lets the
   * model decline, which is the right mode for an eval that checks "the model
   * correctly does NOT call a tool". Threaded through to the driver so the
   * 'AUTO' branch in DriverInvokeOpts is reachable from the cell loop, not just
   * hardcoded to 'ANY'.
   */
  forceToolUse?: 'ANY' | 'AUTO';
  /** Override how the cell talks to the MCP server. Default: real HTTP loopback at localhost:3002. */
  mcpBaseUrl?: string;
  /** Optional override for the McpClientWrapper used (test seam). */
  clientFactory?: () => McpClientWrapper;
}

/**
 * Hard cap on the serialized byte size of a single tool call's arguments before
 * we forward them to the MCP server. A model that emits a multi-megabyte tool
 * payload would otherwise be captured and persisted verbatim, blowing up the
 * row size and (for any future multi-turn loop) the context + cost. Env-
 * overridable; default 256 KiB.
 *
 * N8 — naming caveat: the env var is `EVAL_MAX_TOOL_RESULT_BYTES` ("result"),
 * but it actually caps the tool-call *args* the model produces, not a tool's
 * return value. The name is kept for back-compat (an existing deploy may set
 * it); read this comment, not the var name, for what it controls. If a separate
 * result cap is ever needed, add a distinct `EVAL_MAX_TOOL_RESULT_BYTES_RESULT`
 * rather than overloading this one.
 */
export function maxToolArgsBytes(): number {
  const raw = process.env.EVAL_MAX_TOOL_RESULT_BYTES;
  if (raw === undefined || raw === '') return 256 * 1024;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 256 * 1024;
}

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
    const { sessionToken, sessionUrl, sessionHmac } = this.mcp.open(
      cellId,
      snap.tools,
    );
    const client = opts.clientFactory
      ? opts.clientFactory()
      : new McpClientWrapper();
    const mcpBaseUrl =
      opts.mcpBaseUrl ?? `http://localhost:${process.env.PORT ?? '3002'}`;

    let providerStatus: EvalRunCellStatusENUM = EvalRunCellStatusENUM.RUNNING;
    let errorCode: string | null = null;
    let errorMessage: string | null = null;
    let driverResult: Awaited<ReturnType<LLMDriver['invoke']>> | null = null;
    // eval-svc-02-F4: the captured tool call must be read off the registry
    // BEFORE this.mcp.close() tears the session down. It is read inside the
    // outer finally (right before close) so it survives even when connect()
    // throws, instead of in the old post-finally body that connect() bypassed.
    let captured: ReturnType<McpSessionRegistry['getCaptureByToken']>;
    const abort = new AbortController();
    const timeoutMs = opts.timeoutMs ?? EVAL_CELL_TIMEOUT_MS;
    const timer = setTimeout(() => abort.abort(), timeoutMs);

    // eval-svc-02-F4: outer try/finally guarantees this.mcp.close(sessionToken)
    // runs even when client.connect() (loopback HTTP, the most likely thrower)
    // fails — previously the close lived after the inner finally and a connect
    // error propagated past it, leaking the opened MCP Server + registry session
    // + HTTP transport for the life of the process.
    try {
      try {
        await client.connect(sessionUrl, mcpBaseUrl, sessionHmac);

        try {
          driverResult = await opts.driver.invoke({
            systemPrompt: snap.systemPrompt,
            userPrompt: snap.userPrompt,
            tools: snap.tools,
            modelId: opts.modelId,
            timeoutMs,
            forceToolUse: opts.forceToolUse ?? 'ANY',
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
            // F2: `e` may be a nullish/non-Error rejection (a driver can
            // reject with anything) — `instanceof` check first so a bare
            // `.message` access never throws and escapes this defensive catch.
            errorMessage =
              e instanceof Error ? e.message : 'unknown driver failure';
            providerStatus = EvalRunCellStatusENUM.ERRORED;
          }
        }

        if (driverResult && driverResult.toolCalls.length > 0) {
          const call = driverResult.toolCalls[0];
          const argsBytes = Buffer.byteLength(
            JSON.stringify(call.args ?? {}),
            'utf8',
          );
          const cap = maxToolArgsBytes();
          if (call.malformed) {
            // H7: the model emitted unparseable / non-object tool args. Flag it
            // rather than scoring an empty-args call as a legitimate {} payload.
            errorCode = 'MALFORMED_TOOL_ARGS';
            errorMessage =
              'tool call args were unparseable JSON or not a JSON object';
            providerStatus = EvalRunCellStatusENUM.ERRORED;
          } else if (argsBytes > cap) {
            errorCode = 'TOOL_ARGS_TOO_LARGE';
            errorMessage = `tool call args ${argsBytes} bytes exceed cap ${cap} bytes`;
            providerStatus = EvalRunCellStatusENUM.ERRORED;
          } else {
            try {
              // H6: pass the cell's abort signal so a wedged tool call is
              // bounded by the same wall-clock timeout that aborts the driver.
              await client.callTool(call, abort.signal);
            } catch (e) {
              errorCode = 'MCP_SESSION_LOST';
              // F2: same nullish/non-Error rejection hazard as the driver
              // catch above.
              errorMessage = e instanceof Error ? e.message : String(e);
              providerStatus = EvalRunCellStatusENUM.ERRORED;
            }
          }
        } else if (
          driverResult &&
          driverResult.toolCalls.length === 0 &&
          errorCode === null
        ) {
          if (opts.forceToolUse === 'AUTO') {
            // F1/N7: in 'AUTO' mode the model is allowed to decline a tool
            // call, so 0 tool calls is the CORRECT outcome, not a failure.
            // Leave errorCode null and use the same status a normal
            // completed cell gets — providerStatus is left at its RUNNING
            // initializer (see top of function); PASSED/FAILED grading for
            // a completed cell happens downstream of CellLoop (this file's
            // header docstring), not inside it. Only 'ANY' (the default)
            // treats a tool-less response as NO_TOOL_CALL/FAILED below.
            providerStatus = EvalRunCellStatusENUM.RUNNING;
          } else {
            // Phase B: a tool-less response that was truncated at the output
            // cap ('length') or refused ('refusal') is an infra/cap artifact,
            // not a genuine "model declined to call a tool" miss — bucket it
            // ERRORED, not FAILED. A model that completed ('stop') without a
            // tool call is a real NO_TOOL_CALL failure.
            const truncationCode = truncationErrorCodeForFinishReason(
              driverResult.finishReason,
            );
            if (truncationCode) {
              errorCode = truncationCode;
              errorMessage =
                truncationCode === 'MODEL_OUTPUT_TRUNCATED'
                  ? 'model output was truncated at the output-token cap (finishReason: length)'
                  : 'model refused to answer (finishReason: refusal)';
              providerStatus = EvalRunCellStatusENUM.ERRORED;
            } else {
              errorCode = 'NO_TOOL_CALL';
              errorMessage = 'LLM responded but called no tool';
              providerStatus = EvalRunCellStatusENUM.FAILED;
            }
          }
        }
      } finally {
        clearTimeout(timer);
        try {
          await client.close();
        } catch {
          // best-effort
        }
      }
    } finally {
      // H19: look the capture up by the sessionToken we already hold — O(1) and
      // unambiguous, vs the old O(n) cellId scan that could return another
      // session's capture when a retry reused the cellId. Read here, in the
      // outer finally, BEFORE close() drops the registry session.
      captured = this.registry.getCaptureByToken(sessionToken);
      // M1: close() is now async — it tears down the controller-owned HTTP
      // transport before dropping the Server + registry session. Best-effort: a
      // teardown failure must not mask the cell's actual result. eval-svc-02-F4:
      // runs unconditionally so a connect() failure can no longer leak the
      // session.
      try {
        await this.mcp.close(sessionToken);
      } catch {
        // best-effort
      }
    }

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
      provider: opts.driver.provider,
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
