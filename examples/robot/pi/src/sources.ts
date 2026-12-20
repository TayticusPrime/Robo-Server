/**
 * Works out which capture command produces raw video frames (I420 / yuv420p) on stdout. The frames
 * are encoded by WebRTC itself (libwebrtc), which adapts bitrate, resolution and frame rate to each
 * viewer's connection, so nothing here encodes:
 *
 * - csi:  a Raspberry Pi ribbon-cable camera, via rpicam-vid (or libcamera-vid on older systems).
 * - usb:  a USB webcam (V4L2, uvcvideo driver), via ffmpeg. MJPEG, raw or H.264 camera output is
 *         decoded/converted to yuv420p.
 * - test: an ffmpeg test pattern, to run on any computer.
 * - auto: csi if rpicam-vid lists a camera, else the first USB webcam.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';

export type SourceKind = 'auto' | 'csi' | 'usb' | 'test';

export interface CaptureSettings {
  width: number;
  height: number;
  fps: number;
  /** USB only: a V4L2 device such as /dev/video0. Default: the first USB webcam. */
  device?: string;
}

export interface CaptureCommand {
  cmd: string;
  args: string[];
  /** Size of the frames the command writes, each width*height*3/2 bytes of I420. */
  width: number;
  height: number;
  /** One line describing the choice, for the log. */
  summary: string;
}

export function resolveCapture(kind: SourceKind, s: CaptureSettings, log: (m: string) => void): CaptureCommand {
  // I420 needs even dimensions.
  s = { ...s, width: s.width & ~1, height: s.height & ~1 };
  if (kind === 'test') return testCommand(s);
  if (kind === 'csi') return csiCommand(s, requireCsiTool(), log);
  if (kind === 'usb') return usbCommand(s, log);

  // auto
  const csiTool = findCsiTool();
  if (csiTool && csiCameraPresent(csiTool)) return csiCommand(s, csiTool, log);
  const usb = s.device ?? findUsbCameras()[0]?.device;
  if (usb) return usbCommand({ ...s, device: usb }, log);
  throw new Error(
    'No camera found: no Raspberry Pi camera listed by rpicam-vid, and no USB webcam (uvcvideo) under /dev/video*. ' +
      'Check the connection, or use --source test.',
  );
}

function commandExists(cmd: string): boolean {
  return !spawnSync(cmd, ['--version'], { stdio: 'ignore' }).error;
}

// ---------------------------------------------------------------------------
// Raspberry Pi camera (CSI ribbon cable)
// ---------------------------------------------------------------------------

function findCsiTool(): string | undefined {
  return ['rpicam-vid', 'libcamera-vid'].find(commandExists);
}

function requireCsiTool(): string {
  const tool = findCsiTool();
  if (!tool) throw new Error('Neither rpicam-vid nor libcamera-vid was found: sudo apt install rpicam-apps');
  return tool;
}

/** rpicam-vid only lists Raspberry Pi cameras; USB webcams are not usable with it. */
function csiCameraPresent(tool: string): boolean {
  const r = spawnSync(tool, ['--list-cameras'], { encoding: 'utf8', timeout: 10_000 });
  return /^\s*\d+\s*:\s*\S/m.test(`${r.stdout ?? ''}\n${r.stderr ?? ''}`);
}

function csiCommand(s: CaptureSettings, tool: string, log: (m: string) => void): CaptureCommand {
  // rpicam-vid writes its buffers as they are, rows padded to the camera's line alignment. With a
  // width that is a multiple of 64 there is no padding, so every frame is exactly width*height*3/2.
  let { width } = s;
  if (width % 64 !== 0) {
    width = Math.max(64, width - (width % 64));
    log(`--width ${s.width} is not a multiple of 64; using ${width} for the Raspberry Pi camera`);
  }
  return {
    cmd: tool,
    width,
    height: s.height,
    summary: `Raspberry Pi camera via ${tool}, ${width}x${s.height} @ ${s.fps} fps, raw frames encoded by WebRTC`,
    args: [
      '-t', '0', // Run until stopped (the default is 5 seconds).
      '--nopreview',
      '--codec', 'yuv420', // Raw frames, no encoding.
      '--width', String(width),
      '--height', String(s.height),
      '--framerate', String(s.fps),
      '--flush',
      '-o', '-',
    ],
  };
}

// ---------------------------------------------------------------------------
// USB webcam (V4L2)
// ---------------------------------------------------------------------------

export interface UsbCamera {
  device: string;
  name: string;
}

/** USB webcams handled by the uvcvideo driver. Each has a capture node (index 0) and a metadata node. */
export function findUsbCameras(): UsbCamera[] {
  const root = '/sys/class/video4linux';
  if (!existsSync(root)) return [];
  const cameras: { n: number; cam: UsbCamera }[] = [];
  for (const entry of readdirSync(root)) {
    const m = /^video(\d+)$/.exec(entry);
    if (!m) continue;
    try {
      const driver = basename(readlinkSync(`${root}/${entry}/device/driver`));
      const index = readFileSync(`${root}/${entry}/index`, 'utf8').trim();
      if (driver !== 'uvcvideo' || index !== '0') continue;
      const name = readFileSync(`${root}/${entry}/name`, 'utf8').trim();
      cameras.push({ n: Number(m[1]), cam: { device: `/dev/${entry}`, name } });
    } catch {
      // Not a USB device, or unreadable: skip.
    }
  }
  return cameras.sort((a, b) => a.n - b.n).map((c) => c.cam);
}

