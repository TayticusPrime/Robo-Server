import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  randomId,
  type ConnectParams,
  type ConnectResult,
  type EndpointInfo,
  type Grant,
  type ObservedSession,
  type RobotSessionsResult,
  type ListRobotsResult,
  type Meta,
  type PresenceEvent,
  type RegisterParams,
} from '@roboserver/protocol';
import { BrokerClient, type BrokerClientEvents, type BrokerClientOptions } from './broker-client.js';
import type { Session } from './session.js';

export interface ControlNodeOptions extends BrokerClientOptions {
  /** Optional ID. Default: generated once per instance, so reconnects resume the same identity. */
  id?: string;
  /** Display name. Defaults to the ID. */
  name?: string;
  meta?: Meta;
  /** Default timeout for `connect()`. Default 15 s. */
  connectTimeoutMs?: number;
}

export interface ConnectOptions {
  /** Passed to the robot's `acceptSession` handler. */
  meta?: Meta;
  /** Overrides the node's `connectTimeoutMs` for this call. */
  timeoutMs?: number;
  /**
   * Security enabled: the session rights wanted, e.g. only `video.receive` for watching. Omit for
   * whatever the broker's IAM allows. The granted rights are on `session.grants`.
   */
  requested?: Grant[];
}

export interface ControlNodeEvents extends BrokerClientEvents {
  /** A robot-node appeared, dropped, or was removed. */
  presence: PresenceEvent;
}

/** A control endpoint: discovers robot-nodes and opens sessions with them. */
export class ControlNode extends BrokerClient<ControlNodeEvents> {
  protected readonly role = 'control' as const;
  private readonly options: ControlNodeOptions;
  private readonly idValue: string;

  constructor(options: ControlNodeOptions) {
    super(options);
    this.options = options;
    this.idValue = options.id ?? randomId('control');
  }

  get id(): string {
    return this.idValue;
  }

  /** Robot-nodes the broker knows, live or inside their grace period. */
  async listRobots(): Promise<EndpointInfo[]> {
    const result = await this.request<ListRobotsResult>('robots.list', {});
    return result.robots;
  }

  /** Ask a robot for a session. Resolves once the robot accepts. */
  async connect(robotId: string, options: ConnectOptions = {}): Promise<Session> {
    const params: ConnectParams = { robotId };
    if (options.meta) params.meta = options.meta;
    if (options.requested) params.requested = options.requested;
    const timeoutMs = options.timeoutMs ?? this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const info = await this.request<ConnectResult>('session.connect', params, timeoutMs);
    return this.createSession(
      info,
      info.grants ? { authorization: { grants: info.grants, ...(info.tokenExpiresAt ? { expiresAt: info.tokenExpiresAt } : {}), ...(info.token ? { token: info.token } : {}) } } : {},
    );
  }

  /** Who is connected to a robot. With security, needs `session.observe` on it. */
  async robotSessions(robotId: string): Promise<ObservedSession[]> {
    const result = await this.request<RobotSessionsResult>('robot.sessions', { robotId });
    return result.sessions;
  }

  /** Open sessions. */
  listSessions(): Session[] {
    return [...this.sessions.values()];
  }

  protected registrationParams(): RegisterParams {
    const params: RegisterParams = { role: 'control', id: this.idValue };
    if (this.options.name !== undefined) params.name = this.options.name;
    if (this.options.meta !== undefined) params.meta = this.options.meta;
    return params;
  }

  protected override handleEvent(event: string, data: unknown): void {
    if (event === 'presence') this.emit('presence', data as PresenceEvent);
  }
}
