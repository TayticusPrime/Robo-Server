/**
 * Resolution adaptation for viewers.
 *
 * libwebrtc already adapts bitrate and frame rate to each viewer's connection (congestion control,
 * encoder rate control, frame dropping). Lowering the *resolution* would normally happen in the
 * video source, but @roamhq/wrtc's RTCVideoSource ignores those requests. So the camera feeds a
 * small ladder of sizes (full, 1/2, 1/4) and each viewer is moved between them by `ViewerAdapter`,
 * using libwebrtc's own bandwidth estimate.
 */
import type { nonstandard } from '@roamhq/wrtc';
import type { PeerLink } from '@roboserver/client';
import type { RawFrame } from './camera.js';

type VideoSource = nonstandard.RTCVideoSource;

interface Layer {
  width: number;
  height: number;
  source: VideoSource;
  frame: Uint8Array;
  /** Tracks currently taken from this layer. */
  users: number;
}

/** Smallest layer width worth offering. */
const MIN_WIDTH = 160;

export class VideoLadder {
  readonly layers: readonly Layer[];

  constructor(width: number, height: number, createSource: () => VideoSource) {
    const layers: Layer[] = [];
    for (let w = width, h = height; layers.length === 0 || (w >= MIN_WIDTH && h >= 2); w = (w >> 2) << 1, h = (h >> 2) << 1) {
      layers.push({ width: w, height: h, source: createSource(), frame: new Uint8Array((w * h * 3) / 2), users: 0 });
      if (layers.length === 3) break;
    }
    this.layers = layers;
  }

  /** Feed one camera frame (the size of layer 0). Smaller layers are computed only if someone uses them. */
  push(frame: RawFrame): void {
    let deepest = -1;
    this.layers.forEach((layer, i) => {
      if (layer.users > 0) deepest = i;
    });
    if (deepest < 0) return;
    let prev: RawFrame = frame;
    for (let i = 0; i <= deepest; i++) {
      const layer = this.layers[i]!;
      const current: RawFrame = i === 0 ? frame : { width: layer.width, height: layer.height, data: layer.frame };
      if (i > 0) halveI420(prev, current);
      if (layer.users > 0) layer.source.onFrame(current); // libwebrtc copies the frame.
      prev = current;
    }
  }

  /** A new track showing layer `level`. Give it back with `release` when it is no longer sent. */
  take(level: number): MediaStreamTrack {
    const layer = this.layers[level]!;
    layer.users++;
    return layer.source.createTrack();
  }

  release(level: number, track: MediaStreamTrack): void {
    const layer = this.layers[level]!;
    layer.users = Math.max(0, layer.users - 1);
    track.stop();
  }
}

/**
 * Downscale an I420 frame to half its width and height by averaging 2x2 blocks. `out` must be
 * (in.width >> 1) x (in.height >> 1), rounded down to even.
 */
