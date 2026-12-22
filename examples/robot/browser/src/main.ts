/**
 * ROBOT page: registers as a robot-node, shares local media with each controller that connects,
 * and exchanges text messages over the data channel.
 *
 * URL options: ?start starts immediately; ?source=camera|screen|none picks what to share;
 * ?send=<text> sends one message to each controller as its link opens;
 * ?relay sends all media through the TURN server (to test it).
 */
import { PeerLink, RobotNode, type Session } from '@roboserver/client';
import { parseConfig, resolveRobotConfig, resolveSecurityConfig, type RoboServerConfig } from '@roboserver/config';
import { endpointSecurityFromConfig } from '@roboserver/security/utilities';
import { Terminal } from './terminal';
import './style.css';

type Source = 'camera' | 'screen' | 'none';

interface Controller {
  link: PeerLink;
  name: string;
}

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const setupForm = el<HTMLFormElement>('setup-form');
const brokerUrlInput = el<HTMLInputElement>('broker-url');
const robotIdInput = el<HTMLInputElement>('robot-id');
const robotNameInput = el<HTMLInputElement>('robot-name');
const sourceSelect = el<HTMLSelectElement>('source');
const startButton = el<HTMLButtonElement>('start-button');
const statusPill = el<HTMLSpanElement>('status');
const preview = el<HTMLVideoElement>('preview');
const sessionList = el<HTMLUListElement>('sessions');
const sendForm = el<HTMLFormElement>('send-form');
const messageInput = el<HTMLInputElement>('message');

const terminal = new Terminal(el('terminal'));
const controllers = new Map<string, Controller>();
/** Controller names by session ID, captured when the session is requested. */
const pendingNames = new Map<string, string>();

let fileConfig: RoboServerConfig = {};
const relayOnly = new URLSearchParams(location.search).has('relay');
let robot: RobotNode | null = null;
let stream: MediaStream | null = null;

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

function setRunning(running: boolean): void {
  for (const input of [brokerUrlInput, robotIdInput, robotNameInput, sourceSelect]) input.disabled = running;
  startButton.textContent = running ? 'Stop robot' : 'Start robot';
}

async function getMedia(source: Source): Promise<MediaStream | null> {
  if (source === 'none') return null;
  if (!navigator.mediaDevices) {
    throw new Error('This browser blocks camera and screen access here. Open the page via http://localhost or https.');
  }
  if (source === 'screen') return navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  return navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true });
}

// ---------------------------------------------------------------------------
// Start / stop
// ---------------------------------------------------------------------------

async function start(): Promise<void> {
  setRunning(true);
  const source = sourceSelect.value as Source;
  try {
    stream = await getMedia(source);
  } catch (err) {
    terminal.system(`Could not access ${source}: ${(err as Error).message}`, 'error');
    setRunning(false);
    return;
  }
  preview.srcObject = stream;
  const kinds = stream?.getTracks().map((t) => t.kind) ?? [];
  terminal.system(stream ? `Sharing ${source}: ${kinds.join(' + ')}` : 'Sharing nothing; messages only');
  for (const track of stream?.getTracks() ?? []) {
    track.addEventListener('ended', () => terminal.system(`Local ${track.kind} stopped (ended by the browser or device)`, 'error'));
  }

  let settings;
  try {
    settings = resolveRobotConfig(fileConfig, {
      brokerUrl: brokerUrlInput.value.trim(),
      id: robotIdInput.value.trim(),
      name: robotNameInput.value.trim() || undefined,
    });
    // With security.insecureDev, the robot claims its ID as identity (no CA): development only.
    const security = endpointSecurityFromConfig(resolveSecurityConfig(fileConfig), { id: settings.id, kind: 'device', ...(settings.name ? { name: settings.name } : {}) });
    if (security) settings = { ...settings, security };
  } catch (err) {
    terminal.system((err as Error).message, 'error');
    await stop();
    return;
  }

  robot = new RobotNode({
    ...settings,
    capabilities: [...new Set([...kinds, 'messages'])],
    acceptSession: (request) => {
      pendingNames.set(request.sessionId, request.control.name);
      terminal.system(`Controller "${request.control.name}" asked to connect: accepted`);
      if (request.principal) {
        const rights = (request.grants ?? []).map((g) => `${g.permission} ${g.resource}`).join(', ');
        terminal.system(`  identity ${request.principal.id}${request.principal.org ? ` (org ${request.principal.org})` : ''}; rights: ${rights || 'none'}`);
      }
      return true;
    },
  });
  robot.on('state', ({ state }) => {
    setStatus(state);
    if (state === 'reconnecting') terminal.system('Lost the broker; reconnecting...', 'error');
  });
  robot.on('registered', ({ endpoint, resumed }) => {
    terminal.system(`${resumed ? 'Re-registered' : 'Registered'} with the broker as "${endpoint.id}"`);
    if (robot) terminal.system(`ICE servers: ${describeIceServers(robot.iceServers)}${relayOnly ? ' (relay only)' : ''}`);
    const auth = robot?.brokerSecurity;
    if (auth) terminal.system(`Authenticated as "${auth.principal.id}" by broker "${auth.brokerId}"`);
  });
  robot.on('error', ({ error }) => terminal.system(error.message, 'error'));
  robot.on('session', attachSession);

  terminal.system(`Connecting to ${settings.brokerUrl}...`);
  robot.start().catch((err: Error) => {
    terminal.system(`Robot stopped: ${err.message}`, 'error');
    void stop();
  });
}

