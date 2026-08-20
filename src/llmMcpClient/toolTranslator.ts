import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import type { McpToolDef, ToolCall } from './types.js';

/* ----- Anthropic ----- */

// Typed to the SDK's Tool param so the driver call site no longer needs
// `as never` (M11). input_schema is JSON-schema; the MCP tool def carries an
// object schema, asserted once here to the SDK's InputSchema type.
export function toAnthropicTools(
  tools: McpToolDef[],
): Anthropic.Messages.Tool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema as Anthropic.Messages.Tool.InputSchema,
  }));
}

export function extractAnthropicToolCalls(raw: unknown): ToolCall[] {
  const r = raw as {
    content?: Array<{ type: string; name?: string; input?: unknown }>;
  };
  if (!r?.content) return [];
  return r.content
    .filter((b) => b.type === 'tool_use' && typeof b.name === 'string')
    .map((b) => ({
      name: b.name as string,
      ...normalizeArgsObject(b.input),
    }));
}

// eval-svc-03-F4: read the model's text straight from the untyped `raw` body —
// the sibling of extractAnthropicToolCalls for text blocks. The driver used to
// read text from the Zod-parsed response, which is null on a schema mismatch,
// so any parse failure (a renamed usage field, etc.) ALSO dropped the text.
// Walking `raw` here keeps the text surviving whenever the tool calls do.
export function extractAnthropicText(raw: unknown): string | null {
  const r = raw as {
    content?: Array<{ type: string; text?: unknown }>;
  };
  if (!r?.content) return null;
  const textBlock = r.content.find(
    (b) => b.type === 'text' && typeof b.text === 'string',
  );
  return textBlock ? (textBlock.text as string) : null;
}

/* ----- OpenAI (Responses API) ----- */

// Typed to the SDK's Responses function-tool param so the driver call site no
// longer needs `as never` (M11). `strict: null` opts out of strict-schema
// enforcement (the MCP schemas aren't authored for it).
export function toOpenAITools(
  tools: McpToolDef[],
): OpenAI.Responses.FunctionTool[] {
  return tools.map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
    strict: null,
  }));
}

export function extractOpenAIToolCalls(raw: unknown): ToolCall[] {
  const r = raw as {
    output?: Array<{ type: string; name?: string; arguments?: string }>;
  };
  if (!r?.output) return [];
  return r.output
    .filter((o) => o.type === 'function_call' && typeof o.name === 'string')
    .map((o) => ({
      name: o.name as string,
      ...parseToolArgs(o.arguments),
    }));
}

/* ----- Gemini ----- */

export function toGeminiTools(tools: McpToolDef[]): unknown[] {
  return [
    {
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      })),
    },
  ];
}

export function extractGeminiToolCalls(raw: unknown): ToolCall[] {
  const r = raw as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          functionCall?: { name: string; args: Record<string, unknown> };
        }>;
      };
    }>;
  };
  const parts = r?.candidates?.[0]?.content?.parts ?? [];
  return parts
    .filter((p) => p.functionCall && typeof p.functionCall.name === 'string')
    .map((p) => ({
      name: p.functionCall!.name,
      ...normalizeArgsObject(p.functionCall!.args),
    }));
}

/* ----- OpenAI-compatible (Ollama uses /v1/chat/completions) ----- */

export function toOpenAICompatibleTools(tools: McpToolDef[]): unknown[] {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
}

export function extractOpenAICompatibleToolCalls(raw: unknown): ToolCall[] {
  const r = raw as {
    choices?: Array<{
      message?: {
        tool_calls?: Array<{ function?: { name: string; arguments: string } }>;
      };
    }>;
  };
  const calls = r?.choices?.[0]?.message?.tool_calls ?? [];
  return calls
    .filter((c) => c.function && typeof c.function.name === 'string')
    .map((c) => ({
      name: c.function!.name,
      ...parseToolArgs(c.function!.arguments),
    }));
}

/**
 * Parses a JSON tool-args string, distinguishing three cases (H7):
 *  - no args (undefined/empty string) → `{ args: {}, malformed: false }`
 *  - unparseable JSON                 → `{ args: {}, malformed: true }`
 *  - parsed but not a JSON object     → `{ args: {}, malformed: true }`
 *  - valid object                     → `{ args: <obj>, malformed: false }`
 * A malformed call must NOT be silently scored as an empty-args call — the
 * `malformed` flag lets the cell loop flag it.
 */
export function parseToolArgs(s: string | undefined): {
  args: Record<string, unknown>;
  malformed: boolean;
} {
  if (s === undefined || s === '') return { args: {}, malformed: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(s);
  } catch {
    return { args: {}, malformed: true };
  }
  return normalizeArgsObject(parsed);
}

/**
 * Normalizes an already-decoded tool-args value to a plain object, flagging a
 * non-object (string/number/array/null) as malformed rather than coercing it
 * to `{}` silently (H7). `undefined`/`null` "no args" is treated as the empty
 * object and is NOT malformed.
 */
export function normalizeArgsObject(v: unknown): {
  args: Record<string, unknown>;
  malformed: boolean;
} {
  if (v === undefined || v === null) return { args: {}, malformed: false };
  if (typeof v === 'object' && !Array.isArray(v)) {
    return { args: v as Record<string, unknown>, malformed: false };
  }
  return { args: {}, malformed: true };
}
