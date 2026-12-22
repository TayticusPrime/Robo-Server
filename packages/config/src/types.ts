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

/** A STUN or TURN server, as in the WebRTC RTCIceServer dictionary. */
export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** Settings shared by robot-nodes and control-nodes. */
export interface ClientConfig {
  brokerUrl?: string;
  requestTimeoutMs?: number;
  reconnect?: ReconnectConfig;
  /** Added after the broker's servers. */
  iceServers?: IceServerConfig[];
  /** Default true. */
  useBrokerIceServers?: boolean;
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
  /** Handed to every endpoint at registration. */
  iceServers?: IceServerConfig[];
}

/** See @roboserver/security. Off by default. */
export interface SecurityConfig {
  enabled?: boolean;
  /** Development only: trusted identities, allow-all access, real session tokens. */
  insecureDev?: boolean;
  requireTls?: boolean;
  /** Broker: JSON rule file for RuleAuthorizer, relative to the config file. */
  rulesFile?: string;
  sessionTokenTtlSec?: number;
  clockSkewSec?: number;
}

export interface RoboServerConfig {
  /** Path or URL of the JSON Schema, for editor autocomplete. Ignored at runtime. */
  $schema?: string;
  /**
   * Named values used as `${name}` in any string in this file, e.g. `"host": "robots.example.com"`
   * with `"brokerUrl": "ws://${host}:8080"`. Replaced when the file is validated.
   */
  vars?: Record<string, string>;
  /** Shared by whichever role reads this file. */
  security?: SecurityConfig;
  broker?: BrokerConfig;
  /** Defaults for both `robot` and `control`. */
  client?: ClientConfig;
  robot?: RobotConfig;
  control?: ControlConfig;
}

export type ConfigSection = 'security' | 'broker' | 'client' | 'robot' | 'control';
