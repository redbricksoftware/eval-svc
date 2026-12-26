import {
  EvalOutputEnforcementENUM,
  EvalOutputFormatENUM,
} from '@redbricksoftware/eval-svc-sdk/types';
import {
  applyOutputContractToPrompt,
  isStrictJsonSchema,
  normalizeSchemaForStrictOutput,
} from './output-contract.js';

describe('output-contract helpers', () => {
  describe('normalizeSchemaForStrictOutput', () => {
    it('adds additionalProperties: false recursively without mutating input', () => {
      const input: Record<string, unknown> = {
        type: 'object',
        properties: {
          customer: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: { sku: { type: 'string' } },
            },
          },
        },
      };
      const normalized = normalizeSchemaForStrictOutput(input);
      expect(input.additionalProperties).toBeUndefined();
      expect(normalized.additionalProperties).toBe(false);
      const props = normalized.properties as Record<string, unknown>;
      const items = props.items as Record<string, unknown>;
      const itemSchema = items.items as Record<string, unknown>;
      expect(itemSchema.additionalProperties).toBe(false);
    });

    it('preserves explicit additionalProperties values', () => {
      const normalized = normalizeSchemaForStrictOutput({
        type: 'object',
        properties: { a: { type: 'string' } },
        additionalProperties: true,
      });
      expect(normalized.additionalProperties).toBe(true);
    });

    it('recursively normalizes $defs, definitions, and union/array type object nodes', () => {
      const normalized = normalizeSchemaForStrictOutput({
        type: ['object', 'null'],
        properties: {
          ref: { $ref: '#/$defs/item' },
        },
        $defs: {
          item: {
            type: 'object',
            properties: { id: { type: 'string' } },
          },
        },
        definitions: {
          legacy: {
            type: 'object',
            properties: { flag: { type: 'boolean' } },
          },
        },
        anyOf: [{ type: 'object', properties: { x: { type: 'number' } } }],
      });
      expect(normalized.additionalProperties).toBe(false);
      const defs = normalized.$defs as Record<string, Record<string, unknown>>;
      const legacy = normalized.definitions as Record<
        string,
        Record<string, unknown>
      >;
      const anyOf = normalized.anyOf as Array<Record<string, unknown>>;
      expect(defs.item.additionalProperties).toBe(false);
      expect(legacy.legacy.additionalProperties).toBe(false);
      expect(anyOf[0].additionalProperties).toBe(false);
    });
  });

  describe('isStrictJsonSchema', () => {
    it('returns true when all object nodes set additionalProperties: false and require all keys', () => {
      expect(
        isStrictJsonSchema({
          type: 'object',
          properties: {
            customer: { type: 'string' },
            amount: { type: 'number' },
          },
          required: ['customer', 'amount'],
          additionalProperties: false,
        }),
      ).toBe(true);
    });

    it('returns false when additionalProperties is omitted or a property is not required', () => {
      expect(
        isStrictJsonSchema({
          type: 'object',
          properties: { a: { type: 'string' }, b: { type: 'number' } },
          required: ['a'],
          additionalProperties: false,
        }),
      ).toBe(false);
      expect(
        isStrictJsonSchema({
          type: 'object',
          properties: { a: { type: 'string' } },
          required: ['a'],
        }),
      ).toBe(false);
      expect(
        isStrictJsonSchema({
          type: 'object',
          properties: { a: { type: 'string' } },
          required: ['a'],
          additionalProperties: false,
          $defs: {
            sub: {
              type: 'object',
              properties: { id: { type: 'string' } },
              additionalProperties: false,
            },
          },
        }),
      ).toBe(false);
      expect(
        isStrictJsonSchema({
          type: 'object',
          properties: { a: { type: 'string' } },
          required: ['a'],
          additionalProperties: false,
          anyOf: [{ type: 'object', properties: { x: { type: 'number' } } }],
        }),
      ).toBe(false);
    });
  });

  describe('applyOutputContractToPrompt', () => {
    it('returns prompt unchanged when enforcement is NONE', () => {
      const out = applyOutputContractToPrompt({
        userPrompt: 'Base prompt',
        outputFormat: EvalOutputFormatENUM.JSON,
        outputSchema: { type: 'object' },
        outputSample: '{"a":1}',
        outputEnforcement: EvalOutputEnforcementENUM.NONE,
      });
      expect(out).toBe('Base prompt');
    });

    it('appends JSON schema and illustrative sample in PROMPT mode', () => {
      const out = applyOutputContractToPrompt({
        userPrompt: 'Extract invoice',
        outputFormat: EvalOutputFormatENUM.JSON,
        outputSchema: {
          type: 'object',
          properties: { total: { type: 'number' } },
        },
        outputSample: '{"total": 100}',
        outputEnforcement: EvalOutputEnforcementENUM.PROMPT,
      });
      expect(out).toContain(
        'Respond with valid JSON matching this JSON Schema:',
      );
      expect(out).toContain('"total"');
      expect(out).toContain(
        'Example output shape (values are illustrative placeholders):',
      );
      expect(out).toContain('{"total": 100}');
    });

    it('appends XML template instructions in PROMPT mode', () => {
      const out = applyOutputContractToPrompt({
        userPrompt: 'Extract invoice',
        outputFormat: EvalOutputFormatENUM.XML,
        outputSchema: null,
        outputSample: '<invoice><customer>Example Co</customer></invoice>',
        outputEnforcement: EvalOutputEnforcementENUM.PROMPT,
      });
      expect(out).toContain('Respond with valid XML matching this template');
      expect(out).toContain('```xml');
      expect(out).toContain(
        '<invoice><customer>Example Co</customer></invoice>',
      );
    });

    it('appends only the illustrative sample in NATIVE mode (schema is sent natively)', () => {
      const out = applyOutputContractToPrompt({
        userPrompt: 'Extract invoice',
        outputFormat: EvalOutputFormatENUM.JSON,
        outputSchema: { type: 'object' },
        outputSample: '{"customer": "Example Co"}',
        outputEnforcement: EvalOutputEnforcementENUM.NATIVE,
      });
      expect(out).not.toContain('JSON Schema:');
      expect(out).toContain('Example output shape');
      expect(out).toContain('{"customer": "Example Co"}');
    });

    it('handles XML without sample and TEXT with sample across PROMPT and NATIVE modes', () => {
      expect(
        applyOutputContractToPrompt({
          userPrompt: 'Base',
          outputFormat: EvalOutputFormatENUM.XML,
          outputSchema: null,
          outputSample: '   ',
          outputEnforcement: EvalOutputEnforcementENUM.PROMPT,
        }),
      ).toContain('Respond with valid XML.');

      expect(
        applyOutputContractToPrompt({
          userPrompt: 'Base',
          outputFormat: EvalOutputFormatENUM.TEXT,
          outputSchema: null,
          outputSample: 'LINE 1',
          outputEnforcement: EvalOutputEnforcementENUM.PROMPT,
        }),
      ).toContain('Follow this sample output format');

      expect(
        applyOutputContractToPrompt({
          userPrompt: 'Base',
          outputFormat: EvalOutputFormatENUM.XML,
          outputSchema: null,
          outputSample: '<ok/>',
          outputEnforcement: EvalOutputEnforcementENUM.NATIVE,
        }),
      ).toContain('```xml');

      expect(
        applyOutputContractToPrompt({
          userPrompt: 'Base',
          outputFormat: EvalOutputFormatENUM.TEXT,
          outputSchema: null,
          outputSample: null,
          outputEnforcement: EvalOutputEnforcementENUM.NATIVE,
        }),
      ).toBe('Base');
    });
  });
});
