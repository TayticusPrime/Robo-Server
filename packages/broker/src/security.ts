/**
 * Broker security settings: which CA adapter verifies identities, which IAM adapter decides access,
 * and which key signs session tokens. See @roboserver/security and docs/security.md.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { SecurityConfig } from '@roboserver/config';
import {
  AllowAllAuthorizer,
  DenyAllAuthorizer,
  generateSigningKey,
  SessionTokenIssuer,
  StaticKeyStore,
  type Authorizer,
  type IdentityVerifier,
  type KeyStore,
} from '@roboserver/security';
import { DevIdentityVerifier, INSECURE_DEV_WARNING, RuleAuthorizer } from '@roboserver/security/utilities';
import { DEFAULT_CLOCK_SKEW_SEC, DEFAULT_SESSION_TOKEN_TTL_SEC, type TokenKey } from '@roboserver/protocol';

export interface BrokerSecurityOptions {
  /** Verifies endpoint credentials (your CA adapter). */
  identity: IdentityVerifier;
  /** Decides access (your IAM adapter). Default: deny everything, so nothing can register. */
  authorizer?: Authorizer;
  /**
   * Keys that sign session tokens; in production the key of the broker's certificate. Default: a
   * temporary key made at startup (tokens from before a restart stop verifying).
   */
  keys?: KeyStore;
  /** The broker's ID: the issuer of its session tokens. Default "roboserver-broker". */
  brokerId?: string;
  /**
   * Accept only TLS connections: either the broker's own (not built in yet), or a reverse proxy's,
   * recognized by `X-Forwarded-Proto: https`. Only trust that header if the broker port can't be
   * reached except through the proxy. Default false.
   */
  requireTls?: boolean;
  /** Session token lifetime. Default 900 s. */
  sessionTokenTtlSec?: number;
  clockSkewSec?: number;
  /** How long a connection may stay unregistered. Default 30 s. */
  registerTimeoutMs?: number;
  /** Set by `devBrokerSecurity()`: logs a warning at startup. */
  insecureDev?: boolean;
}

/** Resolved settings used by the broker core. */
export interface BrokerSecurity {
  identity: IdentityVerifier;
  authorizer: Authorizer;
  keys: KeyStore;
  brokerId: string;
  requireTls: boolean;
  sessionTokenTtlSec: number;
  clockSkewSec: number;
  registerTimeoutMs: number;
  insecureDev: boolean;
  /** Public keys for verifying session tokens, as sent to endpoints. */
  tokenKeys(): Promise<TokenKey[]>;
  /** Signs session tokens. */
  tokens: SessionTokenIssuer;
}

/** The nonce from `auth.hello` must be used within this time. */
export const CHALLENGE_TTL_MS = 60_000;
const DEFAULT_REGISTER_TIMEOUT_MS = 30_000;

/**
 * INSECURE development setup: identities taken on trust, everything allowed, real session-token
 * keys. Lets the whole flow run without a CA or IAM. Never use in production.
 */
export function devBrokerSecurity(overrides: Partial<BrokerSecurityOptions> = {}): BrokerSecurityOptions {
  return { identity: new DevIdentityVerifier(), authorizer: new AllowAllAuthorizer(), insecureDev: true, ...overrides };
}

/** Load a JSON rule file into a RuleAuthorizer. Throws with the file name on a bad file. */
export function loadRuleAuthorizer(filePath: string): RuleAuthorizer {
  let policy: unknown;
  try {
    policy = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`Cannot read rule file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return new RuleAuthorizer(policy);
  } catch (err) {
    throw new Error(`Bad rule file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Broker security from the config file's `security` section. Undefined when disabled. Real CA and
 * IAM adapters are code, so with `enabled` but not `insecureDev` they must be passed to
 * `startBroker({ security })` from your own program. `security.rulesFile` is resolved against
 * `configPath`'s folder (or the working directory without one).
 */
export function brokerSecurityFromConfig(config: SecurityConfig | undefined, configPath?: string | null): BrokerSecurityOptions | undefined {
  if (!config?.enabled) return undefined;
  const rulesFile = config.rulesFile ? resolve(configPath ? dirname(configPath) : process.cwd(), config.rulesFile) : undefined;
  const common: Partial<BrokerSecurityOptions> = {
    ...(config.requireTls !== undefined ? { requireTls: config.requireTls } : {}),
    ...(config.sessionTokenTtlSec !== undefined ? { sessionTokenTtlSec: config.sessionTokenTtlSec } : {}),
    ...(config.clockSkewSec !== undefined ? { clockSkewSec: config.clockSkewSec } : {}),
    ...(rulesFile ? { authorizer: loadRuleAuthorizer(rulesFile) } : {}),
  };
  if (config.insecureDev) return devBrokerSecurity(common);
  throw new Error(
    'security.enabled needs a CA adapter (identity) and an IAM adapter (authorizer), which are code: ' +
      'start the broker from your own program with startBroker({ security: { identity, authorizer, keys } }), ' +
      'or set security.insecureDev for development.',
  );
}

export async function resolveBrokerSecurity(options: BrokerSecurityOptions, warn: (message: string) => void): Promise<BrokerSecurity> {
  const keys = options.keys ?? new StaticKeyStore(await generateSigningKey());
  if (options.insecureDev) warn(INSECURE_DEV_WARNING);
  if (!options.keys) warn('session tokens are signed with a temporary key; pass security.keys to keep one across restarts');
  if (!options.authorizer) warn('no authorizer configured: every request is denied');
  const brokerId = options.brokerId ?? 'roboserver-broker';
  const sessionTokenTtlSec = options.sessionTokenTtlSec ?? DEFAULT_SESSION_TOKEN_TTL_SEC;
  return {
    identity: options.identity,
    authorizer: options.authorizer ?? new DenyAllAuthorizer(),
    keys,
    brokerId,
    requireTls: options.requireTls ?? false,
    sessionTokenTtlSec,
    clockSkewSec: options.clockSkewSec ?? DEFAULT_CLOCK_SKEW_SEC,
    registerTimeoutMs: options.registerTimeoutMs ?? DEFAULT_REGISTER_TIMEOUT_MS,
    insecureDev: options.insecureDev ?? false,
    tokenKeys: async () => (await keys.publicKeys()).map((k): TokenKey => ({ ...k })),
    tokens: new SessionTokenIssuer({ issuer: brokerId, keys, ttlSec: sessionTokenTtlSec }),
  };
}
