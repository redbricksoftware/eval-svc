import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import {
  EvalDriverResultDTO,
  EvalDriverTokensDTO,
  EvalToolCallDTO,
} from '../dto/eval-driver.dto.js';

/**
 * MCP tool definition as surfaced via tools/list. Matches the JSON-Schema
 * shape the MCP SDK uses, plus a `name` and `description`.
 */
export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * HTTP header carrying the per-session HMAC on every MCP request. Lives here
 * (not on the server service) so both the in-process client and the server
 * controller can reference it without coupling the client to the service.
 */
export const MCP_SESSION_HMAC_HEADER = 'x-mcp-session-hmac';

/**
 * Provider-agnostic driver options. Drivers translate to provider-native
 * shape internally.
 */
export interface DriverInvokeOpts {
  systemPrompt: string;
  userPrompt: string;
  tools: McpToolDef[];
  modelId: string;
  /** Wall-clock cap for the provider call. */
  timeoutMs: number;
  /** ANY = force the model to call a tool; AUTO = let the model decide. */
  forceToolUse: 'ANY' | 'AUTO';
  /**
   * N9: optional caller-owned cancellation. When omitted, the per-request
   * wall-clock (`timeoutMs`, composed via effectiveSignal in each driver) is the
   * sole cancellation source — callers that have no external abort to wire need
   * NOT pass a decorative `new AbortController().signal` that can never fire.
   */
  abortSignal?: AbortSignal;
  /** Provider API key resolved from env at call time. Undefined => driver throws PROVIDER_AUTH_FAIL up front. */
  apiKey?: string;
  /**
   * 'json' when the caller parses the answer as JSON. Only Ollama can be held to
   * it, and only without tools. Leave it out for text: the answer is graded as
   * the model writes it.
   */
  responseFormat?: 'json';
  /** Optional JSON Schema for native structured output enforcement (when tools is empty). */
  outputSchema?: Record<string, unknown>;
  /** For Ollama only — base URL of the local server. */
  baseUrl?: string;
  /**
   * Sampling temperature. The judge sets 0 for reproducible verdicts (H10).
   * Sent only where the provider and model accept it; Anthropic never does.
   * Undefined => provider default.
   */
  temperature?: number;
  /**
   * Deterministic sampling seed. Honored where the SDK supports it
   * (OpenAI / Gemini / Ollama); Anthropic has no seed parameter and ignores it.
   */
  seed?: number;
  /**
   * Optional multimodal image attachments. When omitted or empty, drivers keep
   * the exact text-only wire shape unchanged.
   */
  images?: Array<{ mimeType: string; dataBase64: string }>;
}

/**
 * Normalized finish reason for the model's turn, mapped from each provider's
 * raw stop/finish reason. eval-svc-LOCAL (NOT persisted, NOT in shared-dto):
 * a transient scoring signal the cell-scoring path reads to distinguish a
 * response that was truncated at the output cap (`length`) or refused
 * (`refusal`) — an infra/cap artifact scored ERRORED — from a genuine,
 * complete model answer (`stop`) that STAYS graded PASSED/FAILED.
 * `other` is the safe default for an absent/unrecognized raw reason (it never
 * redirects a FAILED to ERRORED).
 */
export type DriverFinishReason =
  'stop' | 'length' | 'refusal' | 'tool_use' | 'other';

export type DriverResult = EvalDriverResultDTO & {
  finishReason: DriverFinishReason;
};
export type ToolCall = EvalToolCallDTO;
export type Tokens = EvalDriverTokensDTO;

/**
 * Provider driver contract. One impl per EvalProviderENUM.
 *
 * Errors thrown from `invoke` should be DriverError subclasses (see errors.ts)
 * so the cell loop can map to the right errorCode in spec §12.1.
 */
export interface LLMDriver {
  readonly provider: EvalProviderENUM;
  invoke(opts: DriverInvokeOpts): Promise<DriverResult>;
}
