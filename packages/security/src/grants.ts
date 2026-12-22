import type { Grant } from '@roboserver/protocol';
import { isValidPermissionPattern, matchPattern, type PermissionName } from './permissions.js';

/**
 * One allowed permission on a resource pattern, e.g. `video.receive` on `robot:pi-1/video:*` or
 * `data.write` on `robot:pi-1/data:drive/*`. Constraints narrow it; an endpoint that doesn't
 * understand a constraint ignores the whole grant, so unknown conditions never widen access.
 */
export type { Grant };

/**
 * The grants in `wanted` that `allowed` covers: used to narrow rights (a controller's request, a
 * robot's `acceptSession`, a renewal). A wanted grant is covered when an allowed grant's patterns
 * match its permission and resource as text. "*" in the allowed pattern stands for anything,
 * including a "*" in the wanted one, so a covered pattern never reaches beyond the allowed one.
 * Constraints of the covering grant replace any wanted ones.
 */
export function coveredGrants(wanted: readonly Grant[], allowed: readonly Grant[]): Grant[] {
  const result: Grant[] = [];
  for (const want of wanted) {
    const cover = allowed.find((g) => matchPattern(g.permission, want.permission) && matchPattern(g.resource, want.resource));
    if (!cover) continue;
    const constraints = cover.constraints ?? want.constraints;
    result.push({ permission: want.permission, resource: want.resource, ...(constraints ? { constraints: { ...constraints } } : {}) });
  }
  return result;
}

/** Constraint names this version of the library understands. None yet. */
const KNOWN_CONSTRAINTS = new Set<string>();

/**
 * A set of grants, answering "is this allowed?". Default deny: allowed only if some grant matches
 * both the permission and the resource.
 */
export class GrantSet {
  readonly grants: readonly Grant[];
  private readonly usable: readonly Grant[];

  constructor(grants: readonly Grant[]) {
    this.grants = grants.map((g) => ({ ...g }));
    this.usable = this.grants.filter(
      (g) =>
        isValidPermissionPattern(g.permission) &&
        typeof g.resource === 'string' &&
        Object.keys(g.constraints ?? {}).every((k) => KNOWN_CONSTRAINTS.has(k)),
    );
  }

  /** Everything allowed (used when security is disabled). */
  static all(): GrantSet {
    return new GrantSet([{ permission: '*', resource: '*' }]);
  }

  static none(): GrantSet {
    return new GrantSet([]);
  }

  allows(permission: PermissionName, resource: string): boolean {
    return this.usable.some((g) => matchPattern(g.permission, permission) && matchPattern(g.resource, resource));
  }

  /** Only the grants `keep` accepts. For local narrowing, e.g. by the robot's own policy. */
  filter(keep: (grant: Grant) => boolean): GrantSet {
    return new GrantSet(this.grants.filter(keep));
  }

  get isEmpty(): boolean {
    return this.usable.length === 0;
  }
}
