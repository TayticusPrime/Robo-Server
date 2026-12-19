/**
 * Runs the capture command (see sources.ts) as a child process and splits its H.264 output into
 * frames. The camera only runs while someone is watching (addViewer/removeViewer).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { H264FrameSplitter, type H264Frame } from '@roboserver/client-node';
import type { CaptureCommand } from './sources.js';

export interface CameraOptions {
  capture: CaptureCommand;
  onFrame: (frame: H264Frame) => void;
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
    const { cmd, args } = this.options.capture;
    this.options.log(`starting: ${[cmd, ...args].join(' ')}`);
    this.stopping = false;
    const startedAt = Date.now();
    let frames = 0;
    const splitter = new H264FrameSplitter((frame) => {
      if (frames++ === 0) this.options.log(`first frame received (${frame.keyframe ? 'keyframe' : 'not a keyframe yet'})`);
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
