/**
 * A generic, file-driven authorizer: an ordered list of allow and deny rules matched against the
 * principal, the permission and the resource. Not a specific IAM, just enough policy for small
 * deployments, tests and examples. Larger setups write an Authorizer adapter for their IAM instead.
 *
 * Plain logic with no Node imports, so it also loads in browsers; the broker reads the file.
 *
 *   {
 *     "cacheTtlMs": 30000,
 *     "rules": [
 *       { "effect": "allow", "subjects": { "kinds": ["device"] },
 *         "permissions": ["endpoint.register"], "resources": ["endpoint:{principal}"] },
 *       { "effect": "allow", "subjects": { "attributes": { "roles": "operator" } },
 *         "permissions": ["robot.discover", "robot.connect"], "resources": ["robot:*"] },
 *       { "effect": "allow", "subjects": { "attributes": { "roles": "viewer" } },
 *         "permissions": ["robot.discover", "robot.connect"], "resources": ["robot:*"],
 *         "grants": [{ "permission": "video.receive", "resource": "robot:{robot}/video:*" }] },
 *       { "effect": "deny", "subjects": { "ids": ["user:mallory"] }, "permissions": ["*"] }
 *     ]
 *   }
 *
 * Evaluation: a rule applies when its subject, permission, resource and resource-label conditions
 * all match. Any applying deny wins; otherwise any applying allow allows; otherwise denied. Rules
 * only apply across organizations when they say `"crossOrg": true`.
 */
import { coveredGrants, type Grant } from '../grants.js';
import type { Principal } from '../identity.js';
import { Authorizer, allSessionGrants, type AccessRequest, type Decision } from '../authorizer.js';
import { isValidPermissionPattern, matchPattern, Permission } from '../permissions.js';

export interface RuleSubjects {
  /** Principal ID patterns, e.g. "user:*". Any one must match. */
  ids?: string[];
  /** Principal kinds: "user", "device", "service". */
  kinds?: string[];
  /** Organization patterns. A principal without an org never matches. */
  orgs?: string[];
  /**
   * Attribute conditions, all of which must hold. A condition holds when the principal's attribute
   * (a string or a list of strings) contains a value matching the pattern, or one of the patterns.
   */
  attributes?: Record<string, string | string[]>;
}

export interface Rule {
  /** For logs and decision reasons. */
  id?: string;
  effect: 'allow' | 'deny';
  /** Who the rule is about. Omit for everyone. */
  subjects?: RuleSubjects;
  /**
   * The role of the endpoint asking: "robot" or "control". Omit for both. Use it on
   * `endpoint.register` rules, so e.g. people can only register as controllers.
   */
  roles?: ('robot' | 'control')[];
  /** Permission patterns, e.g. "robot.*". */
  permissions: string[];
  /**
   * Resource patterns. Omit for any. Placeholders: `{principal}` is the principal's ID, `{org}` its
   * organization.
   */
  resources?: string[];
  /** Conditions on the robot's labels (from its principal's `labels` attribute). All must match. */
  resourceLabels?: Record<string, string | string[]>;
  /** The rule also applies when the principal and the resource are in different organizations. */
  crossOrg?: boolean;
  /**
   * For `robot.connect` allow rules: the session rights given. `{robot}` is the robot's ID,
   * `{principal}` the principal's. Omit for every session right on the robot.
   */
  grants?: Grant[];
}

export interface RulePolicy {
  rules: Rule[];
  /** How long the broker may reuse decisions. Default 30 s; 0 disables caching. */
  cacheTtlMs?: number;
}

const DEFAULT_CACHE_TTL_MS = 30_000;
const MAX_RULES = 10_000;

export class RuleAuthorizer extends Authorizer {
  private policy: RulePolicy;
  private readonly listeners = new Set<() => void>();

  /** Throws `RulePolicyError` when the policy is malformed. */
  constructor(policy: unknown) {
    super();
    this.policy = parseRulePolicy(policy);
  }

  /** Replace the policy (e.g. after the file changed). The broker drops its cached decisions. */
  update(policy: unknown): void {
    this.policy = parseRulePolicy(policy);
    for (const listener of this.listeners) listener();
  }

  override onPolicyChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  decide(request: AccessRequest): Promise<Decision> {
    return Promise.resolve(this.evaluate(request));
  }

