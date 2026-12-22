/**
 * INSECURE development providers: an identity verifier that believes whatever ID an endpoint
 * claims, and the matching credential source. They let the whole security flow (registration,
 * decisions, session tokens, enforcement) run without a CA or IAM. Never use them in production:
 * anyone can claim any identity.
 */
import { IdentityVerifier, type AuthContext, type Credential, type CredentialSource, type Principal, type PrincipalKind } from '../identity.js';

export const DEV_CREDENTIAL_TYPE = 'dev';

export const INSECURE_DEV_WARNING =
  'SECURITY: insecure development identity is enabled. Any endpoint can claim any identity. Do not use in production.';

export interface DevIdentity {
  /** Principal ID to claim, e.g. "user:alice" or "robot:pi-07". */
  id: string;
  kind?: PrincipalKind;
  org?: string;
  name?: string;
  attributes?: Record<string, unknown>;
}

/** Endpoint side: claims a fixed identity. */
export class DevCredentialSource implements CredentialSource {
  constructor(private readonly identity: DevIdentity) {}

  getCredential(): Promise<Credential> {
    return Promise.resolve({ type: DEV_CREDENTIAL_TYPE, ...this.identity });
  }
}

/** Broker side: accepts any `{ type: "dev", id }` credential without checking it. */
export class DevIdentityVerifier extends IdentityVerifier {
  readonly credentialTypes = [DEV_CREDENTIAL_TYPE] as const;

  verify(credential: Credential, context: AuthContext): Promise<Principal> {
    const { id, kind, org, name, attributes } = credential;
    if (typeof id !== 'string' || id.length === 0 || id.length > 256) {
      return Promise.reject(new Error('Dev credential needs an "id" string'));
    }
    const principal: Principal = {
      id,
      kind: kind === 'user' || kind === 'device' || kind === 'service' ? kind : context.role === 'robot' ? 'device' : 'user',
      attributes: typeof attributes === 'object' && attributes !== null ? { ...(attributes as Record<string, unknown>) } : {},
      issuer: 'dev (insecure)',
    };
    if (typeof org === 'string') principal.org = org;
    if (typeof name === 'string') principal.name = name;
    return Promise.resolve(principal);
  }
}

/** The `security` keys of a config file that matter to an endpoint. */
export interface EndpointSecurityConfig {
  enabled?: boolean;
  insecureDev?: boolean;
  requireTls?: boolean;
}

/**
 * Endpoint security from a config file's `security` section, for `new RobotNode({ security })` or
 * `new ControlNode({ security })`. Undefined when disabled. With `insecureDev`, claims `devIdentity`.
 * A real credential source (your CA adapter) is code, so `enabled` without `insecureDev` must be
 * wired up in your own program.
 */
export function endpointSecurityFromConfig(
  config: EndpointSecurityConfig | undefined,
  devIdentity: DevIdentity,
): { credentials: CredentialSource; requireTls: boolean } | undefined {
  if (!config?.enabled) return undefined;
  if (!config.insecureDev) {
    throw new Error(
      'security.enabled needs a credential source (your CA adapter), which is code: pass security: { credentials } ' +
        'to RobotNode/ControlNode from your own program, or set security.insecureDev for development.',
    );
  }
  return { credentials: new DevCredentialSource(devIdentity), requireTls: config.requireTls ?? false };
}
