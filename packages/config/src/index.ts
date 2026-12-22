// Runtime-neutral entry: works in browsers and Node. File loading is in '@roboserver/config/node'.
export * from './types.js';
export { ConfigError, parseConfig, validateConfig, validateSection, VAR_NAME_PATTERN, type ConfigIssue } from './validate.js';
export {
  resolveBrokerConfig,
  resolveControlConfig,
  resolveRobotConfig,
  resolveSecurityConfig,
  type ResolvedControlConfig,
  type ResolvedSecurityConfig,
  type ResolvedRobotConfig,
} from './resolve.js';
export { buildConfigJsonSchema } from './schema.js';
export { SECTION_SPECS, type FieldSpec } from './spec.js';
