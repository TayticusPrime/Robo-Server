/** Default time to wait for any response. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

/** How long the broker waits for a robot to accept or reject a session request. */
export const DEFAULT_SESSION_REQUEST_TIMEOUT_MS = 10_000;

/**
 * How long a control-node waits for `session.connect`.
 * Longer than the broker's session request timeout, so the broker's TIMEOUT answer arrives first.
 */
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

/** Broker ping interval. A connection that misses one full interval is dropped. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;

/** How long a disconnected endpoint stays listed (as `disconnected`) before removal. */
export const DEFAULT_GRACE_MS = 30_000;

/** Broker TCP port. */
export const DEFAULT_BROKER_PORT = 8080;

/** Largest WebSocket message the broker accepts. */
export const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024;

/** First client reconnect delay; doubles on each failed attempt. */
export const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 500;

/** Cap on the client reconnect delay. */
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 10_000;

/** Lifetime of a broker-issued session token; renewed while the session stays allowed. */
export const DEFAULT_SESSION_TOKEN_TTL_SEC = 900;

/** Tolerance for clock differences when checking token times. */
export const DEFAULT_CLOCK_SKEW_SEC = 60;
