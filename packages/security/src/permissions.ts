/**
 * The access-control vocabulary: permission names, resource names, and the one wildcard rule that
 * every adapter and enforcement point uses. The IAM decides *who* gets which permission; this file
 * only defines *what can be granted*.
 */
import { DEFAULT_TOPIC } from '@roboserver/protocol';

/**
 * Permissions the library knows and enforces. Adapters and applications may add their own under a
 * namespace (`x-acme.lights.toggle`); endpoints that don't know a permission treat it as not granted.
 */
export const Permission = {
  // Broker scope: checked by the broker on each request.
  /** Register under an endpoint ID (resource `endpoint:<id>`). */
  EndpointRegister: 'endpoint.register',
  /** See a robot in lists and presence events. Not granted means invisible, not "forbidden". */
  RobotDiscover: 'robot.discover',
  /** Request a session with a robot. The decision returns the session-scope grants. */
  RobotConnect: 'robot.connect',
  /** See who is connected to a robot. */
  SessionObserve: 'session.observe',
  /** End other parties' sessions. */
  SessionTerminate: 'session.terminate',
  /** Administrative actions on the broker. */
  BrokerAdmin: 'broker.admin',

  // Session scope: carried in the session token and enforced by the robot.
  /** The robot sends this video track to the controller. */
  VideoReceive: 'video.receive',
  /** The robot sends this audio track to the controller. */
  AudioReceive: 'audio.receive',
  /** The controller may send video to the robot. */
  VideoSend: 'video.send',
  /** The controller may send audio to the robot (talk-back). */
  AudioSend: 'audio.send',
  /** The controller receives the robot's messages on this topic. */
  DataRead: 'data.read',
  /** The controller may send messages and requests on this topic ("control"). */
  DataWrite: 'data.write',
} as const;

export type KnownPermission = (typeof Permission)[keyof typeof Permission];
/** A permission name: a known one, or a namespaced custom one. */
export type PermissionName = KnownPermission | (string & {});

/** Permissions that belong in session tokens. */
export const SESSION_PERMISSIONS: readonly KnownPermission[] = [
  Permission.VideoReceive,
  Permission.AudioReceive,
  Permission.VideoSend,
  Permission.AudioSend,
  Permission.DataRead,
  Permission.DataWrite,
];

/** Dotted lowercase segments, e.g. "data.write" or "x-acme.lights.toggle". "*" allowed in patterns. */
const PERMISSION_PATTERN = /^[a-z0-9*-]+(\.[a-z0-9*-]+)+$|^\*$/;

export function isValidPermissionPattern(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && PERMISSION_PATTERN.test(value);
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

/** Default name of a robot's single video or audio track. */
export const DEFAULT_TRACK = 'main';

/**
 * Resource names. Grants may use "*" anywhere in them, e.g. `robot:pi-1/video:*` or `robot:*`.
 *
 *   broker                         the broker itself
 *   endpoint:<id>                  a registration slot
 *   robot:<id>                     a robot
 *   robot:<id>/video:<track>       a video track (default "main")
 *   robot:<id>/audio:<track>       an audio track
 *   robot:<id>/data:<topic>        a data-channel topic, e.g. "drive/cmd"
 *   session:<id>                   a live session
 */
export const Resource = {
  broker: (): string => 'broker',
  endpoint: (id: string): string => `endpoint:${id}`,
  robot: (robotId: string): string => `robot:${robotId}`,
  video: (robotId: string, track: string = DEFAULT_TRACK): string => `robot:${robotId}/video:${track}`,
  audio: (robotId: string, track: string = DEFAULT_TRACK): string => `robot:${robotId}/audio:${track}`,
  data: (robotId: string, topic: string = DEFAULT_TOPIC): string => `robot:${robotId}/data:${topic}`,
  session: (sessionId: string): string => `session:${sessionId}`,
};

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/**
 * Wildcard match used for both permissions and resources: "*" matches any run of characters,
 * including none and including "/" and "." (so `drive/*` covers `drive/cmd` and `drive/arm/left`,
 * and `data.*` covers `data.read`). Everything else must match exactly. Names themselves never
 * contain "*" (IDs and topics don't allow it).
 *
 * Linear-time greedy matching with backtracking to the last star: no regular expressions, so no
 * pathological patterns.
 */
export function matchPattern(pattern: string, value: string): boolean {
  let p = 0;
  let v = 0;
  let star = -1;
  let starV = 0;
  while (v < value.length) {
    if (p < pattern.length && pattern[p] !== '*' && pattern[p] === value[v]) {
      p++;
      v++;
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      starV = v;
    } else if (star >= 0) {
      p = star + 1;
      v = ++starV;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}
