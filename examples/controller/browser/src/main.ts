/**
 * CONTROLLER page: connects to the broker as a control-node, lists robots, opens a peer link
 * to one, shows its video and audio, and exchanges text messages over the data channel.
 *
 * URL options: ?connect=<robot-id> connects to the broker and that robot immediately;
 * ?send=<text> sends one message as soon as the link opens;
 * ?relay sends all media through the TURN server (to test it).
 *
 * After a refresh, the page reconnects to the broker and robot it was connected to, and keeps its
 * message log. Both are stored per browser tab (sessionStorage); the controller ID is new each time.
 */
import { ControlNode, DEFAULT_TOPIC, PeerLink, type EndpointInfo } from '@roboserver/client';
import { parseConfig, resolveControlConfig, resolveSecurityConfig, type RoboServerConfig } from '@roboserver/config';
import { endpointSecurityFromConfig } from '@roboserver/security/utilities';
import { Terminal } from './terminal';
import './style.css';

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const setupForm = el<HTMLFormElement>('setup-form');
const brokerUrlInput = el<HTMLInputElement>('broker-url');
const nameInput = el<HTMLInputElement>('control-name');
const brokerButton = el<HTMLButtonElement>('broker-button');
const statusPill = el<HTMLSpanElement>('status');
const robotList = el<HTMLUListElement>('robots');
const videoTitle = el<HTMLHeadingElement>('video-title');
const disconnectButton = el<HTMLButtonElement>('disconnect-button');
const video = el<HTMLVideoElement>('remote');
const statsLine = el<HTMLDivElement>('stats');
const sendForm = el<HTMLFormElement>('send-form');
const messageInput = el<HTMLInputElement>('message');
const clearButton = el<HTMLButtonElement>('clear-button');

const terminal = new Terminal(el('terminal'), 'roboserver.controller.log');
const robots = new Map<string, EndpointInfo>();
const params = new URLSearchParams(location.search);

let fileConfig: RoboServerConfig = {};
let control: ControlNode | null = null;
let link: PeerLink | null = null;
let linkedRobot: EndpointInfo | null = null;
let statsTimer: ReturnType<typeof setInterval> | undefined;
let lastVideoBytes: { bytes: number; time: number } | null = null;
let autoConnectTarget = params.get('connect');
let autoSendText = params.get('send');
const relayOnly = params.has('relay');

// ---------------------------------------------------------------------------
// What to restore after a refresh
// ---------------------------------------------------------------------------

interface SavedState {
  /** Connected to the broker (or trying to), with these inputs. */
  broker: { url: string; name: string } | null;
  /** Linked to this robot. */
  robot: { id: string; name: string } | null;
}

const STATE_KEY = 'roboserver.controller.state';
/** Set while the page unloads, so the connections closing then are not saved as "disconnected". */
let leaving = false;

function loadState(): SavedState {
  try {
    const s = JSON.parse(sessionStorage.getItem(STATE_KEY) ?? 'null') as Partial<SavedState> | null;
    return { broker: s?.broker ?? null, robot: s?.robot ?? null };
  } catch {
    return { broker: null, robot: null };
  }
}

