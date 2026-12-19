import { SECTION_SPECS, type FieldSpec } from './spec.js';
import type { ConfigSection, RoboServerConfig } from './types.js';

export interface ConfigIssue {
  /** Dotted path to the offending key, e.g. "broker.graceMs". */
  path: string;
  message: string;
}

/** Thrown when a config is invalid. `issues` lists every problem found, not only the first. */
export class ConfigError extends Error {
  readonly issues: ConfigIssue[];
  readonly source: string | undefined;

  constructor(issues: ConfigIssue[], source?: string) {
    const where = source ? ` in ${source}` : '';
    const list = issues.map((i) => `  - ${i.path || '(root)'}: ${i.message}`).join('\n');
    super(`Invalid RoboServer config${where}:\n${list}`);
    this.name = 'ConfigError';
    this.issues = issues;
    this.source = source;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function join(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

function checkField(spec: FieldSpec, value: unknown, path: string, issues: ConfigIssue[]): void {
  const fail = (message: string): void => {
    issues.push({ path, message });
  };
  switch (spec.kind) {
    case 'string':
      if (typeof value !== 'string') return fail('must be a string');
      if (spec.minLength !== undefined && value.length < spec.minLength) return fail(`must be at least ${spec.minLength} characters`);
      if (spec.maxLength !== undefined && value.length > spec.maxLength) return fail(`must be at most ${spec.maxLength} characters`);
      if (spec.pattern && !spec.pattern.test(value)) return fail(`must be ${spec.patternHint ?? `a match for ${spec.pattern}`}`);
      return;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) return fail('must be an integer');
      if (spec.minimum !== undefined && value < spec.minimum) return fail(`must be >= ${spec.minimum}`);
      if (spec.maximum !== undefined && value > spec.maximum) return fail(`must be <= ${spec.maximum}`);
      return;
    case 'boolean':
      if (typeof value !== 'boolean') fail('must be true or false');
      return;
    case 'enum':
      if (typeof value !== 'string' || !spec.values.includes(value)) fail(`must be one of: ${spec.values.join(', ')}`);
      return;
    case 'stringArray':
      if (!Array.isArray(value)) return fail('must be an array of strings');
      if (spec.maxItems !== undefined && value.length > spec.maxItems) return fail(`must have at most ${spec.maxItems} items`);
      value.forEach((item, i) => {
        if (typeof item !== 'string' || item.length === 0) issues.push({ path: `${path}[${i}]`, message: 'must be a non-empty string' });
        else if (spec.itemMaxLength !== undefined && item.length > spec.itemMaxLength) {
          issues.push({ path: `${path}[${i}]`, message: `must be at most ${spec.itemMaxLength} characters` });
        }
      });
      return;
    case 'stringOrStringArray': {
      const items = typeof value === 'string' ? [value] : Array.isArray(value) ? value : null;
      if (!items || items.length === 0) return fail('must be a string or a non-empty array of strings');
      items.forEach((item, i) => {
        const at = typeof value === 'string' ? path : `${path}[${i}]`;
        if (typeof item !== 'string') issues.push({ path: at, message: 'must be a string' });
        else if (spec.pattern && !spec.pattern.test(item)) issues.push({ path: at, message: `must be ${spec.patternHint ?? `a match for ${spec.pattern}`}` });
      });
      return;
    }
    case 'freeObject':
      if (!isObject(value)) fail('must be an object');
      return;
    case 'object':
      checkObject(spec.fields, value, path, issues);
      if (isObject(value)) {
        for (const key of spec.required ?? []) if (value[key] === undefined) issues.push({ path: join(path, key), message: 'required' });
      }
      return;
    case 'objectArray':
      if (!Array.isArray(value)) return fail('must be an array');
      if (spec.maxItems !== undefined && value.length > spec.maxItems) return fail(`must have at most ${spec.maxItems} items`);
      value.forEach((item, i) => checkField(spec.item, item, `${path}[${i}]`, issues));
      return;
  }
}

function checkObject(
  fields: Record<string, FieldSpec>,
  value: unknown,
  path: string,
  issues: ConfigIssue[],
  allowedExtra: readonly string[] = [],
): void {
  if (!isObject(value)) {
    issues.push({ path, message: 'must be an object' });
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (child === undefined) continue;
    const spec = fields[key];
    if (spec) checkField(spec, child, join(path, key), issues);
    else if (!allowedExtra.includes(key)) {
      // Unknown keys are errors so typos like "graceMS" don't silently fall back to defaults.
      issues.push({ path: join(path, key), message: `unknown key (allowed: ${Object.keys(fields).join(', ')})` });
    }
  }
}

/** Names allowed in `vars` and in `${name}` references. */
export const VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VAR_REFERENCE = /\$(\$)?\{([^}]*)\}/g;

function checkVars(value: unknown, issues: ConfigIssue[]): Record<string, string> {
  if (value === undefined) return {};
  if (!isObject(value)) {
    issues.push({ path: 'vars', message: 'must be an object of string values' });
    return {};
  }
  const vars: Record<string, string> = {};
  for (const [name, v] of Object.entries(value)) {
    if (!VAR_NAME_PATTERN.test(name)) {
      issues.push({ path: `vars.${name}`, message: 'name must be letters, digits or _, not starting with a digit' });
    } else if (typeof v !== 'string') {
      issues.push({ path: `vars.${name}`, message: 'must be a string' });
    } else {
      vars[name] = v;
    }
  }
  return vars;
}

/** Replace `${name}` in every string with `vars[name]`. `$${` gives a literal `${`. */
function expand(value: unknown, vars: Record<string, string>, path: string, issues: ConfigIssue[]): unknown {
  if (typeof value === 'string') {
    return value.replace(VAR_REFERENCE, (match: string, escaped: string | undefined, name: string) => {
      if (escaped) return match.slice(1);
      const replacement = vars[name];
      if (replacement !== undefined) return replacement;
      issues.push({ path, message: `unknown variable "${name}" (define it in "vars")` });
      return match;
    });
  }
  if (Array.isArray(value)) return value.map((item, i) => expand(item, vars, `${path}[${i}]`, issues));
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, expand(v, vars, join(path, key), issues)]));
  }
  return value;
}

