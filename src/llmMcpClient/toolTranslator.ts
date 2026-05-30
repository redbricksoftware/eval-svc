import type { McpToolDef, ToolCall } from './types.js';

/* ----- Anthropic ----- */

export function toAnthropicTools(tools: McpToolDef[]): unknown[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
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
      args: (b.input ?? {}) as Record<string, unknown>,
    }));
}

/* ----- OpenAI (Responses API) ----- */

export function toOpenAITools(tools: McpToolDef[]): unknown[] {
  return tools.map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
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
      args: parseJsonOrEmpty(o.arguments),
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
      args: p.functionCall!.args ?? {},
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
      args: parseJsonOrEmpty(c.function!.arguments),
    }));
}

function parseJsonOrEmpty(s: string | undefined): Record<string, unknown> {
  if (!s) return {};
  try {
    const v: unknown = JSON.parse(s);
    return typeof v === 'object' && v !== null
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
