import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  CloseCode,
  DEFAULT_BROKER_PORT,
  DEFAULT_GRACE_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_REQUEST_TIMEOUT_MS,
  ErrorCode,
  RoboServerError,
  RpcConnection,
  SessionCloseReason,
  randomId,
  type ConnectResult,
  type EndpointInfo,
  type IceServer,
  type ListRobotsResult,
  type PresenceChange,
  type PresenceEvent,
  type RegisterResult,
  type Role,
  type SessionClosedEvent,
  type SessionInfo,
  type SessionRequestParams,
  type SessionSignalEvent,
} from '@roboserver/protocol';
import { parseCloseSession, parseConnect, parseRegister, parseSignal } from './validate.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type BrokerLogger = (level: LogLevel, message: string, data?: Record<string, unknown>) => void;

export interface BrokerOptions {
  /** TCP port. 0 picks a free port. Default 8080. */
  port?: number;
  /** Interface to bind. Default: all interfaces. */
  host?: string;
  /** Ping interval; a connection that misses one interval is dropped. Default 10 s. */
  heartbeatIntervalMs?: number;
  /** How long a disconnected endpoint stays listed before removal. Default 30 s. */
  graceMs?: number;
  /** How long to wait for a robot to accept a session. Default 10 s. */
  sessionRequestTimeoutMs?: number;
  /** Largest accepted WebSocket message. Default 1 MiB. */
  maxMessageBytes?: number;
  /** Lowest level that is logged. Default `info`. `silent` logs nothing. */
  logLevel?: LogLevel | 'silent';
  /** Log sink. Pass `false` to silence. Default: console. */
  log?: BrokerLogger | false;
  /**
   * Default STUN/TURN servers handed to every endpoint when it registers. Either a fixed list, or a
   * function called on each registration, e.g. to issue per-endpoint TURN credentials. Default: none.
   */
  iceServers?: IceServer[] | IceServerProvider;
}

/** Returns the STUN/TURN servers for an endpoint that just registered. */
export type IceServerProvider = (endpoint: EndpointInfo) => IceServer[];

const LEVEL_RANK: Record<LogLevel | 'silent', number> = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 };

export interface Broker {
  /** Bound TCP port. */
  readonly port: number;
  /** WebSocket URL clients connect to, e.g. ws://localhost:8080 */
  readonly url: string;
  /** Snapshot of registered robot-nodes. */
  listRobots(): EndpointInfo[];
  /** Snapshot of open sessions. */
  listSessions(): SessionInfo[];
  /** Close all connections and stop listening. */
  close(): Promise<void>;
}

interface Connection {
  readonly socket: WebSocket;
  readonly rpc: RpcConnection;
  readonly remote: string;
  endpointId: string | undefined;
  alive: boolean;
}

interface EndpointRecord {
  info: EndpointInfo;
  conn: Connection | null;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
}

interface SessionRecord {
  info: SessionInfo;
  state: 'pending' | 'active';
}

const consoleLogger: BrokerLogger = (level, message, data) => {
  const line = `[broker] ${level.toUpperCase()} ${message}`;
  const args = data ? [line, data] : [line];
  if (level === 'error') console.error(...args);
  else if (level === 'warn') console.warn(...args);
  else console.log(...args);
};

/** Start a broker listening for WebSocket connections. */
export async function startBroker(options: BrokerOptions = {}): Promise<Broker> {
  const core = new BrokerCore(options);
  await core.listen(options.port ?? DEFAULT_BROKER_PORT, options.host);
  return core;
}

class BrokerCore implements Broker {
  private readonly heartbeatIntervalMs: number;
  private readonly graceMs: number;
  private readonly sessionRequestTimeoutMs: number;
  private readonly iceServers: IceServer[] | IceServerProvider | undefined;
  private readonly log: BrokerLogger;

  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly connections = new Set<Connection>();
  private readonly endpoints = new Map<string, EndpointRecord>();
  private readonly sessions = new Map<string, SessionRecord>();
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private boundPort = 0;
  private boundHost = 'localhost';

  constructor(options: BrokerOptions) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.sessionRequestTimeoutMs = options.sessionRequestTimeoutMs ?? DEFAULT_SESSION_REQUEST_TIMEOUT_MS;
    this.iceServers = options.iceServers;
    const sink = options.log === false ? null : (options.log ?? consoleLogger);
    const minRank = LEVEL_RANK[options.logLevel ?? 'info'];
    this.log = (level, message, data) => {
      if (sink && LEVEL_RANK[level] >= minRank) sink(level, message, data);
    };

