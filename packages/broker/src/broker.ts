import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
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
  type AuthChallenge,
  type AuthHelloResult,
  type AuthRefreshResult,
  type ConnectResult,
  type Grant,
  type EndpointInfo,
  type IceServer,
  type ListRobotsResult,
  type PresenceChange,
  type PresenceEvent,
  type PrincipalInfo,
  type RegisterResult,
  type RobotSessionsResult,
  type Role,
  type SessionClosedEvent,
  type SessionInfo,
  type SessionRequestParams,
  type SessionRequestResult,
  type SessionSignalEvent,
  type SessionTokenEvent,
} from '@roboserver/protocol';
import { coveredGrants, Permission, Resource, type Principal } from '@roboserver/security';
import { AccessControl } from './access.js';
import { CHALLENGE_TTL_MS, resolveBrokerSecurity, type BrokerSecurity, type BrokerSecurityOptions } from './security.js';
import { parseAuthRefresh, parseCloseSession, parseConnect, parseRegister, parseRobotSessions, parseSignal } from './validate.js';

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
  /**
   * Authentication, access control and session tokens. Omit for no security (anyone may register
   * and connect). See `devBrokerSecurity()` and `brokerSecurityFromConfig()`.
   */
  security?: BrokerSecurityOptions;
}

/**
 * Returns the STUN/TURN servers for an endpoint that just registered. With security enabled,
 * `principal` is its authenticated identity, e.g. to issue per-identity TURN credentials.
 */
export type IceServerProvider = (endpoint: EndpointInfo, principal?: Principal) => IceServer[];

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
  /** Security: the open challenge from auth.hello. */
  challenge?: { value: AuthChallenge; expiresAt: number };
  /** Security: closes the connection if it doesn't register in time. */
  registerTimer?: ReturnType<typeof setTimeout>;
  /** Security: closes the connection when its credential expires. */
  expiryTimer?: ReturnType<typeof setTimeout>;
}

interface EndpointRecord {
  info: EndpointInfo;
  conn: Connection | null;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  /** Security: who registered this ID. Only the same principal may take it over. */
  principal?: Principal;
  /** Security: presence events to this control-node, in order (each waits for an access check). */
  presenceChain?: Promise<void>;
}

interface SessionRecord {
  info: SessionInfo;
  state: 'pending' | 'active';
  /** Security: the rights granted for this session. Renewals can only narrow them. */
  grants?: Grant[];
  /** Security: the current session token. */
  token?: { token: string; expiresAt: number };
  /** Security: renews the token before it expires, re-checking access. */
  renewTimer?: ReturnType<typeof setTimeout>;
}

/** Renew session tokens when this fraction of their lifetime has passed. */
const RENEW_AT = 0.75;
/** After a failed renewal (e.g. the IAM is unreachable), try again this soon. */
const RENEW_RETRY_MS = 15_000;

const consoleLogger: BrokerLogger = (level, message, data) => {
  const line = `[broker] ${level.toUpperCase()} ${message}`;
  const args = data ? [line, data] : [line];
  if (level === 'error') console.error(...args);
  else if (level === 'warn') console.warn(...args);
  else console.log(...args);
};

/** Start a broker listening for WebSocket connections. */
export async function startBroker(options: BrokerOptions = {}): Promise<Broker> {
  const security = options.security
    ? await resolveBrokerSecurity(options.security, (message) => (options.log === false ? undefined : (options.log ?? consoleLogger)('warn', message)))
    : undefined;
  const core = new BrokerCore(options, security);
  await core.listen(options.port ?? DEFAULT_BROKER_PORT, options.host);
  return core;
}

class BrokerCore implements Broker {
  private readonly heartbeatIntervalMs: number;
  private readonly graceMs: number;
  private readonly sessionRequestTimeoutMs: number;
  private readonly iceServers: IceServer[] | IceServerProvider | undefined;
  private readonly security: BrokerSecurity | undefined;
  private readonly access: AccessControl | undefined;
  private readonly log: BrokerLogger;

  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly connections = new Set<Connection>();
  private readonly endpoints = new Map<string, EndpointRecord>();
  private readonly sessions = new Map<string, SessionRecord>();
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private reauthorizeTimer: ReturnType<typeof setTimeout> | undefined;
  private boundPort = 0;
  private boundHost = 'localhost';

