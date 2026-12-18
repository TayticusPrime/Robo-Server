/**
 * Shape of a RoboServer config file. Every key is optional; anything missing uses the library default.
 * Keep in step with spec.ts, which drives validation and the JSON Schema.
 */

export type ConfigLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export interface ReconnectConfig {
  enabled?: boolean;
  initialDelayMs?: number;
  maxDelayMs?: number;
  /** Omit for unlimited. */
  maxAttempts?: number;
}

/** Settings shared by robot-nodes and control-nodes. */
export interface ClientConfig {
  brokerUrl?: string;
  requestTimeoutMs?: number;
  reconnect?: ReconnectConfig;
}

export interface RobotConfig extends ClientConfig {
  id?: string;
  name?: string;
  capabilities?: string[];
  meta?: Record<string, unknown>;
}

export interface ControlConfig extends ClientConfig {
  id?: string;
  name?: string;
  meta?: Record<string, unknown>;
  connectTimeoutMs?: number;
}

export interface BrokerConfig {
  port?: number;
  host?: string;
  heartbeatIntervalMs?: number;
  graceMs?: number;
  sessionRequestTimeoutMs?: number;
  maxMessageBytes?: number;
  logLevel?: ConfigLogLevel;
}

export interface RoboServerConfig {
  /** Path or URL of the JSON Schema, for editor autocomplete. Ignored at runtime. */
  $schema?: string;
  broker?: BrokerConfig;
  /** Defaults for both `robot` and `control`. */
  client?: ClientConfig;
  robot?: RobotConfig;
  control?: ControlConfig;
}

export type ConfigSection = 'broker' | 'client' | 'robot' | 'control';
