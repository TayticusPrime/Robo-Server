import {
  CloseCode,
  DEFAULT_RECONNECT_INITIAL_DELAY_MS,
  DEFAULT_RECONNECT_MAX_DELAY_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  ErrorCode,
  RoboServerError,
  RpcConnection,
  SessionCloseReason,
  type EndpointInfo,
  type IceServer,
  type RegisterParams,
  type RegisterResult,
  type Role,
  type SessionClosedEvent,
  type SessionInfo,
  type SessionSignalEvent,
} from '@roboserver/protocol';
import { Emitter } from './emitter.js';
import { Session, type SessionTransport } from './session.js';

/** Constructor compatible with the standard browser WebSocket. */
export type WebSocketConstructor = new (url: string) => WebSocket;

export type ConnectionState = 'idle' | 'connecting' | 'registered' | 'reconnecting' | 'stopped';

export interface ReconnectOptions {
  /** Default true. */
  enabled?: boolean;
  /** First retry delay. Default 500 ms. */
  initialDelayMs?: number;
  /** Delay cap for exponential backoff. Default 10 s. */
  maxDelayMs?: number;
  /** Default unlimited. */
  maxAttempts?: number;
}

export interface BrokerClientOptions {
  /** Broker WebSocket URL, e.g. ws://localhost:8080 */
  brokerUrl: string;
  /** Default timeout for requests to the broker. Default 10 s. */
  requestTimeoutMs?: number;
  reconnect?: ReconnectOptions;
  /**
   * STUN/TURN servers added locally, after the ones the broker hands out at registration.
   * Default none.
   */
  iceServers?: IceServer[];
  /** Use the STUN/TURN servers the broker provides. Default true. */
  useBrokerIceServers?: boolean;
  /** WebSocket implementation. Defaults to the global `WebSocket` (browsers, Node 22+). */
  WebSocket?: WebSocketConstructor;
}

export interface BrokerClientEvents {
  state: { state: ConnectionState; previous: ConnectionState };
  /** Registered with the broker. `resumed` is true after a reconnect. */
  registered: { endpoint: EndpointInfo; resumed: boolean };
  /** Lost the broker connection. */
  disconnected: { code: number; reason: string; willReconnect: boolean };
  /** Non-fatal problems, e.g. a failed registration attempt. */
  error: { error: Error };
}

interface StartWaiter {
  resolve: (endpoint: EndpointInfo) => void;
  reject: (err: Error) => void;
}

const FATAL_REGISTER_CODES: ReadonlySet<string> = new Set([ErrorCode.BadRequest, ErrorCode.IdConflict]);

/**
 * Shared connection logic for robot-nodes and control-nodes: one WebSocket to the broker,
 * registration, automatic reconnect with backoff, and session bookkeeping.
 */
export abstract class BrokerClient<Events extends BrokerClientEvents> extends Emitter<Events> {
  protected abstract readonly role: Role;

  protected readonly sessions = new Map<string, Session>();

  private readonly brokerUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly reconnect: Required<ReconnectOptions>;
  private readonly WebSocketImpl: WebSocketConstructor | undefined;
  private readonly localIceServers: IceServer[];
  private readonly useBrokerIceServers: boolean;
  private brokerIceServers: IceServer[] = [];

  private socket: WebSocket | null = null;
  private rpc: RpcConnection | null = null;
  private stateValue: ConnectionState = 'idle';
  private endpointValue: EndpointInfo | null = null;
  private everRegistered = false;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private startWaiters: StartWaiter[] = [];

  private readonly sessionTransport: SessionTransport = {
    request: (method, params) => this.request(method, params),
    forget: (sessionId) => {
      this.sessions.delete(sessionId);
    },
  };

  constructor(options: BrokerClientOptions) {
    super();
    this.brokerUrl = options.brokerUrl;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.reconnect = {
      enabled: options.reconnect?.enabled ?? true,
      initialDelayMs: options.reconnect?.initialDelayMs ?? DEFAULT_RECONNECT_INITIAL_DELAY_MS,
      maxDelayMs: options.reconnect?.maxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS,
      maxAttempts: options.reconnect?.maxAttempts ?? Number.POSITIVE_INFINITY,
    };
    this.WebSocketImpl = options.WebSocket;
    this.localIceServers = options.iceServers ? options.iceServers.map((s) => ({ ...s })) : [];
    this.useBrokerIceServers = options.useBrokerIceServers ?? true;
  }

