/**
 * Connection-level error codes defined by the library.
 * Application-level errors belong in the data the application sends, not here.
 */
export const ErrorCode = {
  /** The request was malformed or had invalid parameters. */
  BadRequest: 'BAD_REQUEST',
  /** The receiver does not implement the requested method. */
  UnknownMethod: 'UNKNOWN_METHOD',
  /** The caller must call `register` before this method. */
  NotRegistered: 'NOT_REGISTERED',
  /** This connection has already registered. */
  AlreadyRegistered: 'ALREADY_REGISTERED',
  /** The requested ID is in use by an endpoint with a different role. */
  IdConflict: 'ID_CONFLICT',
  /** The caller's role may not call this method. */
  RoleNotAllowed: 'ROLE_NOT_ALLOWED',
  /** No robot with that ID is registered. */
  UnknownRobot: 'UNKNOWN_ROBOT',
  /** The robot is registered but currently disconnected from the broker. */
  RobotUnavailable: 'ROBOT_UNAVAILABLE',
  /** The session does not exist, or the caller is not part of it. */
  SessionNotFound: 'SESSION_NOT_FOUND',
  /** The session exists but has not been accepted yet. */
  SessionNotActive: 'SESSION_NOT_ACTIVE',
  /** The other party of the session is currently disconnected from the broker. */
  PeerUnavailable: 'PEER_UNAVAILABLE',
  /** The robot declined the session request. */
  Rejected: 'REJECTED',
  /** No answer arrived within the timeout. */
  Timeout: 'TIMEOUT',
  /** The connection closed before an answer arrived, or is not open. */
  ConnectionClosed: 'CONNECTION_CLOSED',
  /** An unexpected failure on the remote side. */
  Internal: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Error as it travels on the wire. */
export interface ErrorPayload {
  code: string;
  message: string;
  details?: unknown;
}

/** Error raised by the library. `code` is one of {@link ErrorCode} for library errors. */
export class RoboServerError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'RoboServerError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }

  toPayload(): ErrorPayload {
    const payload: ErrorPayload = { code: this.code, message: this.message };
    if (this.details !== undefined) payload.details = this.details;
    return payload;
  }

  static fromPayload(payload: ErrorPayload): RoboServerError {
    return new RoboServerError(payload.code, payload.message, payload.details);
  }
}

/** Convert anything thrown into a RoboServerError. */
export function toRoboServerError(err: unknown): RoboServerError {
  if (err instanceof RoboServerError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new RoboServerError(ErrorCode.Internal, message);
}
