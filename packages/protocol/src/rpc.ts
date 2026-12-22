import { DEFAULT_REQUEST_TIMEOUT_MS } from './defaults.js';
import { ErrorCode, RoboServerError, toRoboServerError } from './errors.js';
import { encodeFrame, parseFrame, type Frame, type RequestFrame } from './frames.js';

export type RequestHandler = (method: string, params: unknown) => unknown | Promise<unknown>;
/** `topic` is set only if the frame carried one (data-channel messages). */
export type EventHandler = (event: string, data: unknown, topic: string | undefined) => void;

export interface RpcConnectionOptions {
  /** Sends one text message on the underlying socket. */
  send: (text: string) => void;
  /** Answers requests from the other side. Throw a RoboServerError to answer with an error. */
  onRequest?: RequestHandler;
  onEvent?: EventHandler;
  /** Called when a message is not a valid frame. */
  onInvalidFrame?: (raw: string) => void;
  defaultTimeoutMs?: number;
}

export interface RequestOptions {
  timeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: RoboServerError) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Request/response and events over one socket. Transport-neutral: the owner feeds
 * incoming text to `handleMessage` and calls `close` when the socket closes.
 * Every request has a timeout; pending requests fail when the connection closes.
 */
export class RpcConnection {
  private nextId = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private closed = false;

  constructor(private readonly options: RpcConnectionOptions) {}

  get isClosed(): boolean {
    return this.closed;
  }

  request<Result = unknown>(method: string, params?: unknown, options: RequestOptions = {}): Promise<Result> {
    if (this.closed) {
      return Promise.reject(new RoboServerError(ErrorCode.ConnectionClosed, 'Connection is closed'));
    }
    const id = String(this.nextId++);
    const timeoutMs = options.timeoutMs ?? this.options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    return new Promise<Result>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RoboServerError(ErrorCode.Timeout, `Request '${method}' timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });

      try {
        this.options.send(encodeFrame({ kind: 'request', id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new RoboServerError(ErrorCode.ConnectionClosed, `Could not send '${method}': ${toRoboServerError(err).message}`));
      }
    });
  }

  /** Send a one-way event, optionally with a topic. Silently dropped if the connection is closed. */
  notify(event: string, data?: unknown, topic?: string): void {
    if (this.closed) return;
    try {
      this.options.send(encodeFrame(topic === undefined ? { kind: 'event', event, data } : { kind: 'event', event, data, topic }));
    } catch {
      // Socket is going away; the close handler cleans up.
    }
  }

  /** Feed one incoming text message. */
  handleMessage(text: string): void {
    if (this.closed) return;
    const frame = parseFrame(text);
    if (!frame) {
      this.options.onInvalidFrame?.(text);
      return;
    }
    switch (frame.kind) {
      case 'response': {
        const pending = this.pending.get(frame.id);
        if (!pending) return; // Late answer after a timeout.
        this.pending.delete(frame.id);
        clearTimeout(pending.timer);
        if (frame.ok) pending.resolve(frame.result);
        else pending.reject(RoboServerError.fromPayload(frame.error));
        return;
      }
      case 'event':
        this.options.onEvent?.(frame.event, frame.data, frame.topic);
        return;
      case 'request':
        void this.answer(frame);
        return;
    }
  }

  /** Fail every pending request and refuse new ones. */
  close(reason = 'Connection closed'): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new RoboServerError(ErrorCode.ConnectionClosed, reason));
    }
    this.pending.clear();
  }

  private async answer(frame: RequestFrame): Promise<void> {
    let response: Frame;
    try {
      if (!this.options.onRequest) {
        throw new RoboServerError(ErrorCode.UnknownMethod, `Unknown method '${frame.method}'`);
      }
      const result = await this.options.onRequest(frame.method, frame.params);
      response = { kind: 'response', id: frame.id, ok: true, result: result ?? {} };
    } catch (err) {
      response = { kind: 'response', id: frame.id, ok: false, error: toRoboServerError(err).toPayload() };
    }
    if (this.closed) return;
    try {
      this.options.send(encodeFrame(response));
    } catch {
      // Socket is going away.
    }
  }
}
