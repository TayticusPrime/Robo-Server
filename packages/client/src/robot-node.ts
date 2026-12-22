import {
  ErrorCode,
  RoboServerError,
  type EndpointInfo,
  type Grant,
  type Meta,
  type PrincipalInfo,
  type RegisterParams,
  type SessionRequestParams,
  type SessionRequestResult,
  type SessionTokenEvent,
} from '@roboserver/protocol';
import { coveredGrants } from '@roboserver/security';
import { BrokerClient, type BrokerClientEvents, type BrokerClientOptions } from './broker-client.js';
import type { Session, SessionAuthorization } from './session.js';

/** A control-node asking to open a session. */
export interface SessionRequest {
  sessionId: string;
  control: EndpointInfo;
  meta: Meta;
  /** Security enabled: who the controller is, as authenticated by the broker. */
  principal?: PrincipalInfo;
  /** Security enabled: the rights granted for this session, from the verified session token. */
  grants?: Grant[];
}

/**
 * `true` accepts. `false` or `{ accept: false, reason }` rejects. With security,
 * `{ accept: true, grants }` narrows the session's rights to those of `grants` the token covers,
 * e.g. to allow only one controller to drive.
 */
export type SessionDecision = boolean | { accept: boolean; reason?: string; grants?: Grant[] };

export interface RobotNodeOptions extends BrokerClientOptions {
  /** Stable ID. Keep it the same across restarts so control-nodes recognize this robot. */
  id: string;
  /** Display name. Defaults to the ID. */
  name?: string;
  /** Free-form capability tags, e.g. ["video", "audio", "control"]. */
  capabilities?: string[];
  meta?: Meta;
  /** Decide whether to accept a session. Default: accept all. */
  acceptSession?: (request: SessionRequest) => SessionDecision | Promise<SessionDecision>;
}

export interface RobotNodeEvents extends BrokerClientEvents {
  /** A control-node opened a session with this robot. */
  session: Session;
}

/** A robot endpoint: registers with the broker and accepts sessions from control-nodes. */
export class RobotNode extends BrokerClient<RobotNodeEvents> {
  protected readonly role = 'robot' as const;
  private readonly options: RobotNodeOptions;
  /** Security: rights this robot narrowed sessions to in acceptSession; applied to renewals too. */
  private readonly limits = new Map<string, Grant[]>();

  constructor(options: RobotNodeOptions) {
    super(options);
    this.options = options;
  }

  get id(): string {
    return this.options.id;
  }

  /** Open sessions. */
  listSessions(): Session[] {
    return [...this.sessions.values()];
  }

  protected registrationParams(): RegisterParams {
    const params: RegisterParams = { role: 'robot', id: this.options.id };
    if (this.options.name !== undefined) params.name = this.options.name;
    if (this.options.capabilities !== undefined) params.capabilities = this.options.capabilities;
    if (this.options.meta !== undefined) params.meta = this.options.meta;
    return params;
  }

  protected override async handleRequest(method: string, params: unknown): Promise<unknown> {
    if (method !== 'session.request') return super.handleRequest(method, params);
    const p = params as SessionRequestParams;
    // With security, the rights come from the signed token, never from the plain fields.
    const authorization = await this.verifyToken(p.token, p.session.sessionId, p.session.controlId);
    const request: SessionRequest = {
      sessionId: p.session.sessionId,
      control: p.control,
      meta: p.meta ?? {},
      ...(p.principal ? { principal: p.principal } : {}),
      ...(authorization ? { grants: authorization.grants } : {}),
    };

    const decision = this.options.acceptSession ? await this.options.acceptSession(request) : true;
    const accept = typeof decision === 'boolean' ? decision : decision.accept;
    if (!accept) {
      const reason = typeof decision === 'object' && decision.reason ? decision.reason : 'Session rejected by robot';
      throw new RoboServerError(ErrorCode.Rejected, reason);
    }
    const limit = authorization && typeof decision === 'object' && Array.isArray(decision.grants) ? decision.grants : undefined;
    if (authorization && limit) {
      authorization.grants = coveredGrants(limit, authorization.grants);
      this.limits.set(p.session.sessionId, limit);
    }

    const session = this.createSession(p.session, {
      ...(authorization ? { authorization } : {}),
      ...(p.principal ? { peerPrincipal: p.principal } : {}),
    });
    session.on('closed', () => this.limits.delete(session.id));
    // Emit after the acceptance reaches the broker, so the application can signal right away.
    setTimeout(() => {
      if (session.state === 'open') this.emit('session', session);
    }, 0);
    return { accepted: true, ...(limit && authorization ? { grants: authorization.grants } : {}) } satisfies SessionRequestResult;
  }

  /** A renewed token: verify it, apply this robot's own narrowing, then switch the session over. */
  protected override async handleSessionToken(session: Session, event: SessionTokenEvent): Promise<void> {
    try {
      const authorization = await this.verifyToken(event.token, session.id, session.controlId);
      if (!authorization) return;
      const limit = this.limits.get(session.id);
      if (limit) authorization.grants = coveredGrants(limit, authorization.grants);
      session.updateAuthorization(authorization);
    } catch (err) {
      // Keep the current token; the session closes when it expires unless a valid one arrives.
      this.emit('error', { error: err instanceof Error ? err : new Error(String(err)) });
    }
  }

  /** Without security: undefined. With security: the token's verified rights, or TOKEN_INVALID. */
  private async verifyToken(token: unknown, sessionId: string, controlId: string): Promise<SessionAuthorization | undefined> {
    const verifier = this.tokenVerifier();
    if (!verifier) return undefined;
    if (typeof token !== 'string') throw new RoboServerError(ErrorCode.TokenInvalid, 'The session request carries no session token');
    const verified = await verifier.verify(token, { robotId: this.options.id, sessionId, controlId });
    return { grants: [...verified.grants.grants], expiresAt: verified.expiresAt, token };
  }
}