    this.server = http.createServer((req, res) => this.handleHttp(req, res));
    this.wss = new WebSocketServer({ server: this.server, maxPayload: options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES });
    this.wss.on('connection', (socket, req) => this.handleConnection(socket, req));
    // ws re-emits HTTP server errors here. Startup errors are reported by listen(); log the rest.
    this.wss.on('error', (err) => {
      if (this.boundPort) this.log('error', 'server error', { error: err.message });
    });
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string {
    return `ws://${this.boundHost}:${this.boundPort}`;
  }

  listen(port: number, host: string | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        const where = `${host ?? 'all interfaces'} port ${port}`;
        if (err.code === 'EADDRINUSE') {
          reject(new Error(`Port ${port} is already in use (${where}). Stop the other process or choose another port.`));
        } else if (err.code === 'EACCES') {
          reject(new Error(`No permission to listen on ${where}.`));
        } else {
          reject(err);
        }
      };
      this.server.once('error', onError);
      this.server.listen(port, host, () => {
        this.server.off('error', onError);
        const address = this.server.address() as AddressInfo;
        this.boundPort = address.port;
        this.boundHost = host && host !== '0.0.0.0' && host !== '::' ? host : 'localhost';
        this.heartbeatTimer = setInterval(() => this.heartbeat(), this.heartbeatIntervalMs);
        this.log('info', `listening on ${this.url}`);
        if (Array.isArray(this.iceServers)) {
          // URLs only: credentials stay out of the log.
          const urls = this.iceServers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
          this.log('info', urls.length ? 'ICE servers for endpoints' : 'no ICE servers configured', { urls });
        } else if (this.iceServers) {
          this.log('info', 'ICE servers for endpoints come from a provider function');
        }
        resolve();
      });
    });
  }

  listRobots(): EndpointInfo[] {
    return [...this.endpoints.values()]
      .filter((rec) => rec.info.role === 'robot')
      .map((rec) => copyInfo(rec.info))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  listSessions(): SessionInfo[] {
    return [...this.sessions.values()].filter((s) => s.state === 'active').map((s) => ({ ...s.info }));
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const rec of this.endpoints.values()) if (rec.graceTimer) clearTimeout(rec.graceTimer);
    for (const conn of this.connections) {
      conn.rpc.close('Broker shutting down');
      conn.socket.close(CloseCode.BrokerShutdown, 'Broker shutting down');
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.server.closeAllConnections?.();
    this.log('info', 'stopped');
  }

  // -------------------------------------------------------------------------
  // HTTP: read-only convenience endpoints. All signaling uses WebSocket.
  // -------------------------------------------------------------------------

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const path = (req.url ?? '/').split('?')[0];
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return send(405, { error: 'method not allowed' });
    if (path === '/health') {
      return send(200, { status: 'ok', endpoints: this.endpoints.size, sessions: this.listSessions().length });
    }
    if (path === '/robots') return send(200, { robots: this.listRobots() } satisfies ListRobotsResult);
    send(404, { error: 'not found' });
  }

  // -------------------------------------------------------------------------
  // WebSocket connections
  // -------------------------------------------------------------------------

  private handleConnection(socket: WebSocket, req: http.IncomingMessage): void {
    const remote = `${req.socket.remoteAddress ?? '?'}:${req.socket.remotePort ?? '?'}`;
    const conn: Connection = {
      socket,
      remote,
      endpointId: undefined,
      alive: true,
      rpc: new RpcConnection({
        send: (text) => socket.send(text),
        onRequest: (method, params) => this.dispatch(conn, method, params),
        onEvent: (event) => this.log('debug', `ignored event '${event}'`, { remote }),
        onInvalidFrame: () => this.log('warn', 'dropped invalid frame', { remote }),
        defaultTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
      }),
    };
    this.connections.add(conn);
    this.log('debug', 'socket opened', { remote });

    socket.on('pong', () => {
      conn.alive = true;
    });
    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        this.log('warn', 'dropped binary message', { remote });
        return;
      }
      conn.rpc.handleMessage(rawToString(data));
    });
    socket.on('close', (code: number) => this.handleSocketClosed(conn, code));
    socket.on('error', (err) => this.log('warn', 'socket error', { remote, error: err.message }));
  }

  private heartbeat(): void {
    for (const conn of this.connections) {
      if (!conn.alive) {
        this.log('info', 'heartbeat missed, dropping connection', { remote: conn.remote, id: conn.endpointId });
        conn.socket.terminate();
        continue;
      }
      conn.alive = false;
      conn.socket.ping();
    }
  }

  private handleSocketClosed(conn: Connection, code: number): void {
    this.connections.delete(conn);
    conn.rpc.close('Socket closed');
    const id = conn.endpointId;
    if (!id) return;
    const rec = this.endpoints.get(id);
    if (!rec || rec.conn !== conn) return; // Replaced by a newer connection.

    rec.conn = null;
    rec.info.status = 'disconnected';
    if (code === 1000) {
      // Normal closure means the endpoint stopped on purpose: no grace period.
      this.log('info', `${rec.info.role} stopped`, { id });
      this.removeEndpoint(id);
      return;
    }
    this.log('info', `${rec.info.role} disconnected`, { id, graceMs: this.graceMs });
    this.broadcastPresence('disconnected', rec);
    rec.graceTimer = setTimeout(() => this.removeEndpoint(id), this.graceMs);
  }

  private removeEndpoint(id: string): void {
    const rec = this.endpoints.get(id);
    if (!rec || rec.conn) return;
    for (const session of [...this.sessions.values()]) {
      if (session.info.robotId === id || session.info.controlId === id) {
        this.endSession(session, SessionCloseReason.PeerRemoved, 'broker');
      }
    }
    this.endpoints.delete(id);
    this.log('info', `${rec.info.role} removed`, { id });
    this.broadcastPresence('removed', rec);
  }

  // -------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------

  private dispatch(conn: Connection, method: string, params: unknown): unknown | Promise<unknown> {
    if (method === 'register') return this.register(conn, params);
    const caller = this.requireRegistered(conn);
    switch (method) {
      case 'robots.list':
        this.requireRole(caller, 'control', method);
        return { robots: this.listRobots() } satisfies ListRobotsResult;
      case 'session.connect':
        this.requireRole(caller, 'control', method);
        return this.connect(caller, params);
      case 'session.signal':
        return this.signal(caller, params);
      case 'session.close':
        return this.closeSession(caller, params);
      default:
        throw new RoboServerError(ErrorCode.UnknownMethod, `Unknown method '${method}'`);
    }
  }

  private register(conn: Connection, params: unknown): RegisterResult {
    if (conn.endpointId) throw new RoboServerError(ErrorCode.AlreadyRegistered, 'This connection is already registered');
    const p = parseRegister(params);
    const id = p.id ?? randomId('control');

    let rec = this.endpoints.get(id);
    if (rec && rec.info.role !== p.role) {
      throw new RoboServerError(ErrorCode.IdConflict, `ID '${id}' is registered with role '${rec.info.role}'`);
    }

    const info: EndpointInfo = {
      id,
      role: p.role,
      name: p.name ?? id,
      capabilities: p.capabilities ?? [],
      meta: p.meta ?? {},
      status: 'live',
    };

    if (rec) {
      if (rec.graceTimer) clearTimeout(rec.graceTimer);
      rec.graceTimer = undefined;
      const old = rec.conn;
      if (old && old !== conn) {
        // Newest registration wins: covers a reconnect before the old socket was detected as dead.
        old.endpointId = undefined;
        old.rpc.close('Replaced by a newer connection');
        old.socket.close(CloseCode.Replaced, 'Replaced by a newer connection');
        this.log('warn', `${p.role} re-registered from a new connection; old connection closed`, { id });
      }
      rec.info = info;
      rec.conn = conn;
    } else {
      rec = { info, conn, graceTimer: undefined };
      this.endpoints.set(id, rec);
    }
    conn.endpointId = id;

    const sessions = [...this.sessions.values()]
      .filter((s) => s.state === 'active' && (s.info.robotId === id || s.info.controlId === id))
      .map((s) => ({ ...s.info }));

    this.log('info', `${p.role} registered`, { id, remote: conn.remote, resumedSessions: sessions.length });
    this.broadcastPresence('live', rec);

    return {
      endpoint: copyInfo(info),
      sessions,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      graceMs: this.graceMs,
      iceServers: this.iceServersFor(info),
    };
  }

  private iceServersFor(info: EndpointInfo): IceServer[] {
    const source = this.iceServers;
    if (!source) return [];
    if (Array.isArray(source)) return source.map((s) => ({ ...s }));
    try {
      return source(copyInfo(info));
    } catch (err) {
      // A failing provider should not block registration; the endpoint can still connect directly.
      this.log('error', 'iceServers provider failed; registering without ICE servers', {
        id: info.id,
        error: (err as Error).message,
      });
      return [];
    }
  }

  private async connect(control: EndpointRecord, params: unknown): Promise<ConnectResult> {
    const p = parseConnect(params);
    const robot = this.endpoints.get(p.robotId);
    if (!robot || robot.info.role !== 'robot') {
      throw new RoboServerError(ErrorCode.UnknownRobot, `No robot '${p.robotId}' is registered`);
    }
    if (!robot.conn) throw new RoboServerError(ErrorCode.RobotUnavailable, `Robot '${p.robotId}' is disconnected`);

    const session: SessionRecord = {
      info: { sessionId: randomId('session'), robotId: robot.info.id, controlId: control.info.id },
      state: 'pending',
    };
    this.sessions.set(session.info.sessionId, session);

    const request: SessionRequestParams = { session: { ...session.info }, control: copyInfo(control.info), meta: p.meta ?? {} };
    try {
      await robot.conn.rpc.request('session.request', request, { timeoutMs: this.sessionRequestTimeoutMs });
    } catch (err) {
      this.sessions.delete(session.info.sessionId);
      const e = err instanceof RoboServerError ? err : new RoboServerError(ErrorCode.Internal, String(err));
      this.log('info', 'session request failed', { ...session.info, code: e.code, message: e.message });
      if (e.code === ErrorCode.Rejected) throw e;
      if (e.code === ErrorCode.Timeout) throw new RoboServerError(ErrorCode.Timeout, `Robot '${p.robotId}' did not answer in time`);
      if (e.code === ErrorCode.ConnectionClosed) throw new RoboServerError(ErrorCode.RobotUnavailable, `Robot '${p.robotId}' disconnected`);
      throw e;
    }

    if (!this.sessions.has(session.info.sessionId)) {
      // Closed while waiting for the robot (e.g. an endpoint was removed). Tell the robot.
      this.notify(robot, 'session.closed', { sessionId: session.info.sessionId, reason: SessionCloseReason.Closed, by: 'broker' });
      throw new RoboServerError(ErrorCode.SessionNotFound, 'Session closed before it was accepted');
    }
    session.state = 'active';
    this.log('info', 'session opened', { ...session.info });
    return { ...session.info };
  }

  private signal(caller: EndpointRecord, params: unknown): Record<string, never> {
    const p = parseSignal(params);
    const session = this.requireParty(caller, p.sessionId);
    if (session.state !== 'active') throw new RoboServerError(ErrorCode.SessionNotActive, 'Session is not accepted yet');

    const peer = this.endpoints.get(peerOf(session, caller.info.id));
    if (!peer?.conn) throw new RoboServerError(ErrorCode.PeerUnavailable, 'The other party is disconnected');
    const event: SessionSignalEvent = { sessionId: p.sessionId, from: caller.info.id, data: p.data };
    peer.conn.rpc.notify('session.signal', event);
    return {};
  }

  private closeSession(caller: EndpointRecord, params: unknown): Record<string, never> {
    const p = parseCloseSession(params);
    const session = this.requireParty(caller, p.sessionId);
    this.endSession(session, p.reason ?? SessionCloseReason.Closed, caller.info.id);
    return {};
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private endSession(session: SessionRecord, reason: string, by: string): void {
    if (!this.sessions.delete(session.info.sessionId)) return;
    const event: SessionClosedEvent = { sessionId: session.info.sessionId, reason, by };
    for (const id of [session.info.robotId, session.info.controlId]) {
      if (id === by) continue;
      const rec = this.endpoints.get(id);
      if (rec) this.notify(rec, 'session.closed', event);
    }
    if (session.state === 'active') this.log('info', 'session closed', { ...session.info, reason, by });
  }

  private broadcastPresence(change: PresenceChange, rec: EndpointRecord): void {
    if (rec.info.role !== 'robot') return;
    const event: PresenceEvent = { change, endpoint: copyInfo(rec.info) };
    for (const other of this.endpoints.values()) {
      if (other.info.role === 'control') this.notify(other, 'presence', event);
    }
  }

  private notify(rec: EndpointRecord, event: string, data: unknown): void {
    rec.conn?.rpc.notify(event, data);
  }

  private requireRegistered(conn: Connection): EndpointRecord {
    const rec = conn.endpointId ? this.endpoints.get(conn.endpointId) : undefined;
    if (!rec || rec.conn !== conn) throw new RoboServerError(ErrorCode.NotRegistered, 'Call register first');
    return rec;
  }

  private requireRole(rec: EndpointRecord, role: Role, method: string): void {
    if (rec.info.role !== role) {
      throw new RoboServerError(ErrorCode.RoleNotAllowed, `'${method}' is only available to ${role}-nodes`);
    }
  }

  private requireParty(caller: EndpointRecord, sessionId: string): SessionRecord {
    const session = this.sessions.get(sessionId);
    const id = caller.info.id;
    if (!session || (session.info.robotId !== id && session.info.controlId !== id)) {
      throw new RoboServerError(ErrorCode.SessionNotFound, `No session '${sessionId}' for this endpoint`);
    }
    return session;
  }
}

function peerOf(session: SessionRecord, id: string): string {
  return session.info.robotId === id ? session.info.controlId : session.info.robotId;
}

function copyInfo(info: EndpointInfo): EndpointInfo {
  return { ...info, capabilities: [...info.capabilities], meta: { ...info.meta } };
}

function rawToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}
