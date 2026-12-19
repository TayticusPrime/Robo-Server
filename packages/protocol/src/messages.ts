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

export interface RegisterParams {
  role: Role;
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
}

export interface ListRobotsResult {
  robots: EndpointInfo[];
}

export interface ConnectParams {
  robotId: string;
  /** Passed to the robot with the session request. */
  meta?: Meta;
}

export type ConnectResult = SessionInfo;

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
  register: { params: RegisterParams; result: RegisterResult };
  'robots.list': { params: Record<string, never> | undefined; result: ListRobotsResult };
  'session.connect': { params: ConnectParams; result: ConnectResult };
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
}

export interface SessionRequestResult {
  accepted: true;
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

export interface BrokerEvents {
  /** Sent to control-nodes when a robot-node appears, drops, or is removed. */
  presence: PresenceEvent;
  /** Relayed signal from the other party of a session. */
  'session.signal': SessionSignalEvent;
  /** The session ended. */
  'session.closed': SessionClosedEvent;
}

// ---------------------------------------------------------------------------
// WebSocket close codes used by the broker (4000-4999 is the application range)
// ---------------------------------------------------------------------------

export const CloseCode = {
  /** Another connection registered with the same ID. The old one must not reconnect. */
  Replaced: 4001,
  /** The broker is shutting down. */
  BrokerShutdown: 1001,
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
} as const;