  constructor(options: BrokerOptions, security: BrokerSecurity | undefined) {
    this.security = security;
    this.access = security ? new AccessControl(security.authorizer) : undefined;
    // Policy changed: re-check every session now, so revocations take effect without waiting.
    security?.authorizer.onPolicyChange?.(() => this.scheduleReauthorizeAll());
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
        if (this.security) {
          this.log('info', 'security enabled', {
            brokerId: this.security.brokerId,
            credentialTypes: [...this.security.identity.credentialTypes],
            requireTls: this.security.requireTls,
            insecureDev: this.security.insecureDev,
          });
        }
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
    clearTimeout(this.reauthorizeTimer);
    for (const session of this.sessions.values()) clearTimeout(session.renewTimer);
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
    if (path === '/robots') {
      // Unauthenticated: with security on, who may see which robot is decided per identity.
      if (this.security) return send(403, { error: 'not available when security is enabled' });
      return send(200, { robots: this.listRobots() } satisfies ListRobotsResult);
    }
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

    if (this.security) {
      const encrypted = (req.socket as TLSSocket).encrypted === true;
      const proxiedTls = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim() === 'https';
      if (this.security.requireTls && !encrypted && !proxiedTls) {
        this.log('warn', 'refused connection without TLS', { remote });
        socket.close(CloseCode.TlsRequired, 'TLS (wss://) required');
        return;
      }
      conn.registerTimer = setTimeout(() => {
        if (conn.endpointId) return;
        this.log('info', 'connection did not register in time', { remote });
        socket.close(CloseCode.AuthTimeout, 'Did not register in time');
      }, this.security.registerTimeoutMs);
    }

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
    clearTimeout(conn.registerTimer);
    clearTimeout(conn.expiryTimer);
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
    if (method === 'auth.hello') return this.hello(conn);
    if (method === 'register') return this.register(conn, params);
    const caller = this.requireRegistered(conn);
    switch (method) {
      case 'auth.refresh':
        return this.refreshAuth(conn, caller, params);
      case 'robots.list':
        this.requireRole(caller, 'control', method);
        return this.listRobotsFor(caller);
      case 'robot.sessions':
        this.requireRole(caller, 'control', method);
        return this.robotSessions(caller, params);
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

  private async register(conn: Connection, params: unknown): Promise<RegisterResult> {
    if (conn.endpointId) throw new RoboServerError(ErrorCode.AlreadyRegistered, 'This connection is already registered');
    const p = parseRegister(params);
    const id = p.id ?? randomId('control');

    let principal: Principal | undefined;
    if (this.security) {
      principal = await this.authenticate(conn, p.credential, p.role);
      await this.authorizeRegistration(conn, principal, p.role, id);
      if (this.connections.has(conn) === false) throw new RoboServerError(ErrorCode.ConnectionClosed, 'Connection closed');
      if (conn.endpointId) throw new RoboServerError(ErrorCode.AlreadyRegistered, 'This connection is already registered');
    }

    let rec = this.endpoints.get(id);
    if (rec && rec.info.role !== p.role) {
      throw new RoboServerError(ErrorCode.IdConflict, `ID '${id}' is registered with role '${rec.info.role}'`);
    }
    if (rec && principal && rec.principal && rec.principal.id !== principal.id) {
      // Only the identity that holds an ID may take it over, live or within its grace period.
      this.log('warn', 'refused takeover of an ID held by another identity', { id, holder: rec.principal.id, principal: principal.id });
      throw new RoboServerError(ErrorCode.IdConflict, `ID '${id}' is held by another identity`);
    }

    const info: EndpointInfo = {
      id,
      role: p.role,
      name: p.name ?? id,
      capabilities: p.capabilities ?? [],
      meta: p.meta ?? {},
      status: 'live',
    };
    if (principal?.org !== undefined) info.org = principal.org;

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
    if (principal) rec.principal = principal;
    conn.endpointId = id;
    clearTimeout(conn.registerTimer);
    if (principal) this.scheduleExpiry(conn, principal);

    const sessions = [...this.sessions.values()]
      .filter((s) => s.state === 'active' && (s.info.robotId === id || s.info.controlId === id))
      .map((s) => ({ ...s.info }));

    this.log('info', `${p.role} registered`, {
      id,
      remote: conn.remote,
      resumedSessions: sessions.length,
      ...(principal ? { principal: principal.id } : {}),
    });
    this.broadcastPresence('live', rec);

    const result: RegisterResult = {
      endpoint: copyInfo(info),
      sessions,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      graceMs: this.graceMs,
      iceServers: this.iceServersFor(info, principal),
    };
    if (this.security && principal) {
      result.security = { principal: principalInfo(principal), brokerId: this.security.brokerId, tokenKeys: await this.security.tokenKeys() };
      // Resumed sessions: hand over the latest tokens, which may have been renewed meanwhile. Sent
      // after the register response, once the client knows its sessions again.
      const resumed = sessions.map((s) => this.sessions.get(s.sessionId)).filter((s): s is SessionRecord => !!s?.token);
      if (resumed.length > 0) {
        const target = rec;
        setImmediate(() => {
          for (const session of resumed) if (this.sessions.has(session.info.sessionId)) this.notify(target, 'session.token', tokenEvent(session));
        });
      }
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Security
  // -------------------------------------------------------------------------

  /** Issue a single-use challenge. Allowed before registration, and again before `auth.refresh`. */
  private async hello(conn: Connection): Promise<AuthHelloResult> {
    if (!this.security) return { security: false };
    const challenge: AuthChallenge = {
      nonce: randomBytes(32).toString('base64url'),
      credentialTypes: [...this.security.identity.credentialTypes],
      brokerId: this.security.brokerId,
    };
    conn.challenge = { value: challenge, expiresAt: Date.now() + CHALLENGE_TTL_MS };
    return { security: true, challenge, tokenKeys: await this.security.tokenKeys(), requireTls: this.security.requireTls };
  }

  /** Verify a credential against the connection's open challenge. The challenge is used up either way. */
  private async authenticate(conn: Connection, credential: unknown, role: Role): Promise<Principal> {
    const security = this.security!;
    if (typeof credential !== 'object' || credential === null || typeof (credential as { type?: unknown }).type !== 'string') {
      throw new RoboServerError(ErrorCode.AuthRequired, 'This broker requires authentication: call auth.hello, then register with a credential');
    }
    const open = conn.challenge;
    conn.challenge = undefined;
    if (!open || open.expiresAt < Date.now()) {
      throw new RoboServerError(ErrorCode.AuthRequired, 'No valid challenge: call auth.hello right before registering');
    }
    let principal: Principal;
    try {
      principal = await security.identity.verify(credential as { type: string }, { challenge: open.value, remote: conn.remote, role });
    } catch (err) {
      // Details go to the log only; the endpoint learns just that it failed.
      this.log('warn', 'authentication failed', { remote: conn.remote, type: (credential as { type: string }).type, error: (err as Error).message });
      throw new RoboServerError(ErrorCode.AuthFailed, 'Authentication failed');
    }
    if (principal.expiresAt !== undefined && principal.expiresAt <= Date.now()) {
      throw new RoboServerError(ErrorCode.AuthFailed, 'Credential has expired');
    }
    return principal;
  }

  /**
   * May this principal register this ID? Robots must register under their own identity (the ID is
   * the principal ID, e.g. from the certificate), so no one can pose as another robot. Control-nodes
   * keep a per-connection ID; their principal is carried alongside. Then the IAM decides.
   */
  private async authorizeRegistration(conn: Connection, principal: Principal, role: Role, id: string): Promise<void> {
    if (role === 'robot' && id !== principal.id) {
      this.log('warn', 'refused robot ID that differs from its identity', { id, principal: principal.id });
      throw new RoboServerError(ErrorCode.Forbidden, `A robot must register with its own identity as ID ('${principal.id}')`);
    }
    const decision = await this.security!.authorizer.decide({
      principal,
      permission: Permission.EndpointRegister,
      resource: Resource.endpoint(id),
      context: { time: Date.now(), role, remote: conn.remote },
    });
    if (!decision.allow) {
      this.log('info', 'registration denied', { id, role, principal: principal.id, reason: decision.reason });
      throw new RoboServerError(ErrorCode.Forbidden, `Not allowed to register as ${role} '${id}'`);
    }
  }

  /** Replace the credential of a registered connection before it expires. Must prove the same principal. */
  private async refreshAuth(conn: Connection, caller: EndpointRecord, params: unknown): Promise<AuthRefreshResult> {
    if (!this.security) throw new RoboServerError(ErrorCode.UnknownMethod, 'Security is not enabled on this broker');
    const p = parseAuthRefresh(params);
    const principal = await this.authenticate(conn, p.credential, caller.info.role);
    if (caller.principal && principal.id !== caller.principal.id) {
      this.log('warn', 'refresh with a different identity refused', { id: caller.info.id, holder: caller.principal.id, principal: principal.id });
      throw new RoboServerError(ErrorCode.AuthFailed, 'Refreshed credential is for a different identity');
    }
    caller.principal = principal;
    this.access?.forget(principal.id); // Attributes may have changed.
    this.scheduleExpiry(conn, principal);
    this.log('debug', 'credential refreshed', { id: caller.info.id, principal: principal.id });
    return { principal: principalInfo(principal) };
  }

  /** Disconnect when the credential expires, unless refreshed first. */
  private scheduleExpiry(conn: Connection, principal: Principal): void {
    clearTimeout(conn.expiryTimer);
    conn.expiryTimer = undefined;
    if (principal.expiresAt === undefined) return;
    // setTimeout can't wait longer than about 24.8 days; re-check then.
    const delay = Math.min(Math.max(0, principal.expiresAt - Date.now()), 2_000_000_000);
    conn.expiryTimer = setTimeout(() => {
      if (principal.expiresAt! > Date.now()) return this.scheduleExpiry(conn, principal);
      this.log('info', 'credential expired; disconnecting', { id: conn.endpointId, principal: principal.id });
      conn.socket.close(CloseCode.AuthExpired, 'Credential expired');
    }, delay);
  }

  private iceServersFor(info: EndpointInfo, principal?: Principal): IceServer[] {
    const source = this.iceServers;
    if (!source) return [];
    if (Array.isArray(source)) return source.map((s) => ({ ...s }));
    try {
      return source(copyInfo(info), principal);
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
    // A robot the caller may not see is reported exactly like one that doesn't exist.
    if (!robot || robot.info.role !== 'robot' || !(await this.canSee(control, robot))) {
      throw new RoboServerError(ErrorCode.UnknownRobot, `No robot '${p.robotId}' is registered`);
    }
    if (!robot.conn) throw new RoboServerError(ErrorCode.RobotUnavailable, `Robot '${p.robotId}' is disconnected`);

    let grants: Grant[] | undefined;
    if (this.access && control.principal) {
      const { allowed, decision } = await this.access.check(control.principal, Permission.RobotConnect, Resource.robot(robot.info.id), robotTarget(robot), {
        role: 'control',
        ...(p.requested ? { requested: p.requested } : {}),
      });
      if (!allowed) {
        this.log('info', 'connect denied', { robotId: robot.info.id, controlId: control.info.id, principal: control.principal.id, reason: decision.reason });
        throw new RoboServerError(ErrorCode.Forbidden, `Not allowed to connect to robot '${p.robotId}'`);
      }
      grants = AccessControl.sanitizeGrants(decision.grants);
      if (!robot.conn) throw new RoboServerError(ErrorCode.RobotUnavailable, `Robot '${p.robotId}' is disconnected`);
    }

    const session: SessionRecord = {
      info: { sessionId: randomId('session'), robotId: robot.info.id, controlId: control.info.id },
      state: 'pending',
      ...(grants ? { grants } : {}),
    };
    this.sessions.set(session.info.sessionId, session);

    if (grants && control.principal) await this.issueToken(session, control.principal);

    const request: SessionRequestParams = {
      session: { ...session.info },
      control: copyInfo(control.info),
      meta: p.meta ?? {},
      ...(control.principal ? { principal: principalInfo(control.principal) } : {}),
      ...(grants ? { grants: grants.map((g) => ({ ...g })) } : {}),
      ...(session.token ? { token: session.token.token } : {}),
    };
    let answer: SessionRequestResult | undefined;
    try {
      if (!robot.conn) throw new RoboServerError(ErrorCode.ConnectionClosed, 'Robot disconnected');
      answer = await robot.conn.rpc.request<SessionRequestResult>('session.request', request, { timeoutMs: this.sessionRequestTimeoutMs });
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
    if (session.grants && control.principal) {
      // The robot may narrow the rights in acceptSession, never widen them.
      const narrowed = Array.isArray(answer?.grants) ? coveredGrants(AccessControl.sanitizeGrants(answer.grants), session.grants) : undefined;
      if (narrowed && !sameGrants(narrowed, session.grants)) {
        session.grants = narrowed;
        await this.issueToken(session, control.principal);
        this.notify(robot, 'session.token', tokenEvent(session));
      }
      this.scheduleRenewal(session);
    }
    this.log('info', 'session opened', { ...session.info, ...(session.grants ? { grants: session.grants.length } : {}) });
    return {
      ...session.info,
      ...(session.grants ? { grants: session.grants.map((g) => ({ ...g })) } : {}),
      ...(session.token ? { token: session.token.token, tokenExpiresAt: session.token.expiresAt } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Session tokens
  // -------------------------------------------------------------------------

  private async issueToken(session: SessionRecord, principal: Principal): Promise<void> {
    const issued = await this.security!.tokens.issue({
      sessionId: session.info.sessionId,
      robotId: session.info.robotId,
      controlId: session.info.controlId,
      principal,
      grants: session.grants ?? [],
    });
    session.token = { token: issued.token, expiresAt: issued.expiresAt };
  }

  private scheduleRenewal(session: SessionRecord, delayMs?: number): void {
    clearTimeout(session.renewTimer);
    if (!session.token || !this.sessions.has(session.info.sessionId)) return;
    const ttlMs = this.security!.sessionTokenTtlSec * 1000;
    const delay = delayMs ?? Math.max(1_000, session.token.expiresAt - Date.now() - ttlMs * (1 - RENEW_AT));
    session.renewTimer = setTimeout(() => void this.renewSession(session), delay);
    session.renewTimer.unref?.();
  }

  /**
   * Re-check the session with the IAM and send both parties a fresh token, or end the session if
   * it is no longer allowed. Rights can only stay the same or narrow.
   */
  private async renewSession(session: SessionRecord): Promise<void> {
    if (!this.sessions.has(session.info.sessionId) || session.state !== 'active' || !this.access) return;
    const control = this.endpoints.get(session.info.controlId);
    const robot = this.endpoints.get(session.info.robotId);
    if (!control?.principal || !robot) return; // Removal ends the session anyway.
    try {
      const visible = await this.canSee(control, robot);
      const { allowed, decision } = visible
        ? await this.access.check(control.principal, Permission.RobotConnect, Resource.robot(robot.info.id), robotTarget(robot), {
            role: 'control',
            requested: session.grants ?? [],
          })
        : { allowed: false, decision: { allow: false, reason: 'no longer visible' } };
      if (!this.sessions.has(session.info.sessionId)) return;
      if (!allowed) {
        this.log('info', 'session revoked', { ...session.info, principal: control.principal.id, reason: decision.reason });
        this.endSession(session, SessionCloseReason.Revoked, 'broker');
        return;
      }
      session.grants = coveredGrants(session.grants ?? [], AccessControl.sanitizeGrants(decision.grants));
      await this.issueToken(session, control.principal);
      if (!this.sessions.has(session.info.sessionId)) return;
      const event = tokenEvent(session);
      this.notify(robot, 'session.token', event);
      this.notify(control, 'session.token', event);
      this.log('debug', 'session token renewed', { ...session.info, grants: session.grants.length });
      this.scheduleRenewal(session);
    } catch (err) {
      this.log('warn', 'session token renewal failed; retrying', { ...session.info, error: (err as Error).message });
      this.scheduleRenewal(session, RENEW_RETRY_MS);
    }
  }

  /** Re-check all sessions soon (debounced), e.g. after a policy change. */
  private scheduleReauthorizeAll(): void {
    clearTimeout(this.reauthorizeTimer);
    this.reauthorizeTimer = setTimeout(() => {
      for (const session of this.sessions.values()) if (session.token) void this.renewSession(session);
    }, 100);
    this.reauthorizeTimer.unref?.();
  }

  /** Robots the control-node may see: all without security, else those allowed by `robot.discover`. */
  private async listRobotsFor(caller: EndpointRecord): Promise<ListRobotsResult> {
    const robots = this.listRobots();
    if (!this.access || !caller.principal) return { robots };
    const records = robots.map((r) => this.endpoints.get(r.id)).filter((r): r is EndpointRecord => !!r);
    const visible = await this.access.filter(caller.principal, Permission.RobotDiscover, records.map(robotTarget), (t) => Resource.robot(t.id), { role: 'control' });
    return { robots: robots.filter((r) => visible.has(r.id)) };
  }

  private async canSee(control: EndpointRecord, robot: EndpointRecord): Promise<boolean> {
    if (!this.access || !control.principal) return true;
    const { allowed } = await this.access.check(control.principal, Permission.RobotDiscover, Resource.robot(robot.info.id), robotTarget(robot), { role: 'control' });
    return allowed;
  }

  /** Who is connected to a robot. With security: needs `session.observe` on it (and seeing it). */
  private async robotSessions(caller: EndpointRecord, params: unknown): Promise<RobotSessionsResult> {
    const p = parseRobotSessions(params);
    const robot = this.endpoints.get(p.robotId);
    if (!robot || robot.info.role !== 'robot' || !(await this.canSee(caller, robot))) {
      throw new RoboServerError(ErrorCode.UnknownRobot, `No robot '${p.robotId}' is registered`);
    }
    if (this.access && caller.principal) {
      const { allowed } = await this.access.check(caller.principal, Permission.SessionObserve, Resource.robot(robot.info.id), robotTarget(robot), { role: 'control' });
      if (!allowed) throw new RoboServerError(ErrorCode.Forbidden, `Not allowed to see who is connected to robot '${p.robotId}'`);
    }
    const sessions = [...this.sessions.values()]
      .filter((s) => s.state === 'active' && s.info.robotId === robot.info.id)
      .map((s) => {
        const control = this.endpoints.get(s.info.controlId);
        return {
          sessionId: s.info.sessionId,
          controlId: s.info.controlId,
          controlName: control?.info.name ?? s.info.controlId,
          ...(control?.principal ? { principal: principalInfo(control.principal) } : {}),
        };
      });
    return { sessions };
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
    clearTimeout(session.renewTimer);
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
    const target = robotTarget(rec);
    for (const other of this.endpoints.values()) {
      if (other.info.role !== 'control') continue;
      const access = this.access;
      const viewer = other.principal;
      if (!access || !viewer) {
        this.notify(other, 'presence', event);
        continue;
      }
      // Only to control-nodes that may see the robot; chained so events keep their order.
      other.presenceChain = (other.presenceChain ?? Promise.resolve())
        .then(async () => {
          const { allowed } = await access.check(viewer, Permission.RobotDiscover, Resource.robot(target.id), target, { role: 'control' });
          if (allowed) this.notify(other, 'presence', event);
        })
        .catch((err: Error) => this.log('error', 'presence access check failed', { error: err.message }));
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

function robotTarget(rec: EndpointRecord): { id: string; principal?: Principal } {
  return rec.principal ? { id: rec.info.id, principal: rec.principal } : { id: rec.info.id };
}

function principalInfo(p: Principal): PrincipalInfo {
  const info: PrincipalInfo = { id: p.id, kind: p.kind };
  if (p.org !== undefined) info.org = p.org;
  if (p.name !== undefined) info.name = p.name;
  if (p.expiresAt !== undefined) info.expiresAt = p.expiresAt;
  return info;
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

function tokenEvent(session: SessionRecord): SessionTokenEvent {
  return {
    sessionId: session.info.sessionId,
    token: session.token!.token,
    expiresAt: session.token!.expiresAt,
    grants: (session.grants ?? []).map((g) => ({ ...g })),
  };
}

function sameGrants(a: readonly Grant[], b: readonly Grant[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
