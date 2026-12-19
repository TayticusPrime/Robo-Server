/**
 * Runs the camera as a child process that writes H.264 to stdout, and splits that stream into frames.
 *
 * - "camera": rpicam-vid (Raspberry Pi OS Bookworm and later) or libcamera-vid (older releases).
 *   The Pi's encoder output is sent as is: no decoding or re-encoding on the Pi.
 * - "test": an ffmpeg test pattern, to try the robot on any computer without a camera.
 *
 * The camera only runs while someone is watching (see addViewer/removeViewer).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { H264FrameSplitter, type H264Frame } from '@roboserver/client-node';

export interface CameraOptions {
  source: 'camera' | 'test';
  width: number;
  height: number;
  fps: number;
  /** Target bitrate in bits per second. */
  bitrate: number;
  onFrame: (frame: H264Frame) => void;
  log: (message: string) => void;
}

/** Keep the camera running this long after the last viewer leaves, so a quick reconnect is instant. */
const LINGER_MS = 10_000;
const RESTART_DELAY_MS = 2_000;

export class Camera {
  private process: ChildProcess | null = null;
  private viewers = 0;
  private lingerTimer: ReturnType<typeof setTimeout> | undefined;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private stopping = false;
  private readonly command: { cmd: string; args: string[] };

  constructor(private readonly options: CameraOptions) {
    this.command = options.source === 'test' ? testCommand(options) : cameraCommand(options);
  }

  /** Name and arguments of the capture command, for logging. */
  describe(): string {
    return [this.command.cmd, ...this.command.args].join(' ');
  }

  addViewer(): void {
    this.viewers++;
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = undefined;
    if (!this.process && !this.restartTimer) this.start();
  }

  removeViewer(): void {
    this.viewers = Math.max(0, this.viewers - 1);
    if (this.viewers > 0 || this.lingerTimer) return;
    this.lingerTimer = setTimeout(() => {
      this.lingerTimer = undefined;
      if (this.viewers === 0) this.stop();
    }, LINGER_MS);
  }

  stop(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    if (!this.process) return;
    this.stopping = true;
    this.options.log('stopping camera (no viewers)');
    this.process.kill('SIGTERM');
  }

  private start(): void {
    const { cmd, args } = this.command;
    this.options.log(`starting: ${this.describe()}`);
    this.stopping = false;
    const splitter = new H264FrameSplitter(this.options.onFrame);
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.process = child;

    child.stdout!.on('data', (chunk: Buffer) => splitter.push(chunk));
    let stderrTail = '';
    child.stderr!.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
      for (const line of chunk.toString().split(/\r?\n/)) if (line.trim()) this.options.log(`[${cmd}] ${line.trim()}`);
    });
    child.on('error', (err) => {
      this.options.log(`could not start ${cmd}: ${err.message}`);
    });
    child.on('close', (code, signal) => {
      this.process = null;
      if (this.stopping) return;
      this.options.log(`${cmd} exited (${signal ?? `code ${code}`})${this.viewers > 0 ? `; restarting in ${RESTART_DELAY_MS / 1000} s` : ''}`);
      if (this.viewers > 0) {
        this.restartTimer = setTimeout(() => {
          this.restartTimer = undefined;
          if (this.viewers > 0) this.start();
        }, RESTART_DELAY_MS);
      }
    });
  }
}

function commandExists(cmd: string): boolean {
  const result = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
  return !result.error;
}

function cameraCommand(o: CameraOptions): { cmd: string; args: string[] } {
  const cmd = ['rpicam-vid', 'libcamera-vid'].find(commandExists);
  if (!cmd) {
    throw new Error('Neither rpicam-vid nor libcamera-vid was found. On Raspberry Pi OS: sudo apt install rpicam-apps. Or use --source test.');
  }
  return {
    cmd,
    args: [
      '-t', '0', // Run until stopped (the default is 5 seconds).
      '--nopreview',
      '--codec', 'h264',
      '--profile', 'baseline', // Decodable by every browser.
      '--inline', // Repeat SPS/PPS with every keyframe, so viewers can join at any keyframe.
      '--intra', String(o.fps), // A keyframe every second: a new viewer waits at most 1 s.
      '--width', String(o.width),
      '--height', String(o.height),
      '--framerate', String(o.fps),
      '--bitrate', String(o.bitrate),
      '--flush', // Write each frame out immediately (lower latency).
      '-o', '-',
    ],
  };
}

function testCommand(o: CameraOptions): { cmd: string; args: string[] } {
  if (!commandExists('ffmpeg')) throw new Error('--source test needs ffmpeg on the PATH');
  return {
    cmd: 'ffmpeg',
    args: [
      '-hide_banner', '-loglevel', 'error',
      '-re', '-f', 'lavfi', '-i', `testsrc2=size=${o.width}x${o.height}:rate=${o.fps}`,
      '-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'ultrafast', '-tune', 'zerolatency',
      '-g', String(o.fps), '-b:v', String(o.bitrate), '-x264-params', 'repeat-headers=1',
      '-f', 'h264', '-',
    ],
  };
}
