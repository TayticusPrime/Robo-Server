import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  ErrorCode,
  RoboServerError,
  RpcConnection,
  type RequestHandler,
  type RequestOptions,
} from '@roboserver/protocol';
import { Emitter } from './emitter.js';
import type { Session } from './session.js';

/** WebRTC signals carried inside `session.signal`. Other signal payloads are left to the application. */
export type PeerSignal =
  | { type: 'webrtc.description'; description: RTCSessionDescriptionInit }
  | { type: 'webrtc.candidate'; candidate: RTCIceCandidateInit };

export interface PeerLinkOptions {
  /** Tracks this side sends. The robot side can only send kinds the controller asked to receive. */
  localStream?: MediaStream | null;
  /**
   * Controller side only: which media kinds to ask the robot for. Default: audio and video.
   * The controller always makes the offer, so it decides which media can flow.
   */
  receive?: { audio?: boolean; video?: boolean };
  /**
   * STUN/TURN servers. Default: `session.iceServers`, i.e. the broker's defaults plus the client's
   * local `iceServers`. Passing a list here replaces that.
   */
  iceServers?: RTCIceServer[];
  /** `"relay"` uses TURN only (useful to test a TURN server). Default `"all"`. */
  iceTransportPolicy?: RTCIceTransportPolicy;
  /** Time allowed until the data channel opens. Default 15 s. */
  connectTimeoutMs?: number;
  /** Default timeout for `request()` over the data channel. Default 10 s. */
  requestTimeoutMs?: number;
  /**
   * RTCPeerConnection implementation. Defaults to the global one (browsers). In Node.js, pass one
   * from a WebRTC library such as @roamhq/wrtc, together with its `MediaStream`.
   */
  RTCPeerConnection?: typeof RTCPeerConnection;
  /** MediaStream implementation, for `remoteStream`. Defaults to the global one (browsers). */
  MediaStream?: typeof MediaStream;
}

export type PeerLinkState = 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed';

export interface PeerLinkEvents {
  state: { state: PeerLinkState; previous: PeerLinkState };
  /** The data channel opened; `send` and `request` now work. */
  open: undefined;
  /** A media track arrived from the other side. It is also added to `remoteStream`. */
  track: { track: MediaStreamTrack };
  /** A message sent with `send()` by the other side. */
  message: unknown;
  closed: { reason: string };
}

const DATA_CHANNEL_LABEL = 'roboserver';
const DATA_CHANNEL_ID = 0;

// Plain copies instead of toJSON(), which not every RTCPeerConnection implementation provides.
function candidateInit(c: RTCIceCandidate): RTCIceCandidateInit {
  const init: RTCIceCandidateInit = { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex };
  if (c.usernameFragment) init.usernameFragment = c.usernameFragment;
  return init;
}

