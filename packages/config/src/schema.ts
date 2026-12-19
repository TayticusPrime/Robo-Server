import { SECTION_SPECS, type FieldSpec } from './spec.js';

type JsonSchema = Record<string, unknown>;

function fieldSchema(spec: FieldSpec): JsonSchema {
  const base: JsonSchema = { description: spec.description };
  switch (spec.kind) {
    case 'string':
      return {
        ...base,
        type: 'string',
        ...(spec.minLength !== undefined && { minLength: spec.minLength }),
        ...(spec.maxLength !== undefined && { maxLength: spec.maxLength }),
        ...(spec.pattern && { pattern: spec.pattern.source }),
        ...(spec.default !== undefined && { default: spec.default }),
      };
    case 'integer':
      return {
        ...base,
        type: 'integer',
        ...(spec.minimum !== undefined && { minimum: spec.minimum }),
        ...(spec.maximum !== undefined && { maximum: spec.maximum }),
        ...(spec.default !== undefined && { default: spec.default }),
      };
    case 'boolean':
      return { ...base, type: 'boolean', ...(spec.default !== undefined && { default: spec.default }) };
    case 'enum':
      return { ...base, enum: [...spec.values], ...(spec.default !== undefined && { default: spec.default }) };
    case 'stringArray':
      return {
        ...base,
        type: 'array',
        items: { type: 'string', minLength: 1, ...(spec.itemMaxLength !== undefined && { maxLength: spec.itemMaxLength }) },
        ...(spec.maxItems !== undefined && { maxItems: spec.maxItems }),
      };
    case 'stringOrStringArray': {
      const str = { type: 'string', ...(spec.pattern && { pattern: spec.pattern.source }) };
      return { ...base, oneOf: [str, { type: 'array', items: str, minItems: 1 }] };
    }
    case 'freeObject':
      return { ...base, type: 'object' };
    case 'object':
      return { ...objectSchema(spec.fields, base), ...(spec.required && { required: [...spec.required] }) };
    case 'objectArray':
      return {
        ...base,
        type: 'array',
        items: fieldSchema(spec.item),
        ...(spec.maxItems !== undefined && { maxItems: spec.maxItems }),
      };
  }
}

function objectSchema(fields: Record<string, FieldSpec>, base: JsonSchema = {}): JsonSchema {
  return {
    ...base,
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(Object.entries(fields).map(([key, spec]) => [key, fieldSchema(spec)])),
  };
}

/** JSON Schema (draft 2020-12) for the config file, generated from the same spec the validator uses. */
export function buildConfigJsonSchema(): JsonSchema {
  const sections = objectSchema(SECTION_SPECS);
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'RoboServer configuration',
    description: 'Settings for the RoboServer broker, robot-nodes, and control-nodes. Every key is optional.',
    ...sections,
    properties: {
      $schema: { type: 'string', description: 'Path or URL of this schema, for editor autocomplete.' },
      vars: {
        type: 'object',
        description: 'Named values. Any string in this file can use ${name}, e.g. "ws://${host}:8080". Write $${ for a literal ${.',
        propertyNames: { pattern: '^[A-Za-z_][A-Za-z0-9_]*$' },
        additionalProperties: { type: 'string' },
      },
      ...(sections.properties as JsonSchema),
    },
  };
}
