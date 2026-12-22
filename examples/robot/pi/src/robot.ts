/**
 * Raspberry Pi robot-node: streams a camera (video only) to every connected controller and
 * repeats back any message it receives. Works with a Pi ribbon-cable camera or a USB webcam.
 *
 * The camera delivers raw frames and WebRTC (libwebrtc, via @roamhq/wrtc) encodes them separately
 * for each controller, adapting bitrate, resolution and frame rate to that controller's connection.
 *
 *   npm start                        # uses roboserver.config.json, finds the camera
 *   npm start -- --source usb        # force the USB webcam (or csi for the ribbon-cable camera)
 *   npm start -- --source test       # ffmpeg test pattern instead of a camera
 *   npm start -- --width 640 --height 480 --fps 15
 */
import { parseArgs } from 'node:util';
import wrtc from '@roamhq/wrtc';
import { DEFAULT_TOPIC, PeerLink, RobotNode } from '@roboserver/client';
import { loadConfig, resolveRobotConfig, resolveSecurityConfig } from '@roboserver/config/node';
import { endpointSecurityFromConfig } from '@roboserver/security/utilities';
import { Camera } from './camera.js';
import { VideoLadder, ViewerAdapter } from './ladder.js';
import { resolveCapture, type SourceKind } from './sources.js';

const { values } = parseArgs({
  options: {
    config: { type: 'string', short: 'c' },
    source: { type: 'string', default: 'auto' },
    device: { type: 'string' },
    width: { type: 'string', default: '1280' },
    height: { type: 'string', default: '720' },
    fps: { type: 'string', default: '30' },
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
    const robotConfig = resolveRobotConfig(config);
    // With security.insecureDev, the robot claims its ID as identity (no CA): development only.
    const security = endpointSecurityFromConfig(resolveSecurityConfig(config), { id: robotConfig.id, kind: 'device', ...(robotConfig.name ? { name: robotConfig.name } : {}) });
    return { ...robotConfig, ...(security ? { security } : {}) };
  } catch (err) {
    return fail((err as Error).message);
  }
})();
log('robot', `config: ${path ?? '(none)'}`);

// ---------------------------------------------------------------------------
// Camera: one capture process shared by every viewer
// ---------------------------------------------------------------------------

// libwebrtc runs one encoder per controller, so a slow viewer does not lower the quality for the
// others. The ladder offers the camera image at full, 1/2 and 1/4 size; see ladder.ts.
const links = new Set<PeerLink>();
const fps = positiveInt('fps', values.fps);
let ladder: VideoLadder;
let camera: Camera;
try {
  const capture = resolveCapture(
    source,
    {
      width: positiveInt('width', values.width),
      height: positiveInt('height', values.height),
      fps,
      ...(values.device ? { device: values.device } : {}),
    },
    (message) => log('camera', message),
  );
  log('camera', capture.summary);
  ladder = new VideoLadder(capture.width, capture.height, () => new wrtc.nonstandard.RTCVideoSource());
  log('camera', `sizes offered to viewers: ${ladder.layers.map((l) => `${l.width}x${l.height}`).join(', ')}`);
  camera = new Camera({
    capture,
    onFrame: (frame) => ladder.push(frame),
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
    if (request.principal) {
      log('robot', `  identity ${request.principal.id}${request.principal.org ? ` (org ${request.principal.org})` : ''}; rights: ${(request.grants ?? []).map((g) => `${g.permission} ${g.resource}`).join(', ') || 'none'}`);
    }
    return true;
  },
});

robot.on('state', ({ state }) => {
  if (state === 'reconnecting') log('robot', 'lost the broker; reconnecting...');
});
robot.on('registered', ({ endpoint, resumed }) => {
  log('robot', `${resumed ? 're-registered' : 'registered'} as "${endpoint.id}"`);
  const auth = robot.brokerSecurity;
  if (auth) log('robot', `authenticated as "${auth.principal.id}" by broker "${auth.brokerId}"`);
  const urls = robot.iceServers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
  log('robot', `ICE servers: ${urls.length ? urls.join(', ') : 'none'}`);
});
robot.on('error', ({ error }) => log('robot', error.message));

robot.on('session', (session) => {
  const name = controllerNames.get(session.id) ?? session.peerId;
  controllerNames.delete(session.id);

  // Open right away: the link has to see the controller's offer.
  const adapter = new ViewerAdapter({ ladder, fps, log: (m) => log('video', `"${name}": ${m}`) });
  const link = PeerLink.open(session, {
    localStream: new wrtc.MediaStream([adapter.track]),
    RTCPeerConnection: wrtc.RTCPeerConnection,
    MediaStream: wrtc.MediaStream,
  });
  links.add(link);
  camera.addViewer();
  adapter.start(link);

  link.on('state', ({ state }) => {
    if (state === 'connected') {
      void describeRoute(link).then((route) => log('link', `"${name}": connected, ${route}`));
    } else {
      log('link', `"${name}": ${state}`);
    }
  });
  link.on('open', () => log('link', `"${name}": data channel open`));
  link.on('message', ({ data, topic }) => {
    // Repeat back what was received, on the same topic. The example pages send { type: "message", text }.
    const text = typeof data === 'object' && data !== null && 'text' in data ? String((data as { text: unknown }).text) : JSON.stringify(data);
    log('message', `from "${name}"${topic === DEFAULT_TOPIC ? '' : ` on ${topic}`}: ${text} (echoed)`);
    try {
      if (!link.send(data, { topic })) log('message', `not echoed: "${name}" may not read ${topic}`);
    } catch (err) {
      log('message', `could not echo: ${(err as Error).message}`);
    }
  });
  link.on('denied', ({ permission, resource, direction }) => {
    log('security', `"${name}": ${direction === 'in' ? 'dropped' : 'held back'}: no ${permission} on ${resource}`);
  });
  session.on('authorization', ({ grants }) => log('security', `"${name}": token renewed; rights: ${grants.map((g) => `${g.permission} ${g.resource}`).join(', ') || 'none'}`));
  link.on('closed', ({ reason }) => {
    adapter.stop();
    links.delete(link);
    camera.removeViewer();
    log('link', `"${name}": closed (${reason})`);
  });
});

/** The connection's route, e.g. "host ↔ srflx (udp)", from the selected ICE candidate pair. */
async function describeRoute(link: PeerLink): Promise<string> {
  try {
    const stats = [...(await link.getStats()).values()] as Record<string, unknown>[];
    const transport = stats.find((s) => s.type === 'transport' && s.selectedCandidatePairId);
    const pair =
      stats.find((s) => s.id === transport?.selectedCandidatePairId) ??
      stats.find((s) => s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated);
    const local = stats.find((s) => s.id === pair?.localCandidateId);
    const remote = stats.find((s) => s.id === pair?.remoteCandidateId);
    if (!local || !remote) return 'unknown route';
    return `${local.candidateType} ↔ ${remote.candidateType} (${local.protocol})`;
  } catch {
    return 'unknown route';
  }
}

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
  process.exit(0);
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void shutdown());
