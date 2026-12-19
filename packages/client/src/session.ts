import { ErrorCode, RoboServerError, SessionCloseReason, type IceServer, type Role, type SessionInfo } from '@roboserver/protocol';
import { Emitter } from './emitter.js';

export interface SessionClosedInfo {
  reason: string;
  /** Endpoint ID that closed the session, or "broker". */
  by: string;
}

export interface SessionEvents {
  /** Data relayed from the other party. */
  signal: unknown;
  closed: SessionClosedInfo;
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

  private stateValue: SessionState = 'open';
  private readonly buffered: unknown[] = [];

  /** @internal */
  constructor(
    info: SessionInfo,
    localRole: Role,
    private readonly transport: SessionTransport,
    iceServers: IceServer[] = [],
  ) {
    super();
    this.id = info.sessionId;
    this.robotId = info.robotId;
    this.controlId = info.controlId;
    this.localRole = localRole;
    this.iceServers = iceServers;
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
