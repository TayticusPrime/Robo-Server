import {
  ErrorCode,
  RoboServerError,
  type EndpointInfo,
  type Meta,
  type RegisterParams,
  type SessionRequestParams,
  type SessionRequestResult,
} from '@roboserver/protocol';
import { BrokerClient, type BrokerClientEvents, type BrokerClientOptions } from './broker-client.js';
import type { Session } from './session.js';

/** A control-node asking to open a session. */
export interface SessionRequest {
  sessionId: string;
  control: EndpointInfo;
  meta: Meta;
}

/** `true` accepts. `false` or `{ accept: false, reason }` rejects. */
export type SessionDecision = boolean | { accept: boolean; reason?: string };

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
    const request: SessionRequest = { sessionId: p.session.sessionId, control: p.control, meta: p.meta ?? {} };

    const decision = this.options.acceptSession ? await this.options.acceptSession(request) : true;
    const accept = typeof decision === 'boolean' ? decision : decision.accept;
    if (!accept) {
      const reason = typeof decision === 'object' && decision.reason ? decision.reason : 'Session rejected by robot';
      throw new RoboServerError(ErrorCode.Rejected, reason);
    }

    const session = this.createSession(p.session);
    // Emit after the acceptance reaches the broker, so the application can signal right away.
    setTimeout(() => {
      if (session.state === 'open') this.emit('session', session);
    }, 0);
    return { accepted: true } satisfies SessionRequestResult;
  }
}