  private evaluate(request: AccessRequest): Decision {
    const cacheTtlMs = this.policy.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    const crossOrg = request.context.crossOrg === true;
    const applying = this.policy.rules.filter((rule) => (!crossOrg || rule.crossOrg === true) && applies(rule, request));
    const deny = applying.find((rule) => rule.effect === 'deny');
    if (deny) return { allow: false, cacheTtlMs, reason: `denied by ${ruleName(deny)}` };
    const allows = applying.filter((rule) => rule.effect === 'allow');
    if (allows.length === 0) return { allow: false, cacheTtlMs, reason: 'no rule allows' };

    const decision: Decision = { allow: true, cacheTtlMs, reason: `allowed by ${allows.map(ruleName).join(', ')}` };
    if (crossOrg) decision.crossOrg = true;
    if (request.permission === Permission.RobotConnect) {
      const robotId = request.resource.replace(/^robot:/, '');
      const allowed = allows.flatMap((rule) =>
        rule.grants ? rule.grants.map((g) => fillGrant(g, robotId, request.principal)) : allSessionGrants(robotId),
      );
      decision.grants = request.context.requested ? coveredGrants(request.context.requested, allowed) : allowed;
    }
    return decision;
  }
}

/** A malformed rule policy; `path` points at the offending part. */
export class RulePolicyError extends Error {
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(`${path}: ${message}`);
    this.name = 'RulePolicyError';
  }
}

/** Check a policy's shape. Returns a copy. */
export function parseRulePolicy(value: unknown): RulePolicy {
  if (!isRecord(value)) throw new RulePolicyError('must be an object with a "rules" list', 'policy');
  const { rules, cacheTtlMs } = value;
  if (!Array.isArray(rules)) throw new RulePolicyError('must be a list', 'rules');
  if (rules.length > MAX_RULES) throw new RulePolicyError(`at most ${MAX_RULES} rules`, 'rules');
  if (cacheTtlMs !== undefined && (typeof cacheTtlMs !== 'number' || !Number.isFinite(cacheTtlMs) || cacheTtlMs < 0)) {
    throw new RulePolicyError('must be a number of milliseconds, 0 or more', 'cacheTtlMs');
  }
  return {
    rules: rules.map((rule, i) => parseRule(rule, `rules[${i}]`)),
    ...(cacheTtlMs !== undefined ? { cacheTtlMs } : {}),
  };
}

function parseRule(value: unknown, path: string): Rule {
  if (!isRecord(value)) throw new RulePolicyError('must be an object', path);
  const known = ['id', 'effect', 'subjects', 'roles', 'permissions', 'resources', 'resourceLabels', 'crossOrg', 'grants', 'description'];
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) throw new RulePolicyError(`unknown key "${key}"`, path);
  }
  const { id, effect, subjects, roles, permissions, resources, resourceLabels, crossOrg, grants } = value;
  if (effect !== 'allow' && effect !== 'deny') throw new RulePolicyError('"effect" must be "allow" or "deny"', path);
  if (id !== undefined && typeof id !== 'string') throw new RulePolicyError('"id" must be a string', path);
  if (crossOrg !== undefined && typeof crossOrg !== 'boolean') throw new RulePolicyError('"crossOrg" must be true or false', path);
  const rule: Rule = {
    effect,
    permissions: stringList(permissions, `${path}.permissions`, true),
  };
  for (const p of rule.permissions) {
    if (!isValidPermissionPattern(p)) throw new RulePolicyError(`"${p}" is not a permission name or pattern`, `${path}.permissions`);
  }
  if (id !== undefined) rule.id = id;
  if (subjects !== undefined) rule.subjects = parseSubjects(subjects, `${path}.subjects`);
  if (roles !== undefined) {
    const list = stringList(roles, `${path}.roles`, true);
    for (const r of list) if (r !== 'robot' && r !== 'control') throw new RulePolicyError(`"${r}" is not a role ("robot" or "control")`, `${path}.roles`);
    rule.roles = list as ('robot' | 'control')[];
  }
  if (resources !== undefined) rule.resources = stringList(resources, `${path}.resources`, true);
  if (resourceLabels !== undefined) rule.resourceLabels = conditions(resourceLabels, `${path}.resourceLabels`);
  if (crossOrg !== undefined) rule.crossOrg = crossOrg;
  if (grants !== undefined) {
    if (effect !== 'allow') throw new RulePolicyError('"grants" only belongs in allow rules', path);
    if (!Array.isArray(grants)) throw new RulePolicyError('must be a list', `${path}.grants`);
    rule.grants = grants.map((g, i) => parseGrant(g, `${path}.grants[${i}]`));
  }
  return rule;
}

