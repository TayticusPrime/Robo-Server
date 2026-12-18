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
    case 'freeObject':
      return { ...base, type: 'object' };
    case 'object':
      return objectSchema(spec.fields, base);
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
      ...(sections.properties as JsonSchema),
    },
  };
}