  /**
   * STUN/TURN servers for peer connections: the broker's (from the latest registration, unless
   * `useBrokerIceServers` is false) followed by the local `iceServers` option.
   */
  get iceServers(): IceServer[] {
    const fromBroker = this.useBrokerIceServers ? this.brokerIceServers : [];
    return [...fromBroker, ...this.localIceServers].map((s) => ({ ...s }));
  }

  get state(): ConnectionState {
    return this.stateValue;
  }

  /** This endpoint as the broker last reported it, or null before the first registration. */
  get endpoint(): EndpointInfo | null {
    return this.endpointValue;
  }

  /**
   * Connect and register. Resolves on the first successful registration.
   * With reconnect enabled it keeps retrying until registered or `stop()` is called.
   */
  start(): Promise<EndpointInfo> {
    if (this.stateValue === 'registered' && this.endpointValue) return Promise.resolve(this.endpointValue);
    const promise = new Promise<EndpointInfo>((resolve, reject) => this.startWaiters.push({ resolve, reject }));
    if (this.stateValue === 'idle' || this.stateValue === 'stopped') {
      this.attempts = 0;
      this.openSocket();
    }
    return promise;
  }

  /** Close all sessions, disconnect, and stop reconnecting. */
  async stop(): Promise<void> {
    if (this.stateValue === 'stopped' || this.stateValue === 'idle') return;
    const closing = [...this.sessions.values()].map((s) => s.close(SessionCloseReason.Stopped).catch(() => {}));
    await Promise.all(closing);
    this.shutdown(1000, 'Client stopped', new RoboServerError(ErrorCode.ConnectionClosed, 'Client stopped'));
  }

  /** Send a request to the broker. Fails immediately when not registered. */
  protected request<R = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<R> {
    if (!this.rpc || this.stateValue !== 'registered') {
      return Promise.reject(new RoboServerError(ErrorCode.ConnectionClosed, 'Not connected to the broker'));
    }
    return this.rpc.request<R>(method, params, { timeoutMs: timeoutMs ?? this.requestTimeoutMs });
  }

  protected createSession(info: SessionInfo): Session {
    const session = new Session(info, this.role, this.sessionTransport, this.iceServers);
    this.sessions.set(session.id, session);
    return session;
  }

  /** Parameters for the `register` request. */
  protected abstract registrationParams(): RegisterParams;

  /** Requests from the broker. Robot-nodes override this. */
  protected handleRequest(method: string, _params: unknown): unknown | Promise<unknown> {
    throw new RoboServerError(ErrorCode.UnknownMethod, `Unknown method '${method}'`);
  }

  /** Events from the broker not handled by the base class. */
  protected handleEvent(_event: string, _data: unknown): void {}

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private setState(state: ConnectionState): void {
    if (state === this.stateValue) return;
    const previous = this.stateValue;
    this.stateValue = state;
    this.emitBase('state', { state, previous });
  }

  private emitBase<K extends keyof BrokerClientEvents>(event: K, payload: BrokerClientEvents[K]): void {
    (this.emit as (e: K, p: BrokerClientEvents[K]) => void)(event, payload);
  }

  private openSocket(): void {
    const WS = this.WebSocketImpl ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
    if (!WS) {
      this.shutdown(1000, 'No WebSocket', new Error('No WebSocket implementation: pass options.WebSocket'));
      return;
    }
    this.setState(this.everRegistered ? 'reconnecting' : 'connecting');

    let socket: WebSocket;
    try {
      socket = new WS(this.brokerUrl);
    } catch (err) {
      // Invalid URL and similar errors are not recoverable by retrying.
      this.shutdown(1000, 'Invalid broker URL', err instanceof Error ? err : new Error(String(err)));
      return;
    }
    const rpc = new RpcConnection({
      send: (text) => socket.send(text),
      onRequest: (method, params) => this.handleRequest(method, params),
      onEvent: (event, data) => this.dispatchEvent(event, data),
      defaultTimeoutMs: this.requestTimeoutMs,
    });
    this.socket = socket;
    this.rpc = rpc;

    socket.addEventListener('open', () => {
      if (this.socket === socket) void this.register(socket, rpc);
    });
    socket.addEventListener('message', (ev: MessageEvent) => {
      if (this.socket === socket && typeof ev.data === 'string') rpc.handleMessage(ev.data);
    });
    socket.addEventListener('close', (ev: CloseEvent) => this.handleClose(socket, rpc, ev.code, ev.reason));
    // 'error' is always followed by 'close'; handled there.
    socket.addEventListener('error', () => {});
  }

