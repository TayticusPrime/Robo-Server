import {
  DEFAULT_CLOCK_SKEW_SEC,
  ErrorCode,
  RoboServerError,
  SessionCloseReason,
  type Grant,
  type IceServer,
  type PrincipalInfo,
  type Role,
  type SessionInfo,
} from '@roboserver/protocol';
import { GrantSet, type PermissionName } from '@roboserver/security';
import { Emitter } from './emitter.js';

/** @internal The session's current rights, from its (verified, on the robot) session token. */
export interface SessionAuthorization {
  grants: Grant[];
  /** ms since epoch. */
  expiresAt?: number;
  token?: string;
}

/** @internal Security details the broker attached to a session. */
export interface SessionSecurity {
  authorization?: SessionAuthorization;
  peerPrincipal?: PrincipalInfo;
}

export interface SessionClosedInfo {
  reason: string;
  /** Endpoint ID that closed the session, or "broker". */
  by: string;
}

export interface SessionEvents {
  /** Data relayed from the other party. */
  signal: unknown;
  closed: SessionClosedInfo;
  /** Security enabled: the session token was renewed; the rights may have changed. */
  authorization: { grants: readonly Grant[]; expiresAt: number | undefined };
}

export type SessionState = 'open' | 'closed';

/** @internal How a session reaches the broker. */
export interface SessionTransport {
  request(method: string, params: unknown): Promise<unknown>;
  forget(sessionId: string): void;
}

/**
 * A signaling session between one control-node and one robot-node, relayed by the broker.
 * Signals that arrive before a `signal` listener is attached are buffered and delivered to it.
 */
export class Session extends Emitter<SessionEvents> {
  readonly id: string;
  readonly robotId: string;
  readonly controlId: string;
  /** Role of the local endpoint in this session. */
  readonly localRole: Role;
  /** STUN/TURN servers for this session's peer connection: the broker's defaults plus local additions. */
  readonly iceServers: IceServer[];
  /** Security enabled, robot side: who the controller is. */
  readonly peerPrincipal: PrincipalInfo | undefined;

  private stateValue: SessionState = 'open';
  private auth: { value: SessionAuthorization; set: GrantSet } | undefined;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly buffered: unknown[] = [];

  /** @internal */
  constructor(
    info: SessionInfo,
    localRole: Role,
    private readonly transport: SessionTransport,
    iceServers: IceServer[] = [],
    security: SessionSecurity = {},
  ) {
    super();
    this.id = info.sessionId;
    this.robotId = info.robotId;
    this.controlId = info.controlId;
    this.localRole = localRole;
    this.iceServers = iceServers;
    this.peerPrincipal = security.peerPrincipal ? { ...security.peerPrincipal } : undefined;
    if (security.authorization) this.applyAuthorization(security.authorization);
  }

  /** Security enabled: the session's rights. Undefined without security. */
  get grants(): readonly Grant[] | undefined {
    return this.auth?.value.grants.map((g) => ({ ...g }));
  }

  /** Security enabled: when the current session token expires (ms since epoch). */
  get tokenExpiresAt(): number | undefined {
    return this.auth?.value.expiresAt;
  }

  /** Security enabled: the current broker-signed session token. */
  get token(): string | undefined {
    return this.auth?.value.token;
  }

  /** True when the session carries rights from a session token (security enabled). */
  get secured(): boolean {
    return this.auth !== undefined;
  }

  /**
   * Is `permission` on `resource` granted in this session? Always true without security. Robots
   * enforce this; see `PeerLink`.
   */
  allows(permission: PermissionName, resource: string): boolean {
    return !this.auth || this.auth.set.allows(permission, resource);
  }

  /** @internal A renewed token. */
  updateAuthorization(authorization: SessionAuthorization): void {
    if (this.stateValue === 'closed') return;
    this.applyAuthorization(authorization);
    this.emit('authorization', { grants: this.grants ?? [], expiresAt: authorization.expiresAt });
  }

  private applyAuthorization(authorization: SessionAuthorization): void {
    this.auth = { value: { ...authorization, grants: authorization.grants.map((g) => ({ ...g })) }, set: new GrantSet(authorization.grants) };
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    // The robot closes the session when its token runs out without renewal, e.g. when it lost the
    // broker. The controller relies on the robot, so differing clocks can't end sessions early.
    if (this.localRole === 'robot' && authorization.expiresAt !== undefined) {
      const delay = authorization.expiresAt + DEFAULT_CLOCK_SKEW_SEC * 1000 - Date.now();
      this.expiryTimer = setTimeout(() => void this.close(SessionCloseReason.TokenExpired).catch(() => {}), Math.min(Math.max(0, delay), 2_000_000_000));
    }
  }

  get state(): SessionState {
    return this.stateValue;
  }

  get localId(): string {
    return this.localRole === 'robot' ? this.robotId : this.controlId;
  }

  /** Endpoint ID of the other party. */
  get peerId(): string {
    return this.localRole === 'robot' ? this.controlId : this.robotId;
  }

  /**
   * Send data to the other party through the broker.
   * Resolves when the broker has relayed it; rejects if the peer or broker is unreachable.
   */
  async signal(data: unknown): Promise<void> {
    if (this.stateValue === 'closed') {
      throw new RoboServerError(ErrorCode.SessionNotFound, `Session '${this.id}' is closed`);
    }
    await this.transport.request('session.signal', { sessionId: this.id, data });
  }

  /** Close the session. Safe to call more than once. */
  async close(reason: string = SessionCloseReason.Closed): Promise<void> {
    if (this.stateValue === 'closed') return;
    this.end(reason, this.localId);
    try {
      await this.transport.request('session.close', { sessionId: this.id, reason });
    } catch (err) {
      // If the broker is unreachable it reconciles sessions on re-register.
      if (!(err instanceof RoboServerError) || err.code !== ErrorCode.ConnectionClosed) throw err;
    }
  }

  /** @internal */
  receive(data: unknown): void {
    if (this.stateValue === 'closed') return;
    if (this.listenerCount('signal') === 0) this.buffered.push(data);
    else this.emit('signal', data);
  }

  /** @internal */
  end(reason: string, by: string): void {
    if (this.stateValue === 'closed') return;
    this.stateValue = 'closed';
    clearTimeout(this.expiryTimer);
    this.buffered.length = 0;
    this.transport.forget(this.id);
    this.emit('closed', { reason, by });
  }

  protected override listenerAdded(event: keyof SessionEvents): void {
    if (event !== 'signal' || this.buffered.length === 0) return;
    const pending = this.buffered.splice(0);
    // Deliver after the caller finishes attaching listeners.
    queueMicrotask(() => {
      for (const data of pending) this.emit('signal', data);
    });
  }
}