function halveI420(input: RawFrame, out: RawFrame): void {
  const planes: [number, number, number, number, number, number][] = [];
  const iw = input.width, ih = input.height, ow = out.width, oh = out.height;
  // [inOffset, inStride, outOffset, outStride, outWidth, outHeight] for Y, U, V.
  planes.push([0, iw, 0, ow, ow, oh]);
  const iuv = (iw >> 1) * (ih >> 1), ouv = (ow >> 1) * (oh >> 1);
  planes.push([iw * ih, iw >> 1, ow * oh, ow >> 1, ow >> 1, oh >> 1]);
  planes.push([iw * ih + iuv, iw >> 1, ow * oh + ouv, ow >> 1, ow >> 1, oh >> 1]);
  const src = input.data, dst = out.data;
  for (const [io, is, oo, os, w, h] of planes) {
    for (let y = 0; y < h; y++) {
      let a = io + 2 * y * is;
      let b = a + is;
      let d = oo + y * os;
      for (let x = 0; x < w; x++, a += 2, b += 2) {
        dst[d++] = (src[a]! + src[a + 1]! + src[b]! + src[b + 1]! + 2) >> 2;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Per-viewer adaptation
// ---------------------------------------------------------------------------

/** Rough bits per pixel per frame needed for decent VP8 quality at a given size. */
const BITS_PER_PIXEL = 0.05;
const CHECK_INTERVAL_MS = 2_000;
/** Step up only after the estimate has allowed the next size for this many checks in a row. */
const UP_CHECKS = 3;
/** Step down after this many bad checks in a row. */
const DOWN_CHECKS = 2;

export interface ViewerAdapterOptions {
  ladder: VideoLadder;
  fps: number;
  log: (message: string) => void;
}

/**
 * Keeps one viewer on the largest ladder size its connection can carry. Starts one step below
 * full size (the bandwidth estimate starts low, as it does in browsers) and moves one step at a time.
 */
export class ViewerAdapter {
  /** The track to send first. The adapter swaps tracks on the sender from then on. */
  readonly track: MediaStreamTrack;
  private currentTrack: MediaStreamTrack;
  private level: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private up = 0;
  private down = 0;
  private lastReport = '';
  private switching = false;
  private link: PeerLink | undefined;

  constructor(private readonly options: ViewerAdapterOptions) {
    this.level = Math.min(1, options.ladder.layers.length - 1);
    this.track = options.ladder.take(this.level);
    this.currentTrack = this.track;
  }

  /** Begin adapting `link`, which sends `track`. */
  start(link: PeerLink): void {
    this.link = link;
    this.timer ??= setInterval(() => void this.check(), CHECK_INTERVAL_MS);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.options.ladder.release(this.level, this.currentTrack);
  }

  private need(level: number): number {
    const { width, height } = this.options.ladder.layers[level]!;
    return width * height * this.options.fps * BITS_PER_PIXEL;
  }

  private async check(): Promise<void> {
    if (this.switching) return;
    const stats = await this.link?.getStats().catch(() => undefined);
    if (!stats || !this.timer) return;
    const all = [...stats.values()] as Record<string, unknown>[];
    const transport = all.find((s) => s.type === 'transport' && s.selectedCandidatePairId);
    const pair = all.find((s) => s.id === transport?.selectedCandidatePairId) ?? all.find((s) => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded');
    const outbound = all.find((s) => s.type === 'outbound-rtp' && s.kind === 'video');
    const estimate = typeof pair?.availableOutgoingBitrate === 'number' ? pair.availableOutgoingBitrate : undefined;
    const limit = typeof outbound?.qualityLimitationReason === 'string' ? outbound.qualityLimitationReason : 'none';
    const fps = typeof outbound?.framesPerSecond === 'number' ? outbound.framesPerSecond : undefined;
    if (estimate === undefined) return;

    // Down: the estimate cannot carry this size, or the CPU cannot keep up encoding it.
    const tooBig = this.level < this.options.ladder.layers.length - 1 && (estimate < 0.8 * this.need(this.level) || limit === 'cpu');
    this.down = tooBig ? this.down + 1 : 0;
    // Up: the estimate comfortably carries the next size, and the CPU is not the limit.
    const roomy = this.level > 0 && limit !== 'cpu' && estimate > 1.3 * this.need(this.level - 1);
    this.up = roomy ? this.up + 1 : 0;

    const kbps = Math.round(estimate / 1000);
    if (this.down >= DOWN_CHECKS) await this.switchTo(this.level + 1, limit === 'cpu' ? 'CPU busy' : `estimate ${kbps} kbps`);
    else if (this.up >= UP_CHECKS) await this.switchTo(this.level - 1, `estimate ${kbps} kbps`);

    const { width, height } = this.options.ladder.layers[this.level]!;
    const report = `${width}x${height}${limit !== 'none' ? `, limited by ${limit}` : ''}`;
    if (report !== this.lastReport) {
      this.lastReport = report;
      this.options.log(`sending ${report}${fps !== undefined ? ` @ ${Math.round(fps)} fps` : ''}, estimate ${kbps} kbps`);
    }
  }

  private async switchTo(level: number, why: string): Promise<void> {
    const link = this.link;
    if (!link) return;
    this.switching = true;
    const { ladder } = this.options;
    const next = ladder.take(level);
    try {
      // Through the link, so a session without video rights keeps the video held back.
      await link.replaceLocalTrack(next);
      ladder.release(this.level, this.currentTrack);
      const from = ladder.layers[this.level]!, to = ladder.layers[level]!;
      this.options.log(`${level > this.level ? 'down' : 'up'} from ${from.width}x${from.height} to ${to.width}x${to.height} (${why})`);
      this.level = level;
      this.currentTrack = next;
    } catch (err) {
      ladder.release(level, next);
      this.options.log(`could not change size: ${(err as Error).message}`);
    } finally {
      this.up = 0;
      this.down = 0;
      this.switching = false;
    }
  }
}
