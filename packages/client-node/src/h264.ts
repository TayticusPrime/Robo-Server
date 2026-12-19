/**
 * Splits an H.264 Annex-B byte stream (start-code delimited, as written by rpicam-vid, ffmpeg
 * `-f h264`, and most encoders) into access units: one complete frame per callback.
 */

const START_CODE = Buffer.from([0, 0, 0, 1]);

/** NAL unit types used here (ITU-T H.264 table 7-1). */
const NAL_SLICE = 1;
const NAL_IDR = 5;
const NAL_SEI = 6;
const NAL_SPS = 7;
const NAL_PPS = 8;
const NAL_AUD = 9;

export interface H264Frame {
  /** The access unit in Annex-B form: each NAL unit preceded by a 4-byte start code. */
  data: Buffer;
  /** True if the frame contains an IDR slice, i.e. a decoder can start here. */
  keyframe: boolean;
  /** `Date.now()` when the frame was complete. */
  timestampMs: number;
}

/**
 * Feed it chunks with `push()`; it calls `onFrame` once per frame. A frame is emitted when the
 * first NAL unit of the next frame arrives, so output lags input by one frame.
 */
export class H264FrameSplitter {
  private buffer: Buffer = Buffer.alloc(0);
  private nals: Buffer[] = [];
  private hasSlice = false;
  private keyframe = false;

  constructor(private readonly onFrame: (frame: H264Frame) => void) {}

  push(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    let first = findStartCode(this.buffer, 0);
    if (first < 0) {
      // Keep at most a few bytes in case a start code is split across chunks.
      if (this.buffer.length > 3) this.buffer = this.buffer.subarray(this.buffer.length - 3);
      return;
    }
    for (;;) {
      const headerAt = first + startCodeLength(this.buffer, first);
      const next = findStartCode(this.buffer, headerAt);
      if (next < 0) break;
      this.addNal(this.buffer.subarray(headerAt, trimTrailingZeros(this.buffer, headerAt, next)));
      first = next;
    }
    // Keep the incomplete last NAL unit (from its start code) for the next chunk.
    this.buffer = Buffer.from(this.buffer.subarray(first));
  }

  /** Emit whatever is buffered as a final frame, e.g. when the stream ends. */
  flush(): void {
    const first = findStartCode(this.buffer, 0);
    if (first >= 0) {
      const headerAt = first + startCodeLength(this.buffer, first);
      if (headerAt < this.buffer.length) this.addNal(this.buffer.subarray(headerAt));
    }
    this.buffer = Buffer.alloc(0);
    this.emit();
  }

  private addNal(nal: Buffer): void {
    if (nal.length === 0) return;
    const type = nal[0]! & 0x1f;
    const isSlice = type === NAL_SLICE || type === NAL_IDR;
    // A new frame starts at an AUD, SPS, PPS or SEI after a slice, or at a slice whose
    // first_mb_in_slice is 0 (ue(v) 0 is a single 1 bit) after a slice.
    const startsFrame =
      this.hasSlice &&
      (type === NAL_AUD || type === NAL_SPS || type === NAL_PPS || type === NAL_SEI || (isSlice && nal.length > 1 && (nal[1]! & 0x80) !== 0));
    if (startsFrame) this.emit();
    this.nals.push(Buffer.from(nal));
    if (isSlice) this.hasSlice = true;
    if (type === NAL_IDR) this.keyframe = true;
  }

  private emit(): void {
    if (!this.hasSlice) return; // Parameter sets alone wait for their frame.
    const parts: Buffer[] = [];
    for (const nal of this.nals) parts.push(START_CODE, nal);
    const frame: H264Frame = { data: Buffer.concat(parts), keyframe: this.keyframe, timestampMs: Date.now() };
    this.nals = [];
    this.hasSlice = false;
    this.keyframe = false;
    this.onFrame(frame);
  }
}

/** Index of the next 00 00 01 or 00 00 00 01 at or after `from`, or -1. */
function findStartCode(buf: Buffer, from: number): number {
  for (let i = from; i + 2 < buf.length; i++) {
    if (buf[i] !== 0 || buf[i + 1] !== 0) continue;
    if (buf[i + 2] === 1) return i > from && buf[i - 1] === 0 ? i - 1 : i;
    if (buf[i + 2] === 0 && i + 3 < buf.length && buf[i + 3] === 1) return i;
  }
  return -1;
}

function startCodeLength(buf: Buffer, at: number): number {
  return buf[at + 2] === 1 ? 3 : 4;
}

/** Drop trailing zero bytes before the next start code (they belong to neither NAL unit). */
function trimTrailingZeros(buf: Buffer, start: number, end: number): number {
  while (end > start && buf[end - 1] === 0) end--;
  return end;
}

/** True if an Annex-B buffer contains an IDR slice. */
export function containsKeyframe(data: Buffer): boolean {
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && (data[i + 3]! & 0x1f) === NAL_IDR) return true;
  }
  return false;
}
