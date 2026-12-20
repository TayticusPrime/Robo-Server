import { randomInt } from 'node:crypto';
import {
  Audio,
  H264RtpPacketizer,
  PeerConnection,
  RtcpNackResponder,
  RtcpSrReporter,
  RtpPacketizationConfig,
  Video,
  type DataChannel,
  type SelectedCandidateInfo,
  type Track,
} from 'node-datachannel';
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  ErrorCode,
  RoboServerError,
  RpcConnection,
  type IceServer,
  type RequestHandler,
  type RequestOptions,
} from '@roboserver/protocol';
import { Emitter, type PeerLinkState, type PeerSignal, type Session } from '@roboserver/client';
import { containsKeyframe } from './h264.js';
import { toNodeDataChannelIceServers } from './ice.js';
import { parseOfferMedia, pickH264, type SdpMedia } from './sdp.js';

export interface NodePeerLinkOptions {
  /**
   * Send video in this format. `"h264"`: pass encoded H.264 frames to `sendVideoFrame()`; they are
   * sent as they are, without re-encoding. Default `false` (data channel only).
   */
  video?: 'h264' | false;
  /** STUN/TURN servers. Default: `session.iceServers` (the broker's, plus local additions). */
  iceServers?: IceServer[];
  /** `"relay"` uses TURN only. Default `"all"`. */
  iceTransportPolicy?: 'all' | 'relay';
  /** Time allowed until the data channel opens. Default 15 s. */
  connectTimeoutMs?: number;
  /** Default timeout for `request()` over the data channel. Default 10 s. */
  requestTimeoutMs?: number;
  /** Receives warnings. Default: console.warn. */
  warn?: (message: string) => void;
}

export interface NodePeerLinkEvents {
  state: { state: PeerLinkState; previous: PeerLinkState };
  /** The data channel opened; `send` and `request` now work. */
  open: undefined;
  /** The video track is open: `sendVideoFrame()` now sends. */
  videoopen: undefined;
  /**
   * Video was enabled but can't be sent on this link, e.g. the controller's browser offered no
   * H.264. `offered` lists the video codecs it did offer.
   */
  videounavailable: { reason: string; offered: string[] };
  /** A message sent with `send()` by the other side. */
  message: unknown;
  closed: { reason: string };
}

/** The chosen network path, from node-datachannel. */
export interface NodePeerLinkPath {
  local: SelectedCandidateInfo;
  remote: SelectedCandidateInfo;
}

const DATA_CHANNEL_LABEL = 'roboserver';
const DATA_CHANNEL_ID = 0;
const VIDEO_CLOCK_RATE = 90_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The robot side of a peer link, for Node.js robot-nodes, using node-datachannel. It speaks the
 * same protocol as the browser `PeerLink` (same signals, same data channel), so a browser
 * controller connects to it unchanged.
 *
 * Only the answering (robot) side is implemented: open it for each session a `RobotNode` accepts.
 * Video is sent from frames the application already has encoded, e.g. a camera's H.264 output.
 */
export class NodePeerLink extends Emitter<NodePeerLinkEvents> {
  readonly session: Session;
  /** The underlying node-datachannel connection, for advanced use. */
  readonly connection: PeerConnection;
  /** Resolves when the data channel opens; rejects on timeout, failure, or close. */
  readonly ready: Promise<void>;

  private readonly options: NodePeerLinkOptions;
  private readonly warn: (message: string) => void;
  private readonly channel: DataChannel;
  private readonly rpc: RpcConnection;
  private readonly pendingCandidates: { candidate: string; mid: string }[] = [];
  private requestHandler: RequestHandler | undefined;
  private signalQueue: Promise<void> = Promise.resolve();
  private stateValue: PeerLinkState = 'connecting';
  private channelOpen = false;
  private haveRemoteDescription = false;
  private readyResolve!: () => void;
  private readyReject!: (err: Error) => void;
  private readySettled = false;
  private readyTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly unsubscribe: (() => void)[] = [];
  /** Kept referenced so they aren't garbage collected while in use. */
  private readonly tracks: Track[] = [];