function saveState(change: Partial<SavedState>): void {
  if (leaving) return;
  try {
    sessionStorage.setItem(STATE_KEY, JSON.stringify({ ...loadState(), ...change }));
  } catch {
    // Storage unavailable: the page works, it just won't reconnect after a refresh.
  }
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

async function loadFileConfig(): Promise<RoboServerConfig> {
  try {
    const res = await fetch('./roboserver.config.json');
    if (!res.ok) return {};
    return parseConfig(await res.text(), 'roboserver.config.json');
  } catch (err) {
    terminal.system(`Config file ignored: ${(err as Error).message}`, 'error');
    return {};
  }
}

function setStatus(text: string): void {
  statusPill.textContent = text;
  statusPill.className = `status ${text}`;
}

// ---------------------------------------------------------------------------
// Broker
// ---------------------------------------------------------------------------

async function connectBroker(): Promise<void> {
  let settings;
  try {
    settings = resolveControlConfig(fileConfig, {
      brokerUrl: brokerUrlInput.value.trim(),
      name: nameInput.value.trim() || undefined,
    });
    // With security.insecureDev, the person is identified by the name field (no CA): development only.
    const person = settings.name ?? 'controller';
    const security = endpointSecurityFromConfig(resolveSecurityConfig(fileConfig), { id: `user:${person}`, kind: 'user', name: person });
    if (security) settings = { ...settings, security };
  } catch (err) {
    terminal.system((err as Error).message, 'error');
    return;
  }

  saveState({ broker: { url: brokerUrlInput.value.trim(), name: nameInput.value.trim() } });
  brokerUrlInput.disabled = nameInput.disabled = true;
  brokerButton.textContent = 'Disconnect from broker';
  control = new ControlNode(settings);
  control.on('state', ({ state }) => {
    setStatus(state);
    if (state === 'reconnecting') terminal.system('Lost the broker; reconnecting...', 'error');
  });
  control.on('registered', ({ resumed }) => {
    terminal.system(resumed ? 'Reconnected to the broker' : 'Connected to the broker');
    if (control) terminal.system(`ICE servers: ${describeIceServers(control.iceServers)}${relayOnly ? ' (relay only)' : ''}`);
    const auth = control?.brokerSecurity;
    if (auth) terminal.system(`Authenticated as "${auth.principal.id}" by broker "${auth.brokerId}"`);
    void refreshRobots();
  });
  control.on('error', ({ error }) => terminal.system(error.message, 'error'));
  control.on('presence', ({ change, endpoint }) => {
    if (change === 'removed') robots.delete(endpoint.id);
    else robots.set(endpoint.id, endpoint);
    terminal.system(`Robot "${endpoint.name}" is ${change}`);
    renderRobots();
    maybeAutoConnect();
  });

  terminal.system(`Connecting to ${settings.brokerUrl}...`);
  control.start().catch((err: Error) => {
    terminal.system(`Broker connection stopped: ${err.message}`, 'error');
    void disconnectBroker();
  });
}

async function disconnectBroker(): Promise<void> {
  autoConnectTarget = null;
  saveState({ broker: null });
  await disconnectRobot();
  const current = control;
  control = null;
  if (current) {
    await current.stop();
    terminal.system('Disconnected from the broker');
  }
  robots.clear();
  renderRobots();
  setStatus('stopped');
  brokerUrlInput.disabled = nameInput.disabled = false;
  brokerButton.textContent = 'Connect to broker';
}

async function refreshRobots(): Promise<void> {
  if (!control) return;
  try {
    const list = await control.listRobots();
    robots.clear();
    for (const robot of list) robots.set(robot.id, robot);
    renderRobots();
    maybeAutoConnect();
    if (autoConnectTarget) {
      // Still set only if the robot isn't live yet (connecting clears it).
      terminal.system(`Waiting for robot "${robots.get(autoConnectTarget)?.name ?? autoConnectTarget}" to come online`);
    }
  } catch (err) {
    terminal.system(`Could not list robots: ${(err as Error).message}`, 'error');
  }
}

function renderRobots(): void {
  robotList.replaceChildren();
  if (robots.size === 0) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = control ? 'No robots registered. Start the robot page.' : 'Connect to the broker to see robots';
    robotList.append(li);
    return;
  }
  for (const robot of robots.values()) {
    const li = document.createElement('li');
    const info = document.createElement('span');
    const name = document.createElement('span');
    name.className = 'robot-name';
    name.textContent = robot.name;
    const id = document.createElement('span');
    id.className = 'robot-id';
    id.textContent = ` ${robot.id} · ${robot.capabilities.join(', ') || 'no capabilities'}`;
    info.append(name, id);

    const actions = document.createElement('span');
    actions.className = 'actions';
    const badge = document.createElement('span');
    badge.className = `badge ${robot.status}`;
    badge.textContent = robot.status;
    const button = document.createElement('button');
    const isLinked = linkedRobot?.id === robot.id;
    button.textContent = isLinked ? 'Connected' : 'Connect';
    button.disabled = isLinked || robot.status !== 'live' || !control;
    button.addEventListener('click', () => void connectRobot(robot));
    actions.append(badge, button);

    li.append(info, actions);
    robotList.append(li);
  }
}

function maybeAutoConnect(): void {
  if (!autoConnectTarget || link) return;
  const robot = robots.get(autoConnectTarget);
  if (robot?.status !== 'live') return;
  autoConnectTarget = null;
  void connectRobot(robot);
}

// ---------------------------------------------------------------------------
// Robot link
// ---------------------------------------------------------------------------