async function stop(): Promise<void> {
  const current = robot;
  robot = null;
  if (current) await current.stop();
  for (const track of stream?.getTracks() ?? []) track.stop();
  stream = null;
  preview.srcObject = null;
  controllers.clear();
  renderControllers();
  setStatus('stopped');
  setRunning(false);
  terminal.system('Robot stopped');
}

// ---------------------------------------------------------------------------
// Controllers (one session + peer link each)
// ---------------------------------------------------------------------------

function attachSession(session: Session): void {
  const name = pendingNames.get(session.id) ?? session.peerId;
  pendingNames.delete(session.id);

  // Create the link right away: it consumes the controller's WebRTC offer.
  const link = PeerLink.open(session, { localStream: stream, iceTransportPolicy: relayOnly ? 'relay' : 'all' });
  controllers.set(session.id, { link, name });
  renderControllers();

  link.on('state', ({ state }) => {
    terminal.system(`Link with "${name}": ${state}`, state === 'failed' ? 'error' : 'info');
    renderControllers();
  });
  link.on('open', () => {
    terminal.system(`Data channel with "${name}" open`);
    const autoSend = new URLSearchParams(location.search).get('send');
    if (autoSend) {
      link.send({ type: 'message', text: autoSend });
      terminal.sent(autoSend, `"${name}"`);
    }
  });
  link.on('message', ({ data, topic }) => terminal.received(`"${name}"`, data, topic));
  link.on('denied', ({ permission, resource, direction }) => {
    terminal.system(`"${name}": ${direction === 'in' ? 'dropped' : 'held back'}: no ${permission} on ${resource}`, 'error');
  });
  link.on('closed', ({ reason }) => {
    controllers.delete(session.id);
    renderControllers();
    terminal.system(`Controller "${name}" disconnected (${reason})`);
  });
  link.ready.catch((err: Error) => terminal.system(`Link with "${name}" did not open: ${err.message}`, 'error'));
}

function renderControllers(): void {
  sessionList.replaceChildren();
  if (controllers.size === 0) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'None';
    sessionList.append(li);
    return;
  }
  for (const { link, name } of controllers.values()) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = name;
    const badge = document.createElement('span');
    badge.className = `badge ${link.state}`;
    badge.textContent = link.state;
    li.append(label, badge);
    sessionList.append(li);
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

function sendMessage(text: string): void {
  const open = [...controllers.values()].filter((c) => c.link.isOpen);
  if (open.length === 0) {
    terminal.system('No controller is connected; message not sent', 'error');
    return;
  }
  // With security, controllers that may not read the topic don't get it.
  const sentTo = open.filter(({ link }) => link.send({ type: 'message', text }));
  if (sentTo.length > 0) terminal.sent(text, sentTo.map((c) => `"${c.name}"`).join(', '));
  if (sentTo.length < open.length) terminal.system('Not sent to controllers without data.read on this topic', 'error');
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

setupForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  if (robot) void stop();
  else void start();
});

sendForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const text = messageInput.value.trim();
  if (!text) return;
  sendMessage(text);
  messageInput.value = '';
});

fileConfig = await loadFileConfig();
const params = new URLSearchParams(location.search);
brokerUrlInput.value = fileConfig.robot?.brokerUrl ?? fileConfig.client?.brokerUrl ?? `ws://${location.hostname || 'localhost'}:8080`;
robotIdInput.value = fileConfig.robot?.id ?? 'robot-1';
robotNameInput.value = fileConfig.robot?.name ?? '';
const sourceParam = params.get('source');
if (sourceParam === 'camera' || sourceParam === 'screen' || sourceParam === 'none') sourceSelect.value = sourceParam;
terminal.system('Ready. Choose what to share and press "Start robot".');
if (params.has('start')) void start();

/** STUN/TURN URLs in use, without credentials. */
function describeIceServers(servers: { urls: string | string[] }[]): string {
  const urls = servers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
  return urls.length ? urls.join(', ') : 'none (direct connections on the same network only)';
}
