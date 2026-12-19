/**
 * Raspberry Pi robot-node: streams a camera (video only) to every connected controller and
 * repeats back any message it receives. Works with a Pi ribbon-cable camera or a USB webcam.
 *
 *   npm start                        # uses roboserver.config.json, finds the camera
 *   npm start -- --source usb        # force the USB webcam (or csi for the ribbon-cable camera)
 *   npm start -- --source test       # ffmpeg test pattern instead of a camera
 *   npm start -- --width 640 --height 480 --fps 15
 */
import { parseArgs } from 'node:util';
import { RobotNode } from '@roboserver/client';
import { NodePeerLink, releaseWebRTC } from '@roboserver/client-node';
import { loadConfig, resolveRobotConfig } from '@roboserver/config/node';
import { Camera } from './camera.js';
import { resolveCapture, type SourceKind } from './sources.js';

const { values } = parseArgs({
  options: {
    config: { type: 'string', short: 'c' },
    source: { type: 'string', default: 'auto' },
    device: { type: 'string' },
    width: { type: 'string', default: '1280' },
    height: { type: 'string', default: '720' },
    fps: { type: 'string', default: '30' },
    bitrate: { type: 'string', default: '2000000' },
  },
});

const log = (scope: string, message: string): void => console.log(`[${scope}] ${message}`);

function fail(message: string): never {
  console.error(`[robot] ${message}`);
  process.exit(1);
}

function positiveInt(name: string, value: string | undefined): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) fail(`--${name} must be a positive whole number`);
  return n;
}

// The broker connection uses Node's built-in WebSocket, added in Node 22.
const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 12) || typeof globalThis.WebSocket !== 'function') {
  fail(`Node.js 22.12 or newer is required (this is ${process.version}). See examples/robot/pi/README.md for how to upgrade.`);
}

const SOURCES = ['auto', 'csi', 'usb', 'test'] as const;
// "camera" was the original name for auto-detection.
const source = (values.source === 'camera' ? 'auto' : values.source) as SourceKind;
if (!SOURCES.includes(source)) fail(`--source must be one of: ${SOURCES.join(', ')}`);

const { config, path } = await loadConfig(values.config ? { path: values.config } : {}).catch((err: Error) => fail(err.message));
const settings = (() => {
  try {
    return resolveRobotConfig(config);
  } catch (err) {
    return fail((err as Error).message);
  }
})();
log('robot', `config: ${path ?? '(none)'}`);

// ---------------------------------------------------------------------------
// Camera: one capture process shared by every viewer
// ---------------------------------------------------------------------------

const links = new Set<NodePeerLink>();
let camera: Camera;
try {
  const capture = resolveCapture(
    source,
    {
      width: positiveInt('width', values.width),
      height: positiveInt('height', values.height),
      fps: positiveInt('fps', values.fps),
      bitrate: positiveInt('bitrate', values.bitrate),
      ...(values.device ? { device: values.device } : {}),
    },
    (message) => log('camera', message),
  );
  log('camera', capture.summary);
  camera = new Camera({
    capture,
    onFrame: (frame) => {
      for (const link of links) link.sendVideoFrame(frame.data, frame.timestampMs);
    },
    log: (message) => log('camera', message),
  });
} catch (err) {
  fail((err as Error).message);
}

// ---------------------------------------------------------------------------
// Robot-node
// ---------------------------------------------------------------------------

/** Controller names by session ID, captured when the session is requested. */
const controllerNames = new Map<string, string>();

const robot = new RobotNode({
  ...settings,
  capabilities: ['video', 'messages'],
  acceptSession: (request) => {
    controllerNames.set(request.sessionId, request.control.name);
    log('robot', `controller "${request.control.name}" asked to connect: accepted`);
    return true;
  },
});

robot.on('state', ({ state }) => {
  if (state === 'reconnecting') log('robot', 'lost the broker; reconnecting...');
});
robot.on('registered', ({ endpoint, resumed }) => {
  log('robot', `${resumed ? 're-registered' : 'registered'} as "${endpoint.id}"`);
  const urls = robot.iceServers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
  log('robot', `ICE servers: ${urls.length ? urls.join(', ') : 'none'}`);
});
robot.on('error', ({ error }) => log('robot', error.message));

robot.on('session', (session) => {
  const name = controllerNames.get(session.id) ?? session.peerId;
  controllerNames.delete(session.id);

  // Open right away: the link has to see the controller's offer.
  const link = NodePeerLink.open(session, { video: 'h264', warn: (m) => log('link', m) });
  links.add(link);
  camera.addViewer();

  link.on('state', ({ state }) => {
    if (state === 'connected') {
      const path = link.selectedPath();
      const route = path ? `${path.local.type} ↔ ${path.remote.type} (${path.local.transportType})` : 'unknown path';
      log('link', `"${name}": connected, ${route}`);
    } else {
      log('link', `"${name}": ${state}`);
    }
  });
  link.on('open', () => log('link', `"${name}": data channel open`));
  link.on('videoopen', () => log('link', `"${name}": video started`));
  link.on('message', (data) => {
    // Repeat back what was received. The example pages send { type: "message", text }.
    const text = typeof data === 'object' && data !== null && 'text' in data ? String((data as { text: unknown }).text) : JSON.stringify(data);
    log('message', `from "${name}": ${text} (echoed)`);
    try {
      link.send(data);
    } catch (err) {
      log('message', `could not echo: ${(err as Error).message}`);
    }
  });
  link.on('closed', ({ reason }) => {
    links.delete(link);
    camera.removeViewer();
    log('link', `"${name}": closed (${reason})`);
  });
});

log('robot', `connecting to ${settings.brokerUrl}...`);
robot.start().catch((err: Error) => fail(`could not register: ${err.message}`));

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log('robot', 'stopping...');
  camera.stop('robot stopping');
  await Promise.all([...links].map((link) => link.close('stopped')));
  await robot.stop();
  releaseWebRTC();
  process.exit(0);
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void shutdown());