async function connectRobot(robot: EndpointInfo): Promise<void> {
  if (!control) return;
  autoConnectTarget = null;
  if (link) await disconnectRobot();

  terminal.system(`Connecting to robot "${robot.name}"...`);
  let session;
  try {
    session = await control.connect(robot.id, { meta: { page: 'controller-example' } });
  } catch (err) {
    terminal.system(`Robot "${robot.name}" refused or did not answer: ${(err as Error).message}`, 'error');
    return;
  }
  if (session.grants) {
    const rights = session.grants.map((g) => `${g.permission} ${g.resource}`).join(', ');
    terminal.system(`Granted: ${rights || 'nothing'}`);
    session.on('authorization', ({ grants }) => {
      terminal.system(`Session token renewed; granted: ${grants.map((g) => `${g.permission} ${g.resource}`).join(', ') || 'nothing'}`);
    });
  }

  const current = PeerLink.open(session, {
    receive: { audio: true, video: true },
    iceTransportPolicy: relayOnly ? 'relay' : 'all',
  });
  link = current;
  linkedRobot = robot;
  saveState({ robot: { id: robot.id, name: robot.name } });
  video.srcObject = current.remoteStream;
  videoTitle.textContent = `Video from "${robot.name}"`;
  disconnectButton.hidden = false;
  renderRobots();

  current.on('track', ({ track }) => {
    terminal.system(`Receiving ${track.kind} from "${robot.name}"`);
    playVideo();
  });
  current.on('state', ({ state }) => terminal.system(`Link with "${robot.name}": ${state}`, state === 'failed' ? 'error' : 'info'));
  current.on('open', () => {
    terminal.system(`Data channel with "${robot.name}" open; type below to send messages`);
    if (autoSendText) {
      sendMessage(autoSendText);
      autoSendText = null;
    }
  });
  current.on('message', ({ data, topic }) => terminal.received(`"${robot.name}"`, data, topic));
  current.on('closed', ({ reason }) => {
    if (link !== current) return;
    link = null;
    linkedRobot = null;
    saveState({ robot: null });
    video.srcObject = null;
    videoTitle.textContent = 'Robot video';
    disconnectButton.hidden = true;
    stopStats();
    renderRobots();
    terminal.system(`Disconnected from robot "${robot.name}" (${reason})`);
  });
  current.ready.catch((err: Error) => terminal.system(`Link did not open: ${err.message}`, 'error'));
  startStats();
}

/**
 * Start the video. Browsers only autoplay with sound after the user has interacted with the page,
 * which isn't the case when the page reconnects by itself after a refresh. Then start it muted
 * (always allowed) and unmute on the next click or key press.
 */
function playVideo(): void {
  video.play().catch((err: DOMException) => {
    // AbortError just means a newer play() superseded this one.
    if (err.name !== 'NotAllowedError' || video.muted) return;
    video.muted = true;
    video.play().then(
      () => {
        terminal.system('Video started muted (browser autoplay rule); click anywhere on the page to turn sound on');
        const unmute = () => {
          video.muted = false;
          for (const type of ['pointerdown', 'keydown'] as const) document.removeEventListener(type, unmute, true);
        };
        for (const type of ['pointerdown', 'keydown'] as const) document.addEventListener(type, unmute, true);
      },
      () => terminal.system('Press play on the video to start it (browser autoplay rule)'),
    );
  });
}

async function disconnectRobot(): Promise<void> {
  if (link) await link.close('controller disconnected');
}

// ---------------------------------------------------------------------------
// Stats: what's arriving, and over which path
// ---------------------------------------------------------------------------

type Stat = Record<string, unknown>;

function startStats(): void {
  stopStats();
  lastVideoBytes = null;
  statsTimer = setInterval(() => void updateStats(), 1000);
}

function stopStats(): void {
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = undefined;
  statsLine.textContent = 'Not connected to a robot';
}