  private async register(socket: WebSocket, rpc: RpcConnection): Promise<void> {
    let result: RegisterResult;
    try {
      result = await rpc.request<RegisterResult>('register', this.registrationParams());
    } catch (err) {
      if (this.socket !== socket) return;
      const error = err instanceof Error ? err : new Error(String(err));
      this.emitBase('error', { error });
      if (err instanceof RoboServerError && FATAL_REGISTER_CODES.has(err.code)) {
        this.shutdown(1000, 'Registration refused', error);
      } else {
        socket.close(); // Retry through the normal reconnect path.
      }
      return;
    }
    if (this.socket !== socket) return;

    const resumed = this.everRegistered;
    this.everRegistered = true;
    this.attempts = 0;
    this.endpointValue = result.endpoint;
    this.brokerIceServers = sanitizeIceServers(result.iceServers);
    this.reconcileSessions(result.sessions);
    this.setState('registered');
    this.emitBase('registered', { endpoint: result.endpoint, resumed });
    for (const waiter of this.startWaiters.splice(0)) waiter.resolve(result.endpoint);
  }

  /** After (re)registering, drop sessions the broker no longer has and close ones only the broker has. */
  private reconcileSessions(remote: SessionInfo[]): void {
    const remoteIds = new Set(remote.map((s) => s.sessionId));
    for (const session of [...this.sessions.values()]) {
      if (!remoteIds.has(session.id)) session.end(SessionCloseReason.Expired, 'broker');
    }
    for (const info of remote) {
      if (!this.sessions.has(info.sessionId)) {
        void this.rpc
          ?.request('session.close', { sessionId: info.sessionId, reason: SessionCloseReason.Expired })
          .catch(() => {});
      }
    }
  }

  private dispatchEvent(event: string, data: unknown): void {
    if (event === 'session.signal') {
      const e = data as SessionSignalEvent;
      this.sessions.get(e?.sessionId)?.receive(e.data);
      return;
    }
    if (event === 'session.closed') {
      const e = data as SessionClosedEvent;
      this.sessions.get(e?.sessionId)?.end(e.reason, e.by);
      return;
    }
    this.handleEvent(event, data);
  }

  private handleClose(socket: WebSocket, rpc: RpcConnection, code: number, reason: string): void {
    if (this.socket !== socket) return;
    rpc.close(`Broker connection closed (${code})`);
    this.socket = null;
    this.rpc = null;

    if (code === CloseCode.Replaced) {
      // Another client registered with our ID. Reconnecting would make the two fight.
      this.emitBase('disconnected', { code, reason, willReconnect: false });
      this.shutdown(code, reason, new RoboServerError(ErrorCode.IdConflict, 'Replaced by another connection with the same ID'));
      return;
    }

    const willReconnect = this.reconnect.enabled && this.attempts < this.reconnect.maxAttempts;
    this.emitBase('disconnected', { code, reason, willReconnect });
    if (!willReconnect) {
      this.shutdown(code, reason, new RoboServerError(ErrorCode.ConnectionClosed, `Broker connection closed (${code})`));
      return;
    }

    const base = Math.min(this.reconnect.maxDelayMs, this.reconnect.initialDelayMs * 2 ** this.attempts);
    const delay = Math.round(base / 2 + Math.random() * (base / 2));
    this.attempts++;
    this.setState('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stateValue === 'reconnecting') this.openSocket();
    }, delay);
  }

  private shutdown(code: number, reason: string, error: Error): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const socket = this.socket;
    this.socket = null;
    this.rpc?.close(reason);
    this.rpc = null;
    if (socket && socket.readyState <= 1) socket.close(code === 1000 || (code >= 3000 && code < 5000) ? code : 1000, reason);
    for (const session of [...this.sessions.values()]) session.end(SessionCloseReason.Stopped, this.endpointValue?.id ?? '');
    this.setState('stopped');
    for (const waiter of this.startWaiters.splice(0)) waiter.reject(error);
  }
}

/** Keep well-formed entries only, so a bad broker reply can't break RTCPeerConnection creation. */
function sanitizeIceServers(value: unknown): IceServer[] {
  if (!Array.isArray(value)) return [];
  const result: IceServer[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue;
    const { urls, username, credential } = item as Record<string, unknown>;
    const urlList = typeof urls === 'string' ? urls : Array.isArray(urls) && urls.every((u) => typeof u === 'string') ? (urls as string[]) : null;
    if (!urlList || urlList.length === 0) continue;
    const server: IceServer = { urls: urlList };
    if (typeof username === 'string') server.username = username;
    if (typeof credential === 'string') server.credential = credential;
    result.push(server);
  }
  return result;
}