/**
 * Check a whole config object. `${name}` references are replaced with values from the top-level
 * `vars` first. Returns the expanded config, or throws ConfigError listing every problem.
 */
export function validateConfig(value: unknown, source?: string): RoboServerConfig {
  if (!isObject(value)) throw new ConfigError([{ path: '', message: 'must be an object' }], source);
  const issues: ConfigIssue[] = [];

  const vars = checkVars(value.vars, issues);
  const expanded: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    expanded[key] = key === 'vars' || key === '$schema' ? v : expand(v, vars, key, issues);
  }

  const sections = Object.fromEntries(Object.entries(SECTION_SPECS)) as Record<string, FieldSpec>;
  checkObject(sections, expanded, '', issues, ['$schema', 'vars']);
  if (expanded.$schema !== undefined && typeof expanded.$schema !== 'string') {
    issues.push({ path: '$schema', message: 'must be a string' });
  }
  if (issues.length > 0) throw new ConfigError(issues, source);
  return expanded as RoboServerConfig;
}

/** Check one section, e.g. overrides built from command-line flags. */
export function validateSection(section: ConfigSection, value: unknown, source?: string): void {
  const issues: ConfigIssue[] = [];
  checkObject(SECTION_SPECS[section].fields, value, section, issues);
  if (issues.length > 0) throw new ConfigError(issues, source);
}

/** Parse JSON text and validate it. */
export function parseConfig(text: string, source?: string): RoboServerConfig {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new ConfigError([{ path: '', message: `not valid JSON: ${(err as Error).message}` }], source);
  }
  return validateConfig(value, source);
}
