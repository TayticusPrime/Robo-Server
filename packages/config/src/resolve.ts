import { DEFAULT_CLOCK_SKEW_SEC, DEFAULT_SESSION_TOKEN_TTL_SEC } from '@roboserver/protocol';
import { ConfigError, validateSection } from './validate.js';
import type { BrokerConfig, ClientConfig, ControlConfig, RoboServerConfig, RobotConfig, SecurityConfig } from './types.js';

/** Robot settings ready to pass to `new RobotNode(...)`. */
export type ResolvedRobotConfig = RobotConfig & { brokerUrl: string; id: string };

/** Control settings ready to pass to `new ControlNode(...)`. */
export type ResolvedControlConfig = ControlConfig & { brokerUrl: string };

/** Drop keys whose value is undefined, so unset overrides don't erase file values. */
function defined<T extends object>(value: T | undefined): Partial<T> {
  if (!value) return {};
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Layer client defaults, then the role section, then code or command-line overrides. */
function mergeClient<T extends ClientConfig>(...layers: (T | ClientConfig | undefined)[]): T {
  const result: Record<string, unknown> = {};
  let reconnect: Record<string, unknown> | undefined;
  for (const layer of layers) {
    const { reconnect: r, ...rest } = defined(layer);
    Object.assign(result, rest);
    if (r) reconnect = { ...reconnect, ...defined(r) };
  }
  if (reconnect) result.reconnect = reconnect;
  return result as T;
}

/**
 * Robot settings: `client` defaults, overridden by `robot`, overridden by `overrides`.
 * Throws ConfigError if brokerUrl or id is missing after merging.
 */
export function resolveRobotConfig(config: RoboServerConfig, overrides?: RobotConfig): ResolvedRobotConfig {
  if (overrides) validateSection('robot', defined(overrides), 'overrides');
  const merged = mergeClient<RobotConfig>(config.client, config.robot, overrides);
  const missing = [];
  if (!merged.brokerUrl) missing.push({ path: 'robot.brokerUrl', message: 'required (set robot.brokerUrl or client.brokerUrl)' });
  if (!merged.id) missing.push({ path: 'robot.id', message: 'required' });
  if (missing.length > 0) throw new ConfigError(missing);
  return merged as ResolvedRobotConfig;
}

/**
 * Control settings: `client` defaults, overridden by `control`, overridden by `overrides`.
 * Throws ConfigError if brokerUrl is missing after merging.
 */
export function resolveControlConfig(config: RoboServerConfig, overrides?: ControlConfig): ResolvedControlConfig {
  if (overrides) validateSection('control', defined(overrides), 'overrides');
  const merged = mergeClient<ControlConfig>(config.client, config.control, overrides);
  if (!merged.brokerUrl) {
    throw new ConfigError([{ path: 'control.brokerUrl', message: 'required (set control.brokerUrl or client.brokerUrl)' }]);
  }
  return merged as ResolvedControlConfig;
}

/** Broker settings: `broker` section overridden by `overrides`. Ready to pass to `startBroker(...)`. */
export function resolveBrokerConfig(config: RoboServerConfig, overrides?: BrokerConfig): BrokerConfig {
  if (overrides) validateSection('broker', defined(overrides), 'overrides');
  return { ...defined(config.broker), ...defined(overrides) };
}

/** Security settings with defaults filled in. */
export type ResolvedSecurityConfig = Required<Omit<SecurityConfig, 'rulesFile'>> & Pick<SecurityConfig, 'rulesFile'>;

/** The `security` section with defaults filled in. With no section, security is off. */
export function resolveSecurityConfig(config: RoboServerConfig, overrides?: SecurityConfig): ResolvedSecurityConfig {
  if (overrides) validateSection('security', defined(overrides), 'overrides');
  return {
    enabled: false,
    insecureDev: false,
    requireTls: false,
    sessionTokenTtlSec: DEFAULT_SESSION_TOKEN_TTL_SEC,
    clockSkewSec: DEFAULT_CLOCK_SKEW_SEC,
    ...defined(config.security),
    ...defined(overrides),
  };
}
