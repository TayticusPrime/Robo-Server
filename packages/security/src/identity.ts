/**
 * Identity (authentication): who is connecting. The package defines the contracts; adapters for a
 * specific CA or identity provider implement them.
 *
 * Endpoint side: a CredentialSource produces a credential for the broker's challenge, e.g. a
 * certificate chain plus a signature over the challenge nonce made with the endpoint's private key.
 *
 * Broker side: an IdentityVerifier checks the credential and returns the Principal it proves.
 */

import type { AuthChallenge, Credential } from '@roboserver/protocol';

/** Sent by the broker before registration; credentials that sign its nonce can't be replayed. */
export type { AuthChallenge, Credential };

export type PrincipalKind = 'user' | 'device' | 'service';

/** An authenticated identity. */
export interface Principal {
  /** Stable and unique within the issuer, e.g. "user:alice" or "robot:pi-07". */
  id: string;
  kind: PrincipalKind;
  /** Organization (isolation boundary). From the credential, e.g. a certificate's O= field. */
  org?: string;
  /** Display name, if the credential carries one. */
  name?: string;
  /** Whatever the IAM uses: roles, groups, labels. */
  attributes: Record<string, unknown>;
  /** Which authority vouched for it. */
  issuer: string;
  /** When the credential stops being valid (ms since epoch). The broker re-checks or disconnects then. */
  expiresAt?: number;
}

/** Context for a verification. */
export interface AuthContext {
  /** The challenge this credential must answer. */
  challenge: AuthChallenge;
  /** Remote address, for logs and adapter policy. */
  remote?: string;
  /** "robot" or "control": the role being registered. */
  role: 'robot' | 'control';
}

/** Endpoint side: produces credentials. Called at every (re)registration and refresh. */
export interface CredentialSource {
  getCredential(challenge: AuthChallenge): Promise<Credential>;
}

/** Broker side: verifies credentials. Throw (e.g. AuthError) to reject. */
export abstract class IdentityVerifier {
  /** Credential types this verifier accepts, e.g. ["x509-signature"]. */
  abstract readonly credentialTypes: readonly string[];
  abstract verify(credential: Credential, context: AuthContext): Promise<Principal>;
}

/** Chooses a verifier by credential type, so a broker can accept several kinds at once. */
export class CompositeIdentityVerifier extends IdentityVerifier {
  readonly credentialTypes: readonly string[];

  constructor(private readonly verifiers: readonly IdentityVerifier[]) {
    super();
    this.credentialTypes = [...new Set(verifiers.flatMap((v) => v.credentialTypes))];
  }

  verify(credential: Credential, context: AuthContext): Promise<Principal> {
    const verifier = this.verifiers.find((v) => v.credentialTypes.includes(credential.type));
    if (!verifier) return Promise.reject(new Error(`Unsupported credential type '${credential.type}'`));
    return verifier.verify(credential, context);
  }
}