function parseSubjects(value: unknown, path: string): RuleSubjects {
  if (!isRecord(value)) throw new RulePolicyError('must be an object', path);
  const subjects: RuleSubjects = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === 'ids' || key === 'kinds' || key === 'orgs') subjects[key] = stringList(v, `${path}.${key}`, true);
    else if (key === 'attributes') subjects.attributes = conditions(v, `${path}.attributes`);
    else throw new RulePolicyError(`unknown key "${key}"`, path);
  }
  return subjects;
}

function parseGrant(value: unknown, path: string): Grant {
  if (!isRecord(value)) throw new RulePolicyError('must be an object', path);
  const { permission, resource, constraints } = value;
  if (!isValidPermissionPattern(permission)) throw new RulePolicyError('"permission" must be a permission name or pattern', path);
  if (typeof resource !== 'string' || resource.length === 0) throw new RulePolicyError('"resource" must be a string', path);
  if (constraints !== undefined && !isRecord(constraints)) throw new RulePolicyError('"constraints" must be an object', path);
  return { permission, resource, ...(constraints ? { constraints: { ...constraints } } : {}) };
}

function conditions(value: unknown, path: string): Record<string, string | string[]> {
  if (!isRecord(value)) throw new RulePolicyError('must be an object', path);
  const result: Record<string, string | string[]> = {};
  for (const [key, v] of Object.entries(value)) {
    result[key] = typeof v === 'string' ? v : stringList(v, `${path}.${key}`, true);
  }
  return result;
}

function stringList(value: unknown, path: string, nonEmpty: boolean): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.length === 0)) {
    throw new RulePolicyError('must be a list of non-empty strings', path);
  }
  if (nonEmpty && value.length === 0) throw new RulePolicyError('must not be empty', path);
  return [...(value as string[])];
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

function applies(rule: Rule, request: AccessRequest): boolean {
  const { principal } = request;
  if (rule.subjects && !subjectMatches(rule.subjects, principal)) return false;
  if (rule.roles && !rule.roles.includes(request.context.role)) return false;
  if (!rule.permissions.some((p) => matchPattern(p, request.permission))) return false;
  if (rule.resources && !rule.resources.some((r) => matchPattern(fill(r, principal), request.resource))) return false;
  if (rule.resourceLabels && !holds(rule.resourceLabels, request.resourceAttributes?.labels ?? {})) return false;
  return true;
}

function subjectMatches(subjects: RuleSubjects, principal: Principal): boolean {
  if (subjects.ids && !subjects.ids.some((p) => matchPattern(p, principal.id))) return false;
  if (subjects.kinds && !subjects.kinds.includes(principal.kind)) return false;
  if (subjects.orgs && (principal.org === undefined || !subjects.orgs.some((p) => matchPattern(p, principal.org!)))) return false;
  if (subjects.attributes && !holds(subjects.attributes, principal.attributes)) return false;
  return true;
}

/** Every condition holds: the attribute (string or string list) has a value matching a pattern. */
function holds(conditions: Record<string, string | string[]>, attributes: Record<string, unknown>): boolean {
  return Object.entries(conditions).every(([key, wanted]) => {
    const raw = attributes[key];
    const values = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
    const patterns = typeof wanted === 'string' ? [wanted] : wanted;
    return values.some((v) => patterns.some((p) => matchPattern(p, v)));
  });
}

/** Placeholders in resource patterns. A missing org fills in a value no resource has. */
function fill(pattern: string, principal: Principal, robotId?: string): string {
  let out = pattern.replaceAll('{principal}', principal.id).replaceAll('{org}', principal.org ?? '\u0000');
  if (robotId !== undefined) out = out.replaceAll('{robot}', robotId);
  return out;
}

function fillGrant(grant: Grant, robotId: string, principal: Principal): Grant {
  return { ...grant, resource: fill(grant.resource, principal, robotId) };
}

function ruleName(rule: Rule): string {
  return rule.id ?? `${rule.effect} ${rule.permissions.join('|')}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
