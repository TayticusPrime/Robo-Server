/**
 * Signaling contract between endpoints and the broker.
 * See docs/signaling.md for the full description and sequence diagrams.
 */

export type Role = 'robot' | 'control';

/** `live`: connected to the broker. `disconnected`: lost, inside the grace period. */
export type EndpointStatus = 'live' | 'disconnected';

/** Free-form JSON object supplied by the application. */
export type Meta = Record<string, unknown>;

/** What the broker knows about an endpoint. */
export interface EndpointInfo {
  id: string;
  role: Role;
  name: string;
  /** Free-form capability tags, e.g. "video", "audio", "control". */
  capabilities: string[];
  meta: Meta;
  status: EndpointStatus;
  /** Security enabled: the organization of the identity behind this endpoint, if it has one. */
  org?: string;
}

/** A signaling session between one control-node and one robot-node. */
export interface SessionInfo {
  sessionId: string;
  robotId: string;
  controlId: string;
}

// ---------------------------------------------------------------------------
// Requests: endpoint -> broker
// ---------------------------------------------------------------------------

// --- Security (only used when the broker has security enabled) -------------

/** What an endpoint presents to prove its identity. `type` selects the broker's verifier. */
export interface Credential {
  type: string;
  [field: string]: unknown;
}

/** A broker public key for verifying session tokens, as a JWK. */
export interface TokenKey {
  kid: string;
  alg: string;
  [field: string]: unknown;
}

/** Sent by the broker in answer to `auth.hello`, before registration. */
export interface AuthChallenge {
  /** Random and single-use; a credential that signs it can't be replayed. */
  nonce: string;
  /** Credential types the broker accepts. */
  credentialTypes: string[];
  /** The broker's ID: the issuer of its session tokens. */
  brokerId: string;
}

export type AuthHelloResult =
  | { security: false }
  | { security: true; challenge: AuthChallenge; tokenKeys: TokenKey[]; requireTls: boolean };

/** The authenticated identity behind an endpoint, as shown to that endpoint. */
export interface PrincipalInfo {
  id: string;
  kind: 'user' | 'device' | 'service';
  org?: string;
  name?: string;
  /** When the credential stops being valid (ms since epoch). Refresh with `auth.refresh` before then. */
  expiresAt?: number;
}

export interface AuthRefreshParams {
  /** A credential for a nonce from a fresh `auth.hello`. Must prove the same principal. */
  credential: Credential;
}

export interface AuthRefreshResult {
  principal: PrincipalInfo;
}

export interface RegisterParams {
  role: Role;
  /** Required when the broker has security enabled: answers the nonce from `auth.hello`. */
  credential?: Credential;
  /** Required for robots (stable identity). Optional for controls: the broker assigns one. */
  id?: string;
  /** Defaults to the ID. */
  name?: string;
  capabilities?: string[];
  meta?: Meta;
}

/**
 * A STUN or TURN server, in the same shape as the WebRTC `RTCIceServer` dictionary.
 * e.g. `{ urls: "stun:turn.example.com:3478" }` or
 * `{ urls: "turn:turn.example.com:3478", username: "u", credential: "p" }`.
 */
export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface RegisterResult {
  endpoint: EndpointInfo;
  /** Sessions the broker still holds for this endpoint (non-empty after a reconnect inside the grace period). */
  sessions: SessionInfo[];
  heartbeatIntervalMs: number;
  graceMs: number;
  /**
   * Default STUN/TURN servers for this endpoint's peer connections. May include credentials issued
   * to this endpoint. Endpoints can add their own on top. Empty when the broker has none.
   */
  iceServers: IceServer[];
  /** Security enabled: who this endpoint was authenticated as, and the keys that verify session tokens. */
  security?: { principal: PrincipalInfo; brokerId: string; tokenKeys: TokenKey[] };
}

export interface ListRobotsResult {
  robots: EndpointInfo[];
}

/** One permission on a resource pattern, e.g. `data.write` on `robot:pi-1/data:drive/*`. See @roboserver/security. */
export interface Grant {
  permission: string;
  resource: string;
  /** Narrowing conditions. An endpoint that doesn't understand one ignores the whole grant. */
  constraints?: Record<string, unknown>;
}

export interface ConnectParams {
  robotId: string;
  /** Passed to the robot with the session request. */
  meta?: Meta;
  /** Security enabled: the session rights wanted. Omit to ask for whatever is allowed. */
  requested?: Grant[];
}

export interface ConnectResult extends SessionInfo {
  /** Security enabled: the rights granted for this session. */
  grants?: Grant[];
  /** Security enabled: the broker-signed session token, and when it expires (ms since epoch). */
  token?: string;
  tokenExpiresAt?: number;
}

export interface RobotSessionsParams {
  robotId: string;
}

