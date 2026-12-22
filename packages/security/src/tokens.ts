/**
 * Session tokens: the broker's signed statement "in session S, controller C (principal P) may do
 * these things to robot R, until time T". Issued by the broker when a session is admitted and
 * renewed while it stays allowed; verified by both endpoints; enforced by the robot.
 *
 * Format: a JWT (RFC 7519) with header `typ: "roboserver-session+jwt"`, signed with ES256 or Ed25519.
 */
import { DEFAULT_CLOCK_SKEW_SEC, DEFAULT_SESSION_TOKEN_TTL_SEC, ErrorCode, RoboServerError } from '@roboserver/protocol';
import { createLocalJWKSet, errors as joseErrors, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { GrantSet, type Grant } from './grants.js';
import type { Principal } from './identity.js';
import { SIGNING_ALGORITHMS, type KeyStore, type PublicJwk } from './keys.js';
import { Resource } from './permissions.js';

export const SESSION_TOKEN_TYPE = 'roboserver-session+jwt';
/** Version of the claims format. */
export const SESSION_TOKEN_VERSION = 1;

/** A grant in compact token form. */
export interface CompactGrant {
  p: string;
  r: string;
  c?: Record<string, unknown>;
}

export interface SessionTokenClaims extends JWTPayload {
  /** The broker that signed it. */
  iss: string;
  /** The controller endpoint the grants are for. */
  sub: string;
  /** The robot that enforces it: "robot:<id>". */
  aud: string;
  /** The session it is valid for. */
  sid: string;
  iat: number;
  exp: number;
  jti: string;
  ver: number;
  /** The controller's principal. */
  prn: string;
  org?: string;
  name?: string;
  grants: CompactGrant[];
}

export interface IssueSessionTokenInput {
  sessionId: string;
  robotId: string;
  controlId: string;
  principal: Pick<Principal, 'id' | 'org' | 'name'>;
  grants: readonly Grant[];
  /** Overrides the issuer's default lifetime. */
  ttlSec?: number;
}

export interface IssuedSessionToken {
  token: string;
  claims: SessionTokenClaims;
  /** ms since epoch. */
  expiresAt: number;
}

export class SessionTokenIssuer {
  private readonly issuer: string;
  private readonly keys: KeyStore;
  private readonly ttlSec: number;

  constructor(options: { issuer: string; keys: KeyStore; ttlSec?: number }) {
    this.issuer = options.issuer;
    this.keys = options.keys;
    this.ttlSec = options.ttlSec ?? DEFAULT_SESSION_TOKEN_TTL_SEC;
  }

  /** The public keys endpoints need to verify tokens. */
  publicKeys(): Promise<PublicJwk[]> {
    return this.keys.publicKeys();
  }

  async issue(input: IssueSessionTokenInput): Promise<IssuedSessionToken> {
    const key = await this.keys.signingKey();
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + (input.ttlSec ?? this.ttlSec);
    const claims: SessionTokenClaims = {
      iss: this.issuer,
      sub: input.controlId,
      aud: Resource.robot(input.robotId),
      sid: input.sessionId,
      iat,
      exp,
      jti: randomTokenId(),
      ver: SESSION_TOKEN_VERSION,
      prn: input.principal.id,
      ...(input.principal.org ? { org: input.principal.org } : {}),
      ...(input.principal.name ? { name: input.principal.name } : {}),
      grants: input.grants.map(toCompact),
    };
    const token = await new SignJWT(claims).setProtectedHeader({ alg: key.alg, kid: key.kid, typ: SESSION_TOKEN_TYPE }).sign(key.privateKey);
    return { token, claims, expiresAt: exp * 1000 };
  }
}

/** What the verifier must find in the token. Robots check robotId; both sides check sessionId. */
export interface SessionTokenExpectations {
  robotId?: string;
  sessionId?: string;
  controlId?: string;
}

export interface VerifiedSessionToken {
  claims: SessionTokenClaims;
  grants: GrantSet;
  sessionId: string;
  robotId: string;
  controlId: string;
  principal: { id: string; org?: string; name?: string };
  /** ms since epoch. */
  expiresAt: number;
}

export interface SessionTokenVerifierOptions {
  /** Public keys of the broker(s), e.g. from the registration result. A function to follow rotation. */
  keys: readonly PublicJwk[] | (() => readonly PublicJwk[]);
  /** Accept only tokens from this broker. */
  issuer?: string;
  clockSkewSec?: number;
  /** Clock override, for tests. */
  now?: () => number;
}

export class SessionTokenVerifier {
  constructor(private readonly options: SessionTokenVerifierOptions) {}

  /** Throws RoboServerError TOKEN_INVALID or TOKEN_EXPIRED. */
  async verify(token: string, expect: SessionTokenExpectations = {}): Promise<VerifiedSessionToken> {
    const keys = typeof this.options.keys === 'function' ? this.options.keys() : this.options.keys;
    let payload: JWTPayload;
    try {
      const result = await jwtVerify(token, createLocalJWKSet({ keys: keys.map((k) => ({ ...k })) }), {
        algorithms: [...SIGNING_ALGORITHMS], // Pinned: the token header cannot pick another algorithm.
        typ: SESSION_TOKEN_TYPE,
        ...(this.options.issuer ? { issuer: this.options.issuer } : {}),
        ...(expect.robotId ? { audience: Resource.robot(expect.robotId) } : {}),
        ...(expect.controlId ? { subject: expect.controlId } : {}),
        clockTolerance: this.options.clockSkewSec ?? DEFAULT_CLOCK_SKEW_SEC,
        ...(this.options.now ? { currentDate: new Date(this.options.now()) } : {}),
        requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat', 'sid', 'prn', 'ver', 'grants'],
      });
      payload = result.payload;
    } catch (err) {
      if (err instanceof joseErrors.JWTExpired) throw new RoboServerError(ErrorCode.TokenExpired, 'Session token has expired');
      throw new RoboServerError(ErrorCode.TokenInvalid, `Session token rejected: ${(err as Error).message}`);
    }

    const claims = payload as SessionTokenClaims;
    if (claims.ver !== SESSION_TOKEN_VERSION) throw new RoboServerError(ErrorCode.TokenInvalid, `Unsupported session token version ${String(claims.ver)}`);
    if (typeof claims.aud !== 'string' || !claims.aud.startsWith('robot:')) throw new RoboServerError(ErrorCode.TokenInvalid, 'Session token audience is not a robot');
    if (expect.sessionId && claims.sid !== expect.sessionId) throw new RoboServerError(ErrorCode.TokenInvalid, 'Session token is for another session');
    if (!Array.isArray(claims.grants)) throw new RoboServerError(ErrorCode.TokenInvalid, 'Session token grants are malformed');

    return {
      claims,
      grants: new GrantSet(claims.grants.filter(isCompactGrant).map(fromCompact)),
      sessionId: claims.sid,
      robotId: claims.aud.slice('robot:'.length),
      controlId: claims.sub,
      principal: { id: claims.prn, ...(claims.org ? { org: claims.org } : {}), ...(claims.name ? { name: claims.name } : {}) },
      expiresAt: claims.exp * 1000,
    };
  }
}

function toCompact(g: Grant): CompactGrant {
  return { p: g.permission, r: g.resource, ...(g.constraints ? { c: g.constraints } : {}) };
}

function fromCompact(g: CompactGrant): Grant {
  return { permission: g.p, resource: g.r, ...(g.c ? { constraints: g.c } : {}) };
}

function isCompactGrant(value: unknown): value is CompactGrant {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.p === 'string' && typeof v.r === 'string' && (v.c === undefined || (typeof v.c === 'object' && v.c !== null));
}

function randomTokenId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
