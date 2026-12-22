import type { ErrorPayload } from './errors.js';
import { isValidTopic } from './topics.js';

/**
 * Every WebSocket message is one JSON-encoded frame. There are three kinds:
 * - request: expects exactly one response with the same `id`
 * - response: answers a request
 * - event: one-way notification, no response
 *
 * Both sides of a connection may send requests (the broker sends requests to robots).
 */
export interface RequestFrame {
  kind: 'request';
  /** Unique per sender and connection. */
  id: string;
  method: string;
  params?: unknown;
}

export interface SuccessResponseFrame {
  kind: 'response';
  /** The `id` of the request being answered. */
  id: string;
  ok: true;
  result?: unknown;
}

export interface ErrorResponseFrame {
  kind: 'response';
  id: string;
  ok: false;
  error: ErrorPayload;
}

export type ResponseFrame = SuccessResponseFrame | ErrorResponseFrame;

export interface EventFrame {
  kind: 'event';
  event: string;
  data?: unknown;
  /** Data channel only: the message's topic. Omitted means the default topic. See topics.ts. */
  topic?: string;
}

export type Frame = RequestFrame | ResponseFrame | EventFrame;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse and shape-check a frame. Returns null for anything that is not a valid frame. */
export function parseFrame(text: string): Frame | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;

  switch (value.kind) {
    case 'request':
      return typeof value.id === 'string' && typeof value.method === 'string'
        ? (value as unknown as RequestFrame)
        : null;
    case 'response': {
      if (typeof value.id !== 'string' || typeof value.ok !== 'boolean') return null;
      if (value.ok) return value as unknown as SuccessResponseFrame;
      const error = value.error;
      return isObject(error) && typeof error.code === 'string' && typeof error.message === 'string'
        ? (value as unknown as ErrorResponseFrame)
        : null;
    }
    case 'event':
      if (typeof value.event !== 'string') return null;
      return value.topic === undefined || isValidTopic(value.topic) ? (value as unknown as EventFrame) : null;
    default:
      return null;
  }
}

export function encodeFrame(frame: Frame): string {
  return JSON.stringify(frame);
}