/** A session as seen by an observer (`session.observe`). */
export interface ObservedSession {
  sessionId: string;
  controlId: string;
  controlName: string;
  /** Security enabled: who the controller is. */
  principal?: PrincipalInfo;
}

export interface RobotSessionsResult {
  sessions: ObservedSession[];
}

export interface SignalParams {
  sessionId: string;
  /** Opaque payload relayed to the other party. Later: SDP offers, answers, ICE candidates. */
  data: unknown;
}

export interface CloseSessionParams {
  sessionId: string;
  reason?: string;
}

/** Methods the broker answers. */
export interface BrokerMethods {
  /** Allowed before registration. Says whether security is on and, if so, issues a challenge. */
  'auth.hello': { params: Record<string, never> | undefined; result: AuthHelloResult };
  /** Replace an expiring credential on a live connection. */
  'auth.refresh': { params: AuthRefreshParams; result: AuthRefreshResult };
  register: { params: RegisterParams; result: RegisterResult };
  'robots.list': { params: Record<string, never> | undefined; result: ListRobotsResult };
  'session.connect': { params: ConnectParams; result: ConnectResult };
  /** Who is connected to a robot. With security: needs `session.observe` on the robot. */
  'robot.sessions': { params: RobotSessionsParams; result: RobotSessionsResult };
  'session.signal': { params: SignalParams; result: Record<string, never> };
  'session.close': { params: CloseSessionParams; result: Record<string, never> };
}

// ---------------------------------------------------------------------------
// Requests: broker -> robot
// ---------------------------------------------------------------------------

export interface SessionRequestParams {
  session: SessionInfo;
  control: EndpointInfo;
  meta: Meta;
  /** Security enabled: who the controller is. */
  principal?: PrincipalInfo;
  /** Security enabled: the rights the broker granted for this session. */
  grants?: Grant[];
  /**
   * Security enabled: the broker-signed session token carrying the grants. The robot verifies it
   * and enforces its grants, not the plain `grants` field.
   */
  token?: string;
}

export interface SessionRequestResult {
  accepted: true;
  /** Security enabled: the robot narrowed the session's rights to these. */
  grants?: Grant[];
}

/** Methods a robot-node answers. */
export interface RobotMethods {
  'session.request': { params: SessionRequestParams; result: SessionRequestResult };
}

// ---------------------------------------------------------------------------
// Events: broker -> endpoint
// ---------------------------------------------------------------------------

export type PresenceChange = 'live' | 'disconnected' | 'removed';

export interface PresenceEvent {
  change: PresenceChange;
  endpoint: EndpointInfo;
}

export interface SessionSignalEvent {
  sessionId: string;
  /** Endpoint ID of the sender. */
  from: string;
  data: unknown;
}

export interface SessionClosedEvent {
  sessionId: string;
  reason: string;
  /** Endpoint ID that closed it, or "broker". */
  by: string;
}

/** Security enabled: a renewed session token, sent to both parties before the old one expires. */
export interface SessionTokenEvent {
  sessionId: string;
  token: string;
  /** ms since epoch. */
  expiresAt: number;
  grants: Grant[];
}

export interface BrokerEvents {
  /** Sent to control-nodes when a robot-node appears, drops, or is removed. */
  presence: PresenceEvent;
  /** Relayed signal from the other party of a session. */
  'session.signal': SessionSignalEvent;
  /** The session ended. */
  'session.closed': SessionClosedEvent;
  /** Security enabled: a renewed session token. */
  'session.token': SessionTokenEvent;
}

// ---------------------------------------------------------------------------
// WebSocket close codes used by the broker (4000-4999 is the application range)
// ---------------------------------------------------------------------------

export const CloseCode = {
  /** Another connection registered with the same ID. The old one must not reconnect. */
  Replaced: 4001,
  /** The broker is shutting down. */
  BrokerShutdown: 1001,
  /** The endpoint's credential expired without refresh. Reconnect with a fresh credential. */
  AuthExpired: 4003,
  /** Security enabled: the connection didn't register in time. */
  AuthTimeout: 4004,
  /** Security enabled: the connection isn't over TLS (wss://). Don't retry. */
  TlsRequired: 4005,
} as const;

/** Session close reasons set by the broker. */
export const SessionCloseReason = {
  /** The other party stayed disconnected past the grace period. */
  PeerRemoved: 'peer-removed',
  /** The session no longer exists on one side after a reconnect. */
  Expired: 'expired',
  /** The endpoint stopped its client. */
  Stopped: 'stopped',
  /** Default reason when an endpoint closes a session. */
  Closed: 'closed',
  /** Security enabled: the session token expired without renewal (the robot closes the session). */
  TokenExpired: 'token-expired',
  /** Security enabled: the broker no longer allows the session. */
  Revoked: 'revoked',
} as const;