function descriptionInit(d: RTCSessionDescription): RTCSessionDescriptionInit {
  return { type: d.type, sdp: d.sdp };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A direct WebRTC connection between the two parties of a session: media tracks plus one
 * ordered, reliable JSON data channel. The broker only relays the setup messages.
 *
 * Create one on each side as soon as the session exists:
 * the control-node side makes the offer, the robot-node side answers.
 */
export class PeerLink extends Emitter<PeerLinkEvents> {
  readonly session: Session;
  /** The underlying connection, for stats or advanced use. */
  readonly connection: RTCPeerConnection;
  /** Media received from the other side. Attach it to a `<video>` element. */
  readonly remoteStream: MediaStream;
  /** Resolves when the data channel opens; rejects on timeout, failure, or close. */
  readonly ready: Promise<void>;

  private readonly isOfferer: boolean;
  private readonly channel: RTCDataChannel;
  private readonly rpc: RpcConnection;
  private readonly pendingLocalTracks: MediaStreamTrack[] = [];
  private readonly pendingCandidates: RTCIceCandidateInit[] = [];
  private requestHandler: RequestHandler | undefined;
  private signalQueue: Promise<void> = Promise.resolve();
  private makingOffer = false;
  private stateValue: PeerLinkState = 'connecting';
  private readyResolve!: () => void;
  private readyReject!: (err: Error) => void;
  private readySettled = false;
  private readyTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly unsubscribe: (() => void)[] = [];

  /** Start the WebRTC connection for a session. */
  static open(session: Session, options: PeerLinkOptions = {}): PeerLink {
    return new PeerLink(session, options);
  }

  private constructor(session: Session, options: PeerLinkOptions) {
    super();
    this.session = session;
    this.isOfferer = session.localRole === 'control';

    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.ready.catch(() => {}); // Callers that don't await ready shouldn't see an unhandled rejection.

    const PC = options.RTCPeerConnection ?? (globalThis as { RTCPeerConnection?: typeof RTCPeerConnection }).RTCPeerConnection;
    if (!PC) throw new Error('No RTCPeerConnection available: pass options.RTCPeerConnection');

    const pc = new PC({
      iceServers: options.iceServers ?? session.iceServers,
      iceTransportPolicy: options.iceTransportPolicy ?? 'all',
    });
    this.connection = pc;
    const Stream = options.MediaStream ?? (globalThis as { MediaStream?: typeof MediaStream }).MediaStream;
    if (!Stream) throw new Error('No MediaStream available: pass options.MediaStream');
    this.remoteStream = new Stream();

    // Pre-agreed channel on both sides: no extra signaling, and it exists immediately.
    this.channel = pc.createDataChannel(DATA_CHANNEL_LABEL, { negotiated: true, id: DATA_CHANNEL_ID });
    this.rpc = new RpcConnection({
      send: (text) => this.channel.send(text),
      onEvent: (event, data) => {
        if (event === 'message') this.emit('message', data);
      },
      onRequest: (method, params) => {
        if (!this.requestHandler) throw new RoboServerError(ErrorCode.UnknownMethod, `Unknown method '${method}'`);
        return this.requestHandler(method, params);
      },
      defaultTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    this.channel.onopen = () => {
      this.settleReady();
      this.emit('open', undefined);
    };
    this.channel.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data === 'string') this.rpc.handleMessage(ev.data);
    };
    this.channel.onclose = () => void this.shutdown('Data channel closed', true);

    pc.onicecandidate = (ev) => {
      if (ev.candidate) this.sendSignal({ type: 'webrtc.candidate', candidate: candidateInit(ev.candidate) });
    };
    pc.ontrack = (ev) => {
      this.remoteStream.addTrack(ev.track);
      this.emit('track', { track: ev.track });
    };
    pc.onconnectionstatechange = () => this.handleConnectionState();
    pc.onnegotiationneeded = () => {
      // Only the control side ever offers, so there is never an offer collision ("glare").
      if (this.isOfferer) void this.negotiate();
    };

    const tracks = options.localStream?.getTracks() ?? [];
    if (this.isOfferer) {
      for (const track of tracks) pc.addTrack(track, options.localStream!);
      for (const kind of ['audio', 'video'] as const) {
        const wanted = options.receive?.[kind] ?? true;
        if (wanted && !tracks.some((t) => t.kind === kind)) pc.addTransceiver(kind, { direction: 'recvonly' });
      }
    } else {
      // The answerer attaches its tracks once it sees which media the offer asks for.
      this.pendingLocalTracks.push(...tracks);
    }

    this.unsubscribe.push(
      session.on('signal', (data) => this.enqueueSignal(data)),
      session.on('closed', ({ reason }) => void this.shutdown(reason, false)),
    );

    const timeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.readyTimer = setTimeout(() => {
      this.settleReady(new RoboServerError(ErrorCode.Timeout, `Peer connection did not open within ${timeoutMs} ms`));
    }, timeoutMs);
  }

  get state(): PeerLinkState {
    return this.stateValue;
  }

  /** True once the data channel is open. */
  get isOpen(): boolean {
    return this.channel.readyState === 'open';
  }

  /** Send any JSON value to the other side, which receives it as a `message` event. */
  send(data: unknown): void {
    if (!this.isOpen) throw new RoboServerError(ErrorCode.ConnectionClosed, 'Data channel is not open');
    this.rpc.notify('message', data);
  }

  /** Ask the other side and wait for its answer, with a timeout. */
  request<R = unknown>(method: string, params?: unknown, options?: RequestOptions): Promise<R> {
    if (!this.isOpen) return Promise.reject(new RoboServerError(ErrorCode.ConnectionClosed, 'Data channel is not open'));
    return this.rpc.request<R>(method, params, options);
  }

  /** Answer `request()` calls from the other side. Throw a RoboServerError to answer with an error. */
  onRequest(handler: RequestHandler): void {
    this.requestHandler = handler;
  }

  getStats(): Promise<RTCStatsReport> {
    return this.connection.getStats();
  }

  /** Close the connection and its session. */
  async close(reason = 'closed'): Promise<void> {
    await this.shutdown(reason, true);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private sendSignal(signal: PeerSignal): void {
    if (this.stateValue === 'closed') return;
    this.session.signal(signal).catch((err: Error) => {
      console.warn(`[roboserver] could not relay ${signal.type}: ${err.message}`);
    });
  }

  /** Handle signals one at a time, in order: each step awaits the previous one. */
  private enqueueSignal(data: unknown): void {
    if (!isObject(data) || typeof data.type !== 'string' || !data.type.startsWith('webrtc.')) return;
    this.signalQueue = this.signalQueue
      .then(() => this.handleSignal(data as unknown as PeerSignal))
      .catch((err: Error) => this.fail(err));
  }

  private async handleSignal(signal: PeerSignal): Promise<void> {
    if (this.stateValue === 'closed') return;
    const pc = this.connection;

    if (signal.type === 'webrtc.candidate') {
      if (pc.remoteDescription) await this.addCandidate(signal.candidate);
      else this.pendingCandidates.push(signal.candidate);
      return;
    }

    const description = signal.description;
    if (description.type === 'offer' && !this.isOfferer) {
      await pc.setRemoteDescription(description);
      this.attachLocalTracks();
      await pc.setLocalDescription(await pc.createAnswer());
      this.sendSignal({ type: 'webrtc.description', description: descriptionInit(pc.localDescription!) });
    } else if (description.type === 'answer' && this.isOfferer) {
      await pc.setRemoteDescription(description);
    } else {
      return; // Unexpected for this role; ignore.
    }
    for (const candidate of this.pendingCandidates.splice(0)) await this.addCandidate(candidate);
  }

  private async addCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await this.connection.addIceCandidate(candidate);
    } catch (err) {
      console.warn(`[roboserver] ignored ICE candidate: ${(err as Error).message}`);
    }
  }

  /** Robot side: put local tracks on the transceivers the controller's offer created. */
  private attachLocalTracks(): void {
    if (this.pendingLocalTracks.length === 0) return;
    const free = this.connection.getTransceivers().filter((t) => t.mid !== null && !t.sender.track && t.direction !== 'stopped');
    for (const track of this.pendingLocalTracks.splice(0)) {
      const transceiver = free.find((t) => t.receiver.track.kind === track.kind);
      if (!transceiver) {
        console.warn(`[roboserver] the controller did not ask for ${track.kind}; track not sent`);
        continue;
      }
      free.splice(free.indexOf(transceiver), 1);
      void transceiver.sender.replaceTrack(track);
      transceiver.direction = 'sendrecv'; // The answer narrows this to what the offer allows.
    }
  }

  private async negotiate(): Promise<void> {
    if (this.makingOffer || this.stateValue === 'closed') return;
    const pc = this.connection;
    if (pc.signalingState !== 'stable') return;
    this.makingOffer = true;
    try {
      await pc.setLocalDescription(await pc.createOffer());
      this.sendSignal({ type: 'webrtc.description', description: descriptionInit(pc.localDescription!) });
    } catch (err) {
      this.fail(err as Error);
    } finally {
      this.makingOffer = false;
    }
  }

  private handleConnectionState(): void {
    const s = this.connection.connectionState;
    const next: PeerLinkState =
      s === 'connected' ? 'connected' : s === 'disconnected' ? 'disconnected' : s === 'failed' ? 'failed' : s === 'closed' ? 'closed' : 'connecting';
    this.setState(next);
    if (next === 'failed') {
      this.settleReady(new RoboServerError(ErrorCode.PeerUnavailable, 'Peer connection failed'));
    }
  }

  private setState(state: PeerLinkState): void {
    if (state === this.stateValue || this.stateValue === 'closed') return;
    const previous = this.stateValue;
    this.stateValue = state;
    this.emit('state', { state, previous });
  }

  private settleReady(error?: Error): void {
    if (this.readySettled) return;
    this.readySettled = true;
    if (this.readyTimer) clearTimeout(this.readyTimer);
    if (error) this.readyReject(error);
    else this.readyResolve();
  }

  private fail(err: Error): void {
    console.warn(`[roboserver] peer link error: ${err.message}`);
    this.settleReady(err);
  }

  private async shutdown(reason: string, closeSession: boolean): Promise<void> {
    if (this.stateValue === 'closed') return;
    this.setState('closed');
    this.settleReady(new RoboServerError(ErrorCode.ConnectionClosed, `Peer link closed: ${reason}`));
    for (const off of this.unsubscribe.splice(0)) off();
    this.rpc.close(reason);
    this.channel.onclose = null;
    this.channel.close();
    this.connection.close();
    this.emit('closed', { reason });
    if (closeSession) await this.session.close(reason).catch(() => {});
  }
}
