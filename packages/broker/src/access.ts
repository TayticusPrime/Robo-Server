/**
 * Access checks for the broker: organization isolation, then the IAM adapter's decision, with a
 * short-lived decision cache so filtering discovery doesn't cost one IAM call per robot per event.
 */
import type { Grant } from '@roboserver/protocol';
import { isValidPermissionPattern, type AccessRequest, type Authorizer, type Decision, type Principal } from '@roboserver/security';

/** The endpoint a check is about (a robot), as far as access control is concerned. */
export interface AccessTarget {
  id: string;
  principal?: Principal;
}

export interface AccessResult {
  allowed: boolean;
  decision: Decision;
}

const MAX_GRANTS = 256;
const MAX_CACHE_ENTRIES = 50_000;

export class AccessControl {
  private readonly cache = new Map<string, { decision: Decision; expiresAt: number }>();

  constructor(private readonly authorizer: Authorizer) {
    authorizer.onPolicyChange?.(() => this.cache.clear());
  }

  /**
   * Are the principal and the target in different organizations? An identity without an org
   * counts as its own group: it only matches others without an org.
   */
  static crossOrg(principal: Principal, target?: Principal): boolean {
    return (principal.org ?? null) !== (target?.org ?? null);
  }

  /** One decision. Cached when the IAM allows it and the request carries no requested grants. */
  async check(
    principal: Principal,
    permission: string,
    resource: string,
    target: AccessTarget | undefined,
    context: Pick<AccessRequest['context'], 'role' | 'remote' | 'requested'>,
  ): Promise<AccessResult> {
    const request = this.request(principal, permission, resource, target, context);
    const key = context.requested ? undefined : cacheKey(principal.id, permission, resource);
    const decision = (key && this.cached(key)) || (await this.authorizer.decide(request));
    if (key) this.store(key, decision);
    return { allowed: allowedBy(decision, request), decision };
  }

  /** Which of the targets may the principal do `permission` on? One batch call for uncached ones. */
  async filter(
    principal: Principal,
    permission: string,
    targets: readonly AccessTarget[],
    resourceOf: (target: AccessTarget) => string,
    context: Pick<AccessRequest['context'], 'role' | 'remote'>,
  ): Promise<Set<string>> {
    const allowed = new Set<string>();
    const pending: { target: AccessTarget; request: AccessRequest; key: string }[] = [];
    for (const target of targets) {
      const request = this.request(principal, permission, resourceOf(target), target, context);
      const key = cacheKey(principal.id, permission, request.resource);
      const hit = this.cached(key);
      if (hit) {
        if (allowedBy(hit, request)) allowed.add(target.id);
      } else {
        pending.push({ target, request, key });
      }
    }
    if (pending.length > 0) {
      const decisions = await this.authorizer.decideMany(pending.map((p) => p.request));
      pending.forEach((p, i) => {
        const decision = decisions[i] ?? { allow: false };
        this.store(p.key, decision);
        if (allowedBy(decision, p.request)) allowed.add(p.target.id);
      });
    }
    return allowed;
  }

  /** Drop cached decisions for a principal, e.g. after its credential (and attributes) changed. */
  forget(principalId: string): void {
    const prefix = `${principalId}\n`;
    for (const key of this.cache.keys()) if (key.startsWith(prefix)) this.cache.delete(key);
  }

  /** Keep only well-formed grants from a decision. */
  static sanitizeGrants(grants: readonly Grant[] | undefined): Grant[] {
    if (!Array.isArray(grants)) return [];
    return grants
      .filter(
        (g) =>
          typeof g === 'object' &&
          g !== null &&
          isValidPermissionPattern(g.permission) &&
          typeof g.resource === 'string' &&
          g.resource.length > 0 &&
          g.resource.length <= 512 &&
          (g.constraints === undefined || (typeof g.constraints === 'object' && g.constraints !== null)),
      )
      .slice(0, MAX_GRANTS)
      .map((g) => ({ permission: g.permission, resource: g.resource, ...(g.constraints ? { constraints: { ...g.constraints } } : {}) }));
  }

  private request(
    principal: Principal,
    permission: string,
    resource: string,
    target: AccessTarget | undefined,
    context: Pick<AccessRequest['context'], 'role' | 'remote' | 'requested'>,
  ): AccessRequest {
    const labels = target?.principal?.attributes.labels;
    return {
      principal,
      permission,
      resource,
      ...(target
        ? {
            resourceAttributes: {
              ...(target.principal?.org !== undefined ? { org: target.principal.org } : {}),
              ...(target.principal ? { owner: target.principal.id } : {}),
              ...(isStringRecord(labels) ? { labels } : {}),
            },
          }
        : {}),
      context: { time: Date.now(), ...context, crossOrg: target ? AccessControl.crossOrg(principal, target.principal) : false },
    };
  }

  private cached(key: string): Decision | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt < Date.now()) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.decision;
  }

  private store(key: string, decision: Decision): void {
    if (!decision.cacheTtlMs || decision.cacheTtlMs <= 0) return;
    if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.clear();
    this.cache.set(key, { decision, expiresAt: Date.now() + decision.cacheTtlMs });
  }
}

/** Across organizations, the IAM must say so explicitly. */
function allowedBy(decision: Decision, request: AccessRequest): boolean {
  return decision.allow === true && (!request.context.crossOrg || decision.crossOrg === true);
}

function cacheKey(principalId: string, permission: string, resource: string): string {
  return `${principalId}\n${permission}\n${resource}`;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return typeof value === 'object' && value !== null && Object.values(value).every((v) => typeof v === 'string');
}