async function updateStats(): Promise<void> {
  if (!link) return;
  const report = await link.getStats();
  let inboundVideo: Stat | undefined;
  let selectedPairId: string | undefined;
  let fallbackPair: Stat | undefined;
  report.forEach((s: Stat) => {
    if (s.type === 'inbound-rtp' && s.kind === 'video') inboundVideo = s;
    if (s.type === 'transport' && typeof s.selectedCandidatePairId === 'string') selectedPairId = s.selectedCandidatePairId;
    if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') fallbackPair = s;
  });
  const pair: Stat | undefined = (selectedPairId ? report.get(selectedPairId) : undefined) ?? fallbackPair;

  const parts = [`link: ${link.state}`];
  if (inboundVideo) {
    const { frameWidth, frameHeight, framesPerSecond, bytesReceived } = inboundVideo as {
      frameWidth?: number;
      frameHeight?: number;
      framesPerSecond?: number;
      bytesReceived?: number;
    };
    if (frameWidth && frameHeight) parts.push(`${frameWidth}×${frameHeight}`);
    if (framesPerSecond !== undefined) parts.push(`${Math.round(framesPerSecond)} fps`);
    const now = performance.now();
    if (bytesReceived !== undefined) {
      if (lastVideoBytes) {
        const kbps = ((bytesReceived - lastVideoBytes.bytes) * 8) / (now - lastVideoBytes.time);
        parts.push(`${Math.round(kbps)} kbps`);
      }
      lastVideoBytes = { bytes: bytesReceived, time: now };
    }
  } else {
    parts.push('no video');
  }
  if (pair) {
    const rtt = pair.currentRoundTripTime;
    if (typeof rtt === 'number') parts.push(`RTT ${Math.round(rtt * 1000)} ms`);
    const local = report.get(pair.localCandidateId as string) as Stat | undefined;
    const remote = report.get(pair.remoteCandidateId as string) as Stat | undefined;
    const types = [local?.candidateType, remote?.candidateType];
    const relayed = types.includes('relay');
    parts.push(`path: ${types.map((t) => t ?? '?').join(' ↔ ')} (${relayed ? 'relayed' : 'direct'})`);
  }
  statsLine.textContent = parts.join(' · ');
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

function sendMessage(text: string): void {
  if (!link?.isOpen || !linkedRobot) {
    terminal.system('Not connected to a robot; message not sent', 'error');
    return;
  }
  link.send({ type: 'message', text });
  terminal.sent(text, `"${linkedRobot.name}"`);
  // The robot enforces; this is only a hint that it will drop the message.
  if (!link.session.allows('data.write', `robot:${linkedRobot.id}/data:${DEFAULT_TOPIC}`)) {
    terminal.system('This session has no data.write on the default topic: the robot will drop it', 'error');
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

setupForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  if (control) void disconnectBroker();
  else void connectBroker();
});

disconnectButton.addEventListener('click', () => void disconnectRobot());

// Fires when frames actually arrive, and again whenever the resolution adapts to the network.
let lastVideoSize = '';
video.addEventListener('resize', () => {
  if (!video.videoWidth) return;
  const size = `${video.videoWidth}×${video.videoHeight}`;
  if (size === lastVideoSize) return;
  terminal.system(lastVideoSize ? `Video resolution now ${size}` : `Video playing: ${size}`);
  lastVideoSize = size;
});
video.addEventListener('emptied', () => {
  lastVideoSize = '';
});

clearButton.addEventListener('click', () => terminal.clear());

// Refresh or close: note it in the (stored) log, and keep the saved state as it is.
window.addEventListener('pagehide', () => {
  leaving = true;
  if (control) terminal.system(linkedRobot ? `Page closed or reloaded; leaving robot "${linkedRobot.name}" and the broker` : 'Page closed or reloaded; leaving the broker');
});

sendForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const text = messageInput.value.trim();
  if (!text) return;
  sendMessage(text);
  messageInput.value = '';
});

fileConfig = await loadFileConfig();
brokerUrlInput.value =
  fileConfig.control?.brokerUrl ?? fileConfig.client?.brokerUrl ?? `ws://${location.hostname || 'localhost'}:8080`;
nameInput.value = fileConfig.control?.name ?? '';

const saved = loadState();
if (saved.broker && !autoConnectTarget) {
  // Connected before the refresh: connect again, then re-open the robot once it is listed.
  brokerUrlInput.value = saved.broker.url;
  nameInput.value = saved.broker.name;
  terminal.system(saved.robot ? `Page reloaded; reconnecting to the broker and robot "${saved.robot.name}"` : 'Page reloaded; reconnecting to the broker');
  autoConnectTarget = saved.robot?.id ?? null;
  void connectBroker();
} else {
  terminal.system('Ready. Press "Connect to broker", then pick a robot.');
  if (autoConnectTarget) void connectBroker();
}

/** STUN/TURN URLs in use, without credentials. */
function describeIceServers(servers: { urls: string | string[] }[]): string {
  const urls = servers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
  return urls.length ? urls.join(', ') : 'none (direct connections on the same network only)';
}
