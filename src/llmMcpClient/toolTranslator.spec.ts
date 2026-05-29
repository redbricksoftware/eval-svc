import {
  toAnthropicTools,
  extractAnthropicToolCalls,
  toOpenAITools,
  extractOpenAIToolCalls,
  toGeminiTools,
  extractGeminiToolCalls,
  toOpenAICompatibleTools,
  extractOpenAICompatibleToolCalls,
} from './toolTranslator.js';
import type { McpToolDef } from './types.js';

const tools: McpToolDef[] = [
  {
    name: 'create_invoice',
    description: 'Creates an invoice',
    inputSchema: {
      type: 'object',
      properties: {
        customer_name: { type: 'string' },
        amount_usd: { type: 'number' },
      },
      required: ['customer_name', 'amount_usd'],
    },
  },
];

describe('toolTranslator', () => {
  describe('Anthropic', () => {
    it('translates MCP tool defs to Anthropic format', () => {
      const out = toAnthropicTools(tools);
      expect(out).toEqual([
        {
          name: 'create_invoice',
          description: 'Creates an invoice',
          input_schema: tools[0].inputSchema,
        },
      ]);
    });

    it('extracts tool_use blocks from Anthropic raw response', () => {
      const raw = {
        content: [
          { type: 'text', text: 'reasoning…' },
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'create_invoice',
            input: { customer_name: 'Acme', amount_usd: 100 },
          },
        ],
      };
      const calls = extractAnthropicToolCalls(raw);
      expect(calls).toEqual([
        {
          name: 'create_invoice',
          args: { customer_name: 'Acme', amount_usd: 100 },
        },
      ]);
    });

    it('returns [] when Anthropic response has no tool_use', () => {
      expect(
        extractAnthropicToolCalls({
          content: [{ type: 'text', text: 'no tool' }],
        }),
      ).toEqual([]);
    });
  });

  describe('OpenAI Responses API', () => {
    it('translates MCP defs to OpenAI tool format', () => {
      const out = toOpenAITools(tools);
      expect(out).toEqual([
        {
          type: 'function',
          name: 'create_invoice',
          description: 'Creates an invoice',
          parameters: tools[0].inputSchema,
        },
      ]);
    });

    it('extracts function_call items from OpenAI Responses output', () => {
      const raw = {
        output: [
          {
            type: 'function_call',
            name: 'create_invoice',
            arguments: '{"customer_name":"Acme","amount_usd":100}',
          },
        ],
      };
      const calls = extractOpenAIToolCalls(raw);
      expect(calls).toEqual([
        {
          name: 'create_invoice',
          args: { customer_name: 'Acme', amount_usd: 100 },
        },
      ]);
    });
  });

  describe('Gemini', () => {
    it('translates MCP defs to Gemini functionDeclarations', () => {
      const out = toGeminiTools(tools);
      expect(out).toEqual([
        {
          functionDeclarations: [
            {
              name: 'create_invoice',
              description: 'Creates an invoice',
              parameters: tools[0].inputSchema,
            },
          ],
        },
      ]);
    });

    it('extracts functionCall parts from Gemini candidates', () => {
      const raw = {
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: {
                    name: 'create_invoice',
                    args: { customer_name: 'Acme', amount_usd: 100 },
                  },
                },
              ],
            },
          },
        ],
      };
      const calls = extractGeminiToolCalls(raw);
      expect(calls).toEqual([
        {
          name: 'create_invoice',
          args: { customer_name: 'Acme', amount_usd: 100 },
        },
      ]);
    });
  });

  describe('OpenAI-compatible (Ollama)', () => {
    it('translates MCP defs to Chat Completions tool format', () => {
      const out = toOpenAICompatibleTools(tools);
      expect(out).toEqual([
        {
          type: 'function',
          function: {
            name: 'create_invoice',
            description: 'Creates an invoice',
            parameters: tools[0].inputSchema,
          },
        },
      ]);
    });

    it('extracts choices[0].message.tool_calls', () => {
      const raw = {
        choices: [
          {
            message: {
              tool_calls: [
                {
                  id: 'tc_1',
                  type: 'function',
                  function: {
                    name: 'create_invoice',
                    arguments: '{"customer_name":"Acme"}',
                  },
                },
              ],
            },
          },
        ],
      };
      const calls = extractOpenAICompatibleToolCalls(raw);
      expect(calls).toEqual([
        { name: 'create_invoice', args: { customer_name: 'Acme' } },
      ]);
    });

    it('returns [] when no tool_calls present', () => {
      expect(
        extractOpenAICompatibleToolCalls({
          choices: [{ message: { content: 'hi' } }],
        }),
      ).toEqual([]);
    });
  });
});