export interface V4l2Format {
  /** ffmpeg's name: "h264", "mjpeg", "yuyv422", ... */
  name: string;
  compressed: boolean;
  /** Sizes as "WxH". */
  sizes: string[];
}

/** Parse `ffmpeg -f v4l2 -list_formats all -i <device>` output. */
export function parseV4l2Formats(output: string): V4l2Format[] {
  const formats: V4l2Format[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /(Compressed|Raw)\s*:\s*(\S+)\s*:\s*[^:]*:\s*(.*)$/.exec(line);
    if (!m) continue;
    formats.push({ name: m[2]!, compressed: m[1] === 'Compressed', sizes: m[3]!.trim().split(/\s+/).filter((x) => /^\d+x\d+$/.test(x)) });
  }
  return formats;
}

/** The requested size if offered, else the largest offered size no wider than requested, else the smallest. */
export function pickSize(sizes: string[], width: number, height: number): string {
  const wanted = `${width}x${height}`;
  if (sizes.length === 0 || sizes.includes(wanted)) return wanted;
  const parsed = sizes.map((s) => s.split('x').map(Number) as [number, number]).sort((a, b) => a[0] * a[1] - b[0] * b[1]);
  const fit = parsed.filter(([w, h]) => w <= width && h <= height).pop() ?? parsed[0]!;
  return `${fit[0]}x${fit[1]}`;
}

function usbCommand(s: CaptureSettings, log: (m: string) => void): CaptureCommand {
  if (!commandExists('ffmpeg')) throw new Error('USB cameras need ffmpeg: sudo apt install ffmpeg');
  const found = findUsbCameras();
  const candidates = s.device ? [{ device: s.device, name: found.find((c) => c.device === s.device)?.name ?? s.device }] : found;
  if (candidates.length === 0) throw new Error('No USB webcam (uvcvideo) found under /dev/video*. Pass --device /dev/videoN if it is there.');

  const probed = candidates.map((c) => {
    const listing = spawnSync('ffmpeg', ['-hide_banner', '-f', 'v4l2', '-list_formats', 'all', '-i', c.device], { encoding: 'utf8', timeout: 10_000 });
    const formats = parseV4l2Formats(`${listing.stdout ?? ''}\n${listing.stderr ?? ''}`);
    log(`USB camera "${c.name}" (${c.device}) offers: ${formats.map((f) => f.name).join(', ') || 'unknown formats'}`);
    return { ...c, formats };
  });
  // Prefer a node offering MJPEG or raw frames (cheap to convert); H.264-only nodes need decoding.
  const usable = (p: (typeof probed)[number]) => p.formats.some((f) => f.name === 'mjpeg' || !f.compressed);
  const chosen = probed.find(usable) ?? probed.find((p) => p.formats.length > 0) ?? probed[0]!;
  const { device, name, formats } = chosen;

  // MJPEG first: webcams reach full frame rate at 720p only with MJPEG over USB 2.
  const format = formats.find((f) => f.name === 'mjpeg') ?? formats.find((f) => !f.compressed) ?? formats.find((f) => f.name === 'h264');
  const [width, height] = pickSize(format?.sizes ?? [], s.width, s.height).split('x').map((n) => Number(n) & ~1) as [number, number];
  return {
    cmd: 'ffmpeg',
    width,
    height,
    summary: `USB camera "${name}" (${device}), ${format?.name ?? 'default format'} ${width}x${height} @ ${s.fps} fps, raw frames encoded by WebRTC`,
    args: [
      '-hide_banner', '-loglevel', 'error',
      '-fflags', 'nobuffer', '-flags', 'low_delay',
      '-f', 'v4l2',
      ...(format ? ['-input_format', format.name] : []),
      '-video_size', `${width}x${height}`,
      '-framerate', String(s.fps),
      '-i', device,
      ...rawOutput(width, height),
    ],
  };
}

// ---------------------------------------------------------------------------
// Test pattern
// ---------------------------------------------------------------------------

function testCommand(s: CaptureSettings): CaptureCommand {
  if (!commandExists('ffmpeg')) throw new Error('--source test needs ffmpeg: sudo apt install ffmpeg');
  return {
    cmd: 'ffmpeg',
    width: s.width,
    height: s.height,
    summary: `ffmpeg test pattern, ${s.width}x${s.height} @ ${s.fps} fps, raw frames encoded by WebRTC`,
    args: [
      '-hide_banner', '-loglevel', 'error',
      '-re', '-f', 'lavfi', '-i', `testsrc2=size=${s.width}x${s.height}:rate=${s.fps}`,
      ...rawOutput(s.width, s.height),
    ],
  };
}

/** Exactly width x height yuv420p frames, back to back, on stdout. */
function rawOutput(width: number, height: number): string[] {
  // The scale is a no-op unless the camera delivered a different size than asked for.
  return ['-vf', `scale=${width}:${height}`, '-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-'];
}
