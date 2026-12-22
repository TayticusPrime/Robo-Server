/**
 * Access (authorization): what a principal may do. The broker asks; an adapter for a specific IAM
 * answers. The package only fixes the question and answer formats.
 */
import type { Grant } from './grants.js';
import type { Principal } from './identity.js';
import { Permission, type PermissionName } from './permissions.js';

/** Facts about the resource the IAM may use, e.g. a robot's org and labels. */
export interface ResourceAttributes {
  org?: string;
  labels?: Record<string, string>;
  /** For robots: the principal the robot registered as. */
  owner?: string;
}

export interface AccessRequest {
  principal: Principal;
  permission: PermissionName;
  /** Resource name, see `Resource` in permissions.ts. */
  resource: string;
  resourceAttributes?: ResourceAttributes;
  context: {
    /** ms since epoch. */
    time: number;
    /** The role of the endpoint asking. */
    role: 'robot' | 'control';
    /** For robot.connect: the session-scope grants the controller asked for. */
    requested?: Grant[];
    remote?: string;
    /**
     * The principal and the resource belong to different organizations. The broker only allows
     * this if the decision explicitly says `crossOrg: true`.
     */
    crossOrg?: boolean;
  };
}

export interface Decision {
  allow: boolean;
  /** For robot.connect: the session-scope grants allowed (possibly fewer than requested). */
  grants?: Grant[];
  /** The broker may reuse this decision for this long. 0 or unset: don't cache. */
  cacheTtlMs?: number;
  /** For audit logs. Not sent to the requester. */
  reason?: string;
  /** Required (true) to allow access across organizations; see `AccessRequest.context.crossOrg`. */
  crossOrg?: boolean;
}

export abstract class Authorizer {
  abstract decide(request: AccessRequest): Promise<Decision>;

  /**
   * Many questions at once, e.g. filtering a robot list. Override for IAMs with a batch API: the
   * default asks one at a time.
   */
  decideMany(requests: readonly AccessRequest[]): Promise<Decision[]> {
    return Promise.all(requests.map((r) => this.decide(r)));
  }

  /** Optional: called with a listener the broker uses to re-check decisions when policy changes. */
  onPolicyChange?(listener: () => void): () => void;
}

/** Everything a controller can do with one robot, as grants. */
export function allSessionGrants(robotId: string): Grant[] {
  return [{ permission: '*', resource: `robot:${robotId}/*` }];
}

/** Allows everything. Used when security is disabled, and by the dev setup. */
export class AllowAllAuthorizer extends Authorizer {
  decide(request: AccessRequest): Promise<Decision> {
    if (request.permission !== Permission.RobotConnect) return Promise.resolve({ allow: true, crossOrg: true, reason: 'allow-all' });
    const robotId = request.resource.replace(/^robot:/, '');
    return Promise.resolve({ allow: true, crossOrg: true, grants: request.context.requested ?? allSessionGrants(robotId), reason: 'allow-all' });
  }
}

/** Denies everything. A safe default when security is enabled but no authorizer is configured. */
export class DenyAllAuthorizer extends Authorizer {
  decide(): Promise<Decision> {
    return Promise.resolve({ allow: false, reason: 'deny-all' });
  }
}