  private videoTrack: Track | null = null;
  /** Reported once the data channel opens, so the application can tell the controller why. */
  private pendingVideoUnavailable: { reason: string; offered: string[] } | null = null;
  private rtpConfig: RtpPacketizationConfig | null = null;
  private videoOpen = false;
  private sentKeyframe = false;
  private videoStartMs = 0;
  private rtpStart = 0;

  /** Start the connection for a session. Call it as soon as the session exists, so it sees the offer. */
  static open(session: Session, options: NodePeerLinkOptions = {}): NodePeerLink {
    return new NodePeerLink(session, options);
  }

  private constructor(session: Session, options: NodePeerLinkOptions) {
    super();
    if (session.localRole !== 'robot') {
      throw new Error('NodePeerLink only supports the robot side so far; use it with sessions from a RobotNode');
    }
    this.session = session;
    this.options = options;
    this.warn = options.warn ?? ((message) => console.warn(`[roboserver] ${message}`));

    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.ready.catch(() => {});

    const pc = new PeerConnection(`roboserver-${session.id}`, {
      iceServers: toNodeDataChannelIceServers(options.iceServers ?? session.iceServers, this.warn),
      iceTransportPolicy: options.iceTransportPolicy ?? 'all',
      // Answer only when told to, after the local media is set up for the offer.
      disableAutoNegotiation: true,
    });
    this.connection = pc;

    pc.onLocalDescription((sdp, type) => {
      if (type === 'offer' || type === 'answer') this.sendSignal({ type: 'webrtc.description', description: { type, sdp } });
    });
    pc.onLocalCandidate((candidate, mid) => {
      this.sendSignal({ type: 'webrtc.candidate', candidate: { candidate, sdpMid: mid } });
    });
    pc.onStateChange((state) => this.handleConnectionState(state));

    this.channel = pc.createDataChannel(DATA_CHANNEL_LABEL, { negotiated: true, id: DATA_CHANNEL_ID });
    this.rpc = new RpcConnection({
      send: (text) => {
        this.channel.sendMessage(text);
      },
      onEvent: (event, data) => {
        if (event === 'message') this.emit('message', data);
      },
      onRequest: (method, params) => {
        if (!this.requestHandler) throw new RoboServerError(ErrorCode.UnknownMethod, `Unknown method '${method}'`);
        return this.requestHandler(method, params);
      },
      defaultTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
    this.channel.onOpen(() => {
      this.channelOpen = true;
      this.settleReady();
      this.emit('open', undefined);
      if (this.pendingVideoUnavailable) this.emit('videounavailable', this.pendingVideoUnavailable);
    });
    this.channel.onMessage((msg) => {
      if (typeof msg === 'string') this.rpc.handleMessage(msg);
    });
    this.channel.onClosed(() => {
      this.channelOpen = false;
      void this.shutdown('Data channel closed', true);
    });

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

  /** True while the data channel is open. */
  get isOpen(): boolean {
    return this.channelOpen;
  }

  /** True while the video track is open and accepting frames. */
  get isVideoOpen(): boolean {
    return this.videoOpen;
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

  /** Answer `request()` calls from the other side. */
  onRequest(handler: RequestHandler): void {
    this.requestHandler = handler;
  }

  /**
   * Send one encoded H.264 frame (an Annex-B access unit, as from `H264FrameSplitter`).
   * Frames before the first keyframe are skipped, since the receiver can't decode them.
   * Returns true if the frame was sent.
   */
  sendVideoFrame(frame: Buffer, timestampMs: number = Date.now()): boolean {
    if (!this.videoOpen || !this.videoTrack || !this.rtpConfig) return false;
    if (!this.sentKeyframe) {
      if (!containsKeyframe(frame)) return false;
      this.sentKeyframe = true;
      this.videoStartMs = timestampMs;
    }
    const elapsed = Math.max(0, timestampMs - this.videoStartMs);
    this.rtpConfig.timestamp = (this.rtpStart + Math.round((elapsed * VIDEO_CLOCK_RATE) / 1000)) >>> 0;
    try {
      return this.videoTrack.sendMessageBinary(frame);
    } catch (err) {
      this.warn(`video frame not sent: ${(err as Error).message}`);
      return false;
    }
  }

  /** The network path in use (candidate types and addresses), or null before connecting. */
  selectedPath(): NodePeerLinkPath | null {
    try {
      return this.connection.getSelectedCandidatePair();
    } catch {
      return null;
    }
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
    this.session.signal(signal).catch((err: Error) => this.warn(`could not relay ${signal.type}: ${err.message}`));
  }

  private enqueueSignal(data: unknown): void {
    if (!isObject(data) || typeof data.type !== 'string' || !data.type.startsWith('webrtc.')) return;
    this.signalQueue = this.signalQueue
      .then(() => this.handleSignal(data as unknown as PeerSignal))
      .catch((err: Error) => {
        // A failed setup step can't be recovered: close now rather than wait for the timeout.
        this.fail(err);
        void this.shutdown(`setup failed: ${err.message}`, true);
      });
  }

  private async handleSignal(signal: PeerSignal): Promise<void> {
    if (this.stateValue === 'closed') return;
    if (signal.type === 'webrtc.candidate') {
      const { candidate, sdpMid } = signal.candidate;
      if (!candidate) return; // End-of-candidates marker.
      const entry = { candidate, mid: sdpMid ?? '0' };
      if (this.haveRemoteDescription) this.addCandidate(entry);
      else this.pendingCandidates.push(entry);
      return;
    }
    const { type, sdp } = signal.description;
    if (type !== 'offer' || !sdp) return; // The robot side only answers.
    if (this.haveRemoteDescription) {
      this.warn('ignored a second offer: renegotiation is not supported yet');
      return;
    }
    this.prepareMedia(parseOfferMedia(sdp));
    this.connection.setRemoteDescription(sdp, 'offer');
    this.haveRemoteDescription = true;
    this.connection.setLocalDescription(); // Creates the answer; sent from onLocalDescription.
    for (const entry of this.pendingCandidates.splice(0)) this.addCandidate(entry);
  }

  private addCandidate(entry: { candidate: string; mid: string }): void {
    try {
      this.connection.addRemoteCandidate(entry.candidate, entry.mid);
    } catch (err) {
      this.warn(`ignored ICE candidate: ${(err as Error).message}`);
    }
  }

  /**
   * Add a local track for every media section of the offer, before answering: the video section
   * gets the H.264 sender (if enabled and offered); every other section is answered as inactive,
   * so the controller doesn't wait for media this side never sends.
   */
  private prepareMedia(media: SdpMedia[]): void {
    let videoAssigned = false;
    for (const m of media) {
      if ((m.kind !== 'video' && m.kind !== 'audio') || !m.mid) continue;
      if (m.kind === 'video' && !videoAssigned && this.options.video === 'h264') {
        const codec = pickH264(m);
        if (codec) {
          this.addVideoSender(m.mid, codec.payloadType, codec.fmtp);
          videoAssigned = true;
          continue;
        }
        const offered = describeCodecs(m);
        const reason = `the controller offered no usable H.264 (packetization-mode=1); it offered: ${offered.join(', ') || 'nothing'}`;
        this.warn(`${reason}; video not sent`);
        this.pendingVideoUnavailable = { reason, offered };
      }
      const first = m.codecs[0];
      if (!first) continue;
      // node-datachannel rejects an explicit undefined profile: pass the argument only when there is one.
      if (m.kind === 'video') {
        const section = new Video(m.mid, 'Inactive');
        if (first.fmtp) section.addVideoCodec(first.payloadType, first.name, first.fmtp);
        else section.addVideoCodec(first.payloadType, first.name);
        this.tracks.push(this.connection.addTrack(section));
      } else {
        const section = new Audio(m.mid, 'Inactive');
        if (first.fmtp) section.addAudioCodec(first.payloadType, first.name, first.fmtp);
        else section.addAudioCodec(first.payloadType, first.name);
        this.tracks.push(this.connection.addTrack(section));
      }
    }
    if (this.options.video === 'h264' && !videoAssigned && !media.some((m) => m.kind === 'video')) {
      this.warn('the controller did not ask for video; video not sent');
      this.pendingVideoUnavailable = { reason: 'the controller did not ask for video', offered: [] };
    }
  }

  private addVideoSender(mid: string, payloadType: number, fmtp: string): void {
    const ssrc = randomInt(1, 0x7fffffff);
    const cname = `roboserver-${this.session.robotId}`;
    const video = new Video(mid, 'SendOnly');
    if (fmtp) video.addH264Codec(payloadType, fmtp);
    else video.addH264Codec(payloadType);
    video.addSSRC(ssrc, cname, 'roboserver', 'video');
    const track = this.connection.addTrack(video);

    const rtpConfig = new RtpPacketizationConfig(ssrc, cname, payloadType, VIDEO_CLOCK_RATE);
    this.rtpStart = randomInt(0, 0x7fffffff);
    rtpConfig.timestamp = this.rtpStart;
    const packetizer = new H264RtpPacketizer('StartSequence', rtpConfig);
    packetizer.addToChain(new RtcpSrReporter(rtpConfig));
    packetizer.addToChain(new RtcpNackResponder());
    track.setMediaHandler(packetizer);
    track.onOpen(() => {
      this.videoOpen = true;
      this.emit('videoopen', undefined);
    });
    track.onClosed(() => {
      this.videoOpen = false;
    });

    this.videoTrack = track;
    this.rtpConfig = rtpConfig;
    this.tracks.push(track);
  }

  private handleConnectionState(state: string): void {
    const next: PeerLinkState =
      state === 'connected' ? 'connected' : state === 'disconnected' ? 'disconnected' : state === 'failed' ? 'failed' : state === 'closed' ? 'closed' : 'connecting';
    if (next === 'closed') {
      void this.shutdown('Peer connection closed', true);
      return;
    }
    this.setState(next);
    if (next === 'failed') this.settleReady(new RoboServerError(ErrorCode.PeerUnavailable, 'Peer connection failed'));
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
    this.warn(`peer link error: ${err.message}`);
    this.settleReady(err);
  }

  private async shutdown(reason: string, closeSession: boolean): Promise<void> {
    if (this.stateValue === 'closed') return;
    this.setState('closed');
    this.settleReady(new RoboServerError(ErrorCode.ConnectionClosed, `Peer link closed: ${reason}`));
    for (const off of this.unsubscribe.splice(0)) off();
    this.rpc.close(reason);
    this.videoOpen = false;
    this.channelOpen = false;
    try {
      this.channel.close();
      this.connection.close();
    } catch {
      // Already closed.
    }
    this.emit('closed', { reason });
    if (closeSession) await this.session.close(reason).catch(() => {});
  }
}

/** Codec names in an offered media section, e.g. "VP8", "H264 (packetization-mode=0)". */
function describeCodecs(media: SdpMedia): string[] {
  const names: string[] = [];
  for (const c of media.codecs) {
    const name = c.name.toUpperCase();
    if (name === 'RTX' || name === 'RED' || name === 'ULPFEC' || name === 'FLEXFEC-03') continue;
    const label = name === 'H264' ? `H264 (${/packetization-mode=1/.test(c.fmtp) ? 'packetization-mode=1' : 'packetization-mode=0'})` : name;
    if (!names.includes(label)) names.push(label);
  }
  return names;
}
