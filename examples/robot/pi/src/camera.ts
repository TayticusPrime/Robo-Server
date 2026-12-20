/**
 * Runs the capture command (see sources.ts) as a child process and cuts its output into raw I420
 * frames. The camera only runs while someone is watching (addViewer/removeViewer).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { CaptureCommand } from './sources.js';

export interface RawFrame {
  width: number;
  height: number;
  /** I420: the Y plane, then U, then V. Reused for the next frame: copy it to keep it. */
  data: Uint8Array;
}

export interface CameraOptions {
  capture: CaptureCommand;
  onFrame: (frame: RawFrame) => void;
  log: (message: string) => void;
}

/** Keep the camera running this long after the last viewer leaves, so a quick reconnect is instant. */
const LINGER_MS = 10_000;
/** An exit sooner than this after starting counts as a failed start. */
const QUICK_EXIT_MS = 5_000;
/** Give up after this many failed starts in a row, until the next viewer connects. */
const MAX_FAILED_STARTS = 3;

export class Camera {
  private process: ChildProcess | null = null;
  private viewers = 0;
  private lingerTimer: ReturnType<typeof setTimeout> | undefined;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private stopping = false;
  private failedStarts = 0;

  constructor(private readonly options: CameraOptions) {}

  addViewer(): void {
    this.viewers++;
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = undefined;
    if (!this.process && !this.restartTimer) {
      this.failedStarts = 0; // A new viewer gets a fresh set of attempts.
      this.start();
    }
  }

  removeViewer(): void {
    this.viewers = Math.max(0, this.viewers - 1);
    if (this.viewers > 0 || this.lingerTimer) return;
    this.lingerTimer = setTimeout(() => {
      this.lingerTimer = undefined;
      if (this.viewers === 0) this.stop('no viewers');
    }, LINGER_MS);
  }

  stop(reason: string): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    if (!this.process) return;
    this.stopping = true;
    this.options.log(`stopping camera (${reason})`);
    this.process.kill('SIGTERM');
  }

  private start(): void {
    const { cmd, args, width, height } = this.options.capture;
    this.options.log(`starting: ${[cmd, ...args].join(' ')}`);
    this.stopping = false;
    const startedAt = Date.now();
    let frames = 0;
    const splitter = new RawFrameSplitter(width, height, (frame) => {
      if (frames++ === 0) this.options.log('first frame received');
      this.options.onFrame(frame);
    });
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.process = child;

    child.stdout!.on('data', (chunk: Buffer) => splitter.push(chunk));
    child.stderr!.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split(/\r?\n/)) if (line.trim()) this.options.log(`[${cmd}] ${line.trim()}`);
    });
    child.on('error', (err) => this.options.log(`could not start ${cmd}: ${err.message}`));
    child.on('close', (code, signal) => {
      this.process = null;
      if (this.stopping) return;
      const quick = Date.now() - startedAt < QUICK_EXIT_MS;
      this.failedStarts = quick ? this.failedStarts + 1 : 0;
      const how = signal ?? `code ${code}`;
      if (this.viewers === 0) {
        this.options.log(`${cmd} exited (${how})`);
      } else if (this.failedStarts >= MAX_FAILED_STARTS) {
        this.options.log(`${cmd} exited (${how}) ${this.failedStarts} times in a row right after starting; giving up until the next controller connects. See the errors above.`);
      } else {
        const delay = 2_000 * 2 ** Math.max(0, this.failedStarts - 1);
        this.options.log(`${cmd} exited (${how}); restarting in ${delay / 1000} s`);
        this.restartTimer = setTimeout(() => {
          this.restartTimer = undefined;
          if (this.viewers > 0) this.start();
        }, delay);
      }
    });
  }
}

/**
 * Cuts a stream of back-to-back I420 frames into frames of width*height*3/2 bytes. When one chunk
 * completes several frames, only the newest is delivered: late frames are worth less than current ones.
 */
export class RawFrameSplitter {
  private readonly frame: Uint8Array;
  private filled = 0;

  constructor(
    private readonly width: number,
    private readonly height: number,
    private readonly onFrame: (frame: RawFrame) => void,
  ) {
    this.frame = new Uint8Array((width * height * 3) / 2);
  }

  push(chunk: Uint8Array): void {
    const size = this.frame.length;
    let offset = 0;
    while (offset < chunk.length) {
      const remaining = chunk.length - offset;
      // Skip whole frames that a later frame in this chunk will replace anyway.
      if (this.filled === 0 && remaining >= 2 * size) {
        offset += size;
        continue;
      }
      const n = Math.min(size - this.filled, remaining);
      this.frame.set(chunk.subarray(offset, offset + n), this.filled);
      this.filled += n;
      offset += n;
      if (this.filled === size) {
        this.filled = 0;
        // Deliver now unless another complete frame follows in this chunk.
        if (chunk.length - offset < size) this.onFrame({ width: this.width, height: this.height, data: this.frame });
      }
    }
  }
}
