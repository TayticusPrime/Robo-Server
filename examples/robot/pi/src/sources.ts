/**
 * Works out which capture command produces the H.264 stream:
 *
 * - csi:  a Raspberry Pi ribbon-cable camera, via rpicam-vid (or libcamera-vid on older systems).
 *         Encoded by the Pi's hardware encoder where there is one.
 * - usb:  a USB webcam (V4L2, uvcvideo driver), via ffmpeg. If the camera can output H.264 itself,
 *         that is passed through untouched; otherwise ffmpeg encodes its MJPEG/raw frames.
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
  /** Target bitrate in bits per second (where the source is encoded here). */
  bitrate: number;
  /** USB only: a V4L2 device such as /dev/video0. Default: the first USB webcam. */
  device?: string;
}

export interface CaptureCommand {
  cmd: string;
  args: string[];
  /** One line describing the choice, for the log. */
  summary: string;
}

export function resolveCapture(kind: SourceKind, s: CaptureSettings, log: (m: string) => void): CaptureCommand {
  if (kind === 'test') return testCommand(s);
  if (kind === 'csi') return csiCommand(s, requireCsiTool());
  if (kind === 'usb') return usbCommand(s, log);

  // auto
  const csiTool = findCsiTool();
  if (csiTool && csiCameraPresent(csiTool)) return csiCommand(s, csiTool);
  const usb = s.device ?? findUsbCameras()[0]?.device;
  if (usb) return usbCommand({ ...s, device: usb }, log);
  throw new Error(
    'No camera found: no Raspberry Pi camera listed by rpicam-vid, and no USB webcam (uvcvideo) under /dev/video*. ' +
      'Check the connection, or use --source test.',
  );
}

// ---------------------------------------------------------------------------
// Raspberry Pi camera (CSI ribbon cable)
// ---------------------------------------------------------------------------

function commandExists(cmd: string): boolean {
  return !spawnSync(cmd, ['--version'], { stdio: 'ignore' }).error;
}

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

function csiCommand(s: CaptureSettings, tool: string): CaptureCommand {
  return {
    cmd: tool,
    summary: `Raspberry Pi camera via ${tool}, ${s.width}x${s.height} @ ${s.fps} fps`,
    args: [
      '-t', '0', // Run until stopped (the default is 5 seconds).
      '--nopreview',
      '--codec', 'h264',
      '--profile', 'baseline', // Decodable by every browser.
      '--inline', // Repeat SPS/PPS with every keyframe, so viewers can join at any keyframe.
      '--intra', String(s.fps), // A keyframe every second: a new viewer waits at most 1 s.
      '--width', String(s.width),
      '--height', String(s.height),
      '--framerate', String(s.fps),
      '--bitrate', String(s.bitrate),
      '--flush', // Write each frame out immediately (lower latency).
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

  // Many "H.264" webcams offer MJPEG/YUYV on one device node and H.264 on another (e.g. /dev/video0
  // and /dev/video2). Check every node and prefer one with H.264, so nothing is encoded here.
  const probed = candidates.map((c) => {
    const listing = spawnSync('ffmpeg', ['-hide_banner', '-f', 'v4l2', '-list_formats', 'all', '-i', c.device], { encoding: 'utf8', timeout: 10_000 });
    const formats = parseV4l2Formats(`${listing.stdout ?? ''}\n${listing.stderr ?? ''}`);
    log(`USB camera "${c.name}" (${c.device}) offers: ${formats.map((f) => f.name).join(', ') || 'unknown formats'}`);
    return { ...c, formats };
  });
  const chosen = probed.find((p) => p.formats.some((f) => f.name === 'h264')) ?? probed.find((p) => p.formats.length > 0) ?? probed[0]!;
  const { device, name, formats } = chosen;

  const input = (format: string | undefined, size: string): string[] => [
    '-f', 'v4l2',
    ...(format ? ['-input_format', format] : []),
    '-video_size', size,
    '-framerate', String(s.fps),
    '-i', device,
  ];
  const common = ['-hide_banner', '-loglevel', 'error', '-fflags', 'nobuffer'];

  // 1. The camera encodes H.264 itself: pass it through, no encoding on the Pi.
  const h264 = formats.find((f) => f.name === 'h264');
  if (h264) {
    const size = pickSize(h264.sizes, s.width, s.height);
    return {
      cmd: 'ffmpeg',
      summary: `USB camera "${name}", its own H.264 passed through (no encoding), ${size} @ ${s.fps} fps`,
      args: [
        ...common, ...input('h264', size),
        '-c:v', 'copy',
        '-bsf:v', 'dump_extra', // Repeat SPS/PPS before keyframes so viewers can join at any keyframe.
        '-f', 'h264', '-',
      ],
    };
  }

  // 2. Otherwise encode MJPEG (preferred: higher frame rates over USB) or raw frames with libx264.
  const source = formats.find((f) => f.name === 'mjpeg') ?? formats.find((f) => !f.compressed);
  const size = pickSize(source?.sizes ?? [], s.width, s.height);
  return {
    cmd: 'ffmpeg',
    summary: `USB camera "${name}", ${source?.name ?? 'default format'} encoded to H.264 on this machine, ${size} @ ${s.fps} fps`,
    args: [
      ...common, ...input(source?.name, size),
      '-pix_fmt', 'yuv420p', // Baseline H.264 needs 4:2:0; webcams often deliver 4:2:2.
      ...x264Args(s),
      '-f', 'h264', '-',
    ],
  };
}

// ---------------------------------------------------------------------------
// Test pattern
// ---------------------------------------------------------------------------

function x264Args(s: CaptureSettings): string[] {
  return [
    '-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-g', String(s.fps), // A keyframe every second.
    '-b:v', String(s.bitrate), '-maxrate', String(s.bitrate), '-bufsize', String(s.bitrate),
    '-x264-params', 'repeat-headers=1', // SPS/PPS before every keyframe.
  ];
}

function testCommand(s: CaptureSettings): CaptureCommand {
  if (!commandExists('ffmpeg')) throw new Error('--source test needs ffmpeg: sudo apt install ffmpeg');
  return {
    cmd: 'ffmpeg',
    summary: `ffmpeg test pattern, ${s.width}x${s.height} @ ${s.fps} fps`,
    args: [
      '-hide_banner', '-loglevel', 'error',
      '-re', '-f', 'lavfi', '-i', `testsrc2=size=${s.width}x${s.height}:rate=${s.fps}`,
      '-pix_fmt', 'yuv420p',
      ...x264Args(s),
      '-f', 'h264', '-',
    ],
  };
}
