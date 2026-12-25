import {
  EvalOutputEnforcementENUM,
  EvalOutputFormatENUM,
} from '@redbricksoftware/eval-svc-sdk/types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isObjectSchemaNode(node: Record<string, unknown>): boolean {
  if (node.type === 'object') return true;
  if (Array.isArray(node.type) && node.type.includes('object')) return true;
  return isRecord(node.properties);
}

function normalizeNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => normalizeNode(item));
  }
  if (!isRecord(node)) {
    return node;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'properties' && isRecord(v)) {
      const nextProps: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(v)) {
        nextProps[propKey] = normalizeNode(propVal);
      }
      out[k] = nextProps;
    } else if (
      k === 'items' ||
      k === 'prefixItems' ||
      k === 'anyOf' ||
      k === 'oneOf' ||
      k === 'allOf' ||
      k === '$defs' ||
      k === 'definitions'
    ) {
      if (k === '$defs' || k === 'definitions') {
        if (isRecord(v)) {
          const nextDefs: Record<string, unknown> = {};
          for (const [defKey, defVal] of Object.entries(v)) {
            nextDefs[defKey] = normalizeNode(defVal);
          }
          out[k] = nextDefs;
        } else {
          out[k] = v;
        }
      } else {
        out[k] = normalizeNode(v);
      }
    } else {
      out[k] = v;
    }
  }

  if (isObjectSchemaNode(out) && out.additionalProperties === undefined) {
    out.additionalProperties = false;
  }
  return out;
}

/**
 * Deep-clones a JSON Schema and recursively adds `additionalProperties: false`
 * to object nodes that do not already specify it (required by Anthropic strict
 * `output_config.format.json_schema`).
 */
export function normalizeSchemaForStrictOutput(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return normalizeNode(schema) as Record<string, unknown>;
}

function isNodeStrict(node: unknown): boolean {
  if (Array.isArray(node)) {
    return node.every((item) => isNodeStrict(item));
  }
  if (!isRecord(node)) {
    return true;
  }

  if (isRecord(node.properties)) {
    if (node.additionalProperties !== false) return false;
    const required = Array.isArray(node.required)
      ? new Set(
          node.required.filter(
            (item): item is string => typeof item === 'string',
          ),
        )
      : new Set<string>();
    for (const key of Object.keys(node.properties)) {
      if (!required.has(key)) return false;
      if (!isNodeStrict(node.properties[key])) return false;
    }
  }

  for (const key of ['items', 'prefixItems', 'anyOf', 'oneOf', 'allOf']) {
    if (node[key] !== undefined && !isNodeStrict(node[key])) return false;
  }
  for (const key of ['$defs', 'definitions']) {
    if (isRecord(node[key])) {
      for (const defVal of Object.values(node[key])) {
        if (!isNodeStrict(defVal)) return false;
      }
    }
  }
  return true;
}

/**
 * Returns true iff every object node with `properties` sets
 * `additionalProperties: false` and lists every property key in `required`.
 * Used to decide OpenAI Responses API `strict: true | false`.
 */
export function isStrictJsonSchema(schema: Record<string, unknown>): boolean {
  return isNodeStrict(schema);
}

/**
 * Appends optional output schema / illustrative sample instructions to the
 * prompt according to `outputFormat` and `outputEnforcement`.
 */
export function applyOutputContractToPrompt(opts: {
  userPrompt: string;
  outputFormat: EvalOutputFormatENUM;
  outputSchema: Record<string, unknown> | null;
  outputSample: string | null;
  outputEnforcement: EvalOutputEnforcementENUM;
}): string {
  const {
    userPrompt,
    outputFormat,
    outputSchema,
    outputSample,
    outputEnforcement,
  } = opts;

  if (outputEnforcement === EvalOutputEnforcementENUM.NONE) {
    return userPrompt;
  }

  const sections: string[] = [];
  const trimmedSample = outputSample?.trim() ? outputSample.trim() : null;

  if (outputEnforcement === EvalOutputEnforcementENUM.PROMPT) {
    if (outputFormat === EvalOutputFormatENUM.JSON) {
      if (outputSchema) {
        sections.push(
          `Respond with valid JSON matching this JSON Schema:\n\`\`\`json\n${JSON.stringify(outputSchema, null, 2)}\n\`\`\``,
        );
      }
      if (trimmedSample) {
        sections.push(
          `Example output shape (values are illustrative placeholders):\n\`\`\`json\n${trimmedSample}\n\`\`\``,
        );
      }
    } else if (outputFormat === EvalOutputFormatENUM.XML) {
      if (trimmedSample) {
        sections.push(
          `Respond with valid XML matching this template (values are illustrative placeholders):\n\`\`\`xml\n${trimmedSample}\n\`\`\``,
        );
      } else {
        sections.push('Respond with valid XML.');
      }
    } else if (trimmedSample) {
      sections.push(
        `Follow this sample output format (values are illustrative placeholders):\n\`\`\`\n${trimmedSample}\n\`\`\``,
      );
    }
  } else if (outputEnforcement === EvalOutputEnforcementENUM.NATIVE) {
    if (trimmedSample) {
      const lang =
        outputFormat === EvalOutputFormatENUM.JSON
          ? 'json'
          : outputFormat === EvalOutputFormatENUM.XML
            ? 'xml'
            : '';
      sections.push(
        `Example output shape (values are illustrative placeholders):\n\`\`\`${lang}\n${trimmedSample}\n\`\`\``,
      );
    }
  }

  if (sections.length === 0) return userPrompt;
  return `${userPrompt}\n\n${sections.join('\n\n')}`;
}
