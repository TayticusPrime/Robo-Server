import { ErrorCode, RoboServerError } from './errors.js';

/**
 * Topics label data-channel messages, e.g. "drive/cmd" or "telemetry/battery". They are open-ended:
 * applications create whatever topics they need. Permissions can then grant reading or writing per
 * topic, with wildcards (see @roboserver/security).
 */

/** Topic of messages sent without one. */
export const DEFAULT_TOPIC = 'default';

/**
 * Prefixes the library keeps for itself: "rpc/" names requests ("rpc/<method>") and "sys/" carries
 * library messages (such as session-token refresh). Applications cannot send on them.
 */
export const RESERVED_TOPIC_PREFIXES = ['rpc/', 'sys/'] as const;

/**
 * 1-256 characters of letters, digits and `. _ - / :`, segments separated by "/". No "*": that is
 * the wildcard in permission patterns. No leading, trailing or doubled "/".
 */
export const TOPIC_PATTERN = /^[A-Za-z0-9._:-]+(\/[A-Za-z0-9._:-]+)*$/;
export const MAX_TOPIC_LENGTH = 256;

export function isValidTopic(topic: unknown): topic is string {
  return typeof topic === 'string' && topic.length <= MAX_TOPIC_LENGTH && TOPIC_PATTERN.test(topic);
}

export function isReservedTopic(topic: string): boolean {
  return RESERVED_TOPIC_PREFIXES.some((prefix) => topic.startsWith(prefix));
}

/** The topic a request travels on: "rpc/<method>". */
export function requestTopic(method: string): string {
  return `rpc/${method}`;
}

/** A data-channel message as delivered to the application. */
export interface DataMessage {
  data: unknown;
  /** The sender's topic, or DEFAULT_TOPIC. */
  topic: string;
}

export interface SendOptions {
  /** Default: DEFAULT_TOPIC. Reserved prefixes ("rpc/", "sys/") are refused. */
  topic?: string;
}

/**
 * Check an application's topic for sending. Returns the value to put in the frame: undefined for
 * the default topic (kept off the wire). Throws BAD_REQUEST for invalid or reserved topics.
 */
export function topicForSending(topic: string | undefined): string | undefined {
  if (topic === undefined || topic === DEFAULT_TOPIC) return undefined;
  if (!isValidTopic(topic)) throw new RoboServerError(ErrorCode.BadRequest, `Invalid topic '${topic}'`);
  if (isReservedTopic(topic)) throw new RoboServerError(ErrorCode.BadRequest, `Topic '${topic}' is reserved for the library`);
  return topic;
}
