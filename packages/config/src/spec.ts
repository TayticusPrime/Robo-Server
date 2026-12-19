import {
  DEFAULT_BROKER_PORT,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_GRACE_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_RECONNECT_INITIAL_DELAY_MS,
  DEFAULT_RECONNECT_MAX_DELAY_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_REQUEST_TIMEOUT_MS,
  ENDPOINT_ID_PATTERN,
} from '@roboserver/protocol';
import type { ConfigSection } from './types.js';

/**
 * Single source of truth for the config file. Both the runtime validator (validate.ts)
 * and the JSON Schema (schema.ts) are generated from this.
 */
export type FieldSpec =
  | { kind: 'string'; description: string; default?: string; minLength?: number; maxLength?: number; pattern?: RegExp; patternHint?: string }
  | { kind: 'integer'; description: string; default?: number; minimum?: number; maximum?: number }
  | { kind: 'boolean'; description: string; default?: boolean }
  | { kind: 'enum'; description: string; default?: string; values: readonly string[] }
  | { kind: 'stringArray'; description: string; maxItems?: number; itemMaxLength?: number }
  | { kind: 'stringOrStringArray'; description: string; pattern?: RegExp; patternHint?: string }
  | { kind: 'freeObject'; description: string }
  | { kind: 'object'; description: string; fields: Record<string, FieldSpec>; required?: readonly string[] }
  | { kind: 'objectArray'; description: string; item: ObjectSpec; maxItems?: number };

export type ObjectSpec = Extract<FieldSpec, { kind: 'object' }>;

const reconnect: ObjectSpec = {
  kind: 'object',
  description: 'Automatic reconnect to the broker, with exponential backoff and jitter.',
  fields: {
    enabled: { kind: 'boolean', description: 'Reconnect after losing the broker.', default: true },
    initialDelayMs: {
      kind: 'integer',
      description: 'First retry delay in milliseconds. Doubles on each failed attempt.',
      default: DEFAULT_RECONNECT_INITIAL_DELAY_MS,
      minimum: 0,
    },
    maxDelayMs: {
      kind: 'integer',
      description: 'Upper limit on the retry delay in milliseconds.',
      default: DEFAULT_RECONNECT_MAX_DELAY_MS,
      minimum: 0,
    },
    maxAttempts: { kind: 'integer', description: 'Give up after this many attempts. Omit for unlimited.', minimum: 0 },
  },
};

const iceServer: ObjectSpec = {
  kind: 'object',
  description: 'A STUN or TURN server, as in the WebRTC RTCIceServer dictionary.',
  required: ['urls'],
  fields: {
    urls: {
      kind: 'stringOrStringArray',
      description: 'Server URL or URLs, e.g. "stun:turn.example.com:3478" or "turn:turn.example.com:3478?transport=udp".',
      pattern: /^(stuns?|turns?):\S+$/,
      patternHint: 'a stun:, stuns:, turn: or turns: URL',
    },
    username: { kind: 'string', description: 'TURN username.' },
    credential: { kind: 'string', description: 'TURN password.' },
  },
};

const iceServers = (description: string): FieldSpec => ({ kind: 'objectArray', description, item: iceServer, maxItems: 32 });

const clientFields: Record<string, FieldSpec> = {
  brokerUrl: {
    kind: 'string',
    description: 'Broker WebSocket URL, e.g. ws://localhost:8080 or wss://broker.example.com.',
    pattern: /^wss?:\/\/\S+$/,
    patternHint: 'a ws:// or wss:// URL',
  },
  requestTimeoutMs: {
    kind: 'integer',
    description: 'Timeout in milliseconds for requests to the broker.',
    default: DEFAULT_REQUEST_TIMEOUT_MS,
    minimum: 100,
  },
  reconnect,
  iceServers: iceServers('STUN/TURN servers added locally, after the ones the broker provides.'),
  useBrokerIceServers: {
    kind: 'boolean',
    description: 'Use the STUN/TURN servers the broker provides at registration.',
    default: true,
  },
};

const endpointId = (description: string): FieldSpec => ({
  kind: 'string',
  description,
  pattern: ENDPOINT_ID_PATTERN,
  patternHint: "1-128 characters of letters, digits, '.', '_', ':' or '-'",
});

const name: FieldSpec = { kind: 'string', description: 'Display name. Defaults to the ID.', minLength: 1, maxLength: 200 };
const meta: FieldSpec = { kind: 'freeObject', description: 'Free-form application data sent with registration.' };

export const SECTION_SPECS: Record<ConfigSection, ObjectSpec> = {
  broker: {
    kind: 'object',
    description: 'Broker-server settings.',
    fields: {
      port: { kind: 'integer', description: 'TCP port. 0 picks a free port.', default: DEFAULT_BROKER_PORT, minimum: 0, maximum: 65535 },
      host: { kind: 'string', description: 'Interface to bind. Omit to listen on all interfaces.', minLength: 1 },
      heartbeatIntervalMs: {
        kind: 'integer',
        description: 'Ping interval in milliseconds. A connection that misses one full interval is dropped.',
        default: DEFAULT_HEARTBEAT_INTERVAL_MS,
        minimum: 100,
      },
      graceMs: {
        kind: 'integer',
        description: 'How long a dropped endpoint stays listed as disconnected before removal, in milliseconds.',
        default: DEFAULT_GRACE_MS,
        minimum: 0,
      },
      sessionRequestTimeoutMs: {
        kind: 'integer',
        description: 'How long to wait for a robot to accept a session, in milliseconds.',
        default: DEFAULT_SESSION_REQUEST_TIMEOUT_MS,
        minimum: 100,
      },
      maxMessageBytes: {
        kind: 'integer',
        description: 'Largest accepted WebSocket message in bytes.',
        default: DEFAULT_MAX_MESSAGE_BYTES,
        minimum: 1024,
      },
      logLevel: {
        kind: 'enum',
        description: 'Lowest level that is logged.',
        default: 'info',
        values: ['debug', 'info', 'warn', 'error', 'silent'],
      },
      iceServers: iceServers('Default STUN/TURN servers handed to every endpoint when it registers.'),
    },
  },
  client: {
    kind: 'object',
    description: 'Defaults shared by robot-nodes and control-nodes. Values in "robot" or "control" override these.',
    fields: clientFields,
  },
  robot: {
    kind: 'object',
    description: 'Robot-node settings. Overrides "client".',
    fields: {
      ...clientFields,
      id: endpointId('Stable robot ID. Keep it the same across restarts.'),
      name,
      capabilities: {
        kind: 'stringArray',
        description: 'Free-form capability tags, e.g. ["video", "audio", "control"].',
        maxItems: 64,
        itemMaxLength: 64,
      },
      meta,
    },
  },
  control: {
    kind: 'object',
    description: 'Control-node settings. Overrides "client".',
    fields: {
      ...clientFields,
      id: endpointId('Control-node ID. Omit to generate one per instance.'),
      name,
      meta,
      connectTimeoutMs: {
        kind: 'integer',
        description: 'Default timeout for connect() in milliseconds. Keep it longer than the broker sessionRequestTimeoutMs.',
        default: DEFAULT_CONNECT_TIMEOUT_MS,
        minimum: 100,
      },
    },
  },
};
