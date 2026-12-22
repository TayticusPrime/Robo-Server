import {
  ErrorCode,
  RoboServerError,
  isValidEndpointId,
  type AuthRefreshParams,
  type CloseSessionParams,
  type Credential,
  type Grant,
  type RobotSessionsParams,
  type ConnectParams,
  type Meta,
  type RegisterParams,
  type SignalParams,
} from '@roboserver/protocol';

const MAX_NAME_LENGTH = 200;
const MAX_CAPABILITIES = 64;
const MAX_CAPABILITY_LENGTH = 64;
const MAX_REASON_LENGTH = 200;

function bad(message: string): RoboServerError {
  return new RoboServerError(ErrorCode.BadRequest, message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function paramsObject(params: unknown): Record<string, unknown> {
  if (params === undefined || params === null) return {};
  if (!isObject(params)) throw bad('params must be an object');
  return params;
}

function endpointId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isValidEndpointId(value)) {
    throw bad(`${field} must be 1-128 characters of letters, digits, '.', '_', ':' or '-'`);
  }
  return value;
}

function optionalMeta(value: unknown, field: string): Meta | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw bad(`${field} must be an object`);
  return value;
}

function sessionId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw bad('sessionId must be a non-empty string');
  }
  return value;
}

export function parseRegister(params: unknown): RegisterParams {
  const p = paramsObject(params);
  if (p.role !== 'robot' && p.role !== 'control') throw bad("role must be 'robot' or 'control'");

  const result: RegisterParams = { role: p.role };
  if (p.id !== undefined) result.id = endpointId(p.id, 'id');
  else if (p.role === 'robot') throw bad('robots must provide a stable id');

  if (p.name !== undefined) {
    if (typeof p.name !== 'string' || p.name.length === 0 || p.name.length > MAX_NAME_LENGTH) {
      throw bad(`name must be a string of 1-${MAX_NAME_LENGTH} characters`);
    }
    result.name = p.name;
  }

  if (p.capabilities !== undefined) {
    if (
      !Array.isArray(p.capabilities) ||
      p.capabilities.length > MAX_CAPABILITIES ||
      !p.capabilities.every((c) => typeof c === 'string' && c.length > 0 && c.length <= MAX_CAPABILITY_LENGTH)
    ) {
      throw bad(`capabilities must be an array of up to ${MAX_CAPABILITIES} non-empty strings`);
    }
    result.capabilities = [...new Set(p.capabilities as string[])];
  }

  const meta = optionalMeta(p.meta, 'meta');
  if (meta) result.meta = meta;
  if (p.credential !== undefined) result.credential = credential(p.credential);
  return result;
}

/** Shape only; what's inside belongs to the identity adapter for that type. */
function credential(value: unknown): Credential {
  if (!isObject(value) || typeof value.type !== 'string' || value.type.length === 0 || value.type.length > 64) {
    throw bad('credential must be an object with a "type" string');
  }
  return value as Credential;
}

export function parseAuthRefresh(params: unknown): AuthRefreshParams {
  const p = paramsObject(params);
  return { credential: credential(p.credential) };
}

export function parseConnect(params: unknown): ConnectParams {
  const p = paramsObject(params);
  const result: ConnectParams = { robotId: endpointId(p.robotId, 'robotId') };
  const meta = optionalMeta(p.meta, 'meta');
  if (meta) result.meta = meta;
  if (p.requested !== undefined) result.requested = grantList(p.requested, 'requested');
  return result;
}

const MAX_REQUESTED_GRANTS = 64;

function grantList(value: unknown, field: string): Grant[] {
  if (!Array.isArray(value) || value.length > MAX_REQUESTED_GRANTS) throw bad(`${field} must be an array of up to ${MAX_REQUESTED_GRANTS} grants`);
  return value.map((g, i) => {
    if (!isObject(g) || typeof g.permission !== 'string' || typeof g.resource !== 'string' || g.permission.length > 128 || g.resource.length > 512) {
      throw bad(`${field}[${i}] must be { permission, resource } strings`);
    }
    if (g.constraints !== undefined && !isObject(g.constraints)) throw bad(`${field}[${i}].constraints must be an object`);
    return { permission: g.permission, resource: g.resource, ...(g.constraints ? { constraints: g.constraints } : {}) };
  });
}

export function parseRobotSessions(params: unknown): RobotSessionsParams {
  const p = paramsObject(params);
  return { robotId: endpointId(p.robotId, 'robotId') };
}

export function parseSignal(params: unknown): SignalParams {
  const p = paramsObject(params);
  if (!('data' in p)) throw bad('data is required');
  return { sessionId: sessionId(p.sessionId), data: p.data };
}

export function parseCloseSession(params: unknown): CloseSessionParams {
  const p = paramsObject(params);
  const result: CloseSessionParams = { sessionId: sessionId(p.sessionId) };
  if (p.reason !== undefined) {
    if (typeof p.reason !== 'string' || p.reason.length > MAX_REASON_LENGTH) {
      throw bad(`reason must be a string of up to ${MAX_REASON_LENGTH} characters`);
    }
    result.reason = p.reason;
  }
  return result;
}
