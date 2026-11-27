/**
 * 纯本地 JWT 解码工具（不验签，仅用于观测展示 claims 与过期倒计时）
 * 可供连接器测试台与测试智能体复用。
 */

export interface DecodedJwtClaims {
  sub: string | null;
  identity: string | null;
  entry: string | null;
  app_id: string | null;
  domain_id: string | null;
  client_id: string | null;
  aud: string | string[] | null;
  scope: string | null;
  iss: string | null;
  jti: string | null;
  iat: number | null;
  exp: number | null;
}

export interface DecodedJwtResult {
  valid: boolean;
  error: string | null;
  header: Record<string, unknown> | null;
  payload: Record<string, unknown> | null;
  claims: DecodedJwtClaims | null;
  issuedAt: string | null;
  expiresAt: string | null;
  expiresAtMs: number | null;
  remainingSeconds: number | null;
  isExpired: boolean | null;
}

function decodeBase64UrlSegment(segment: string): string {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLength);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function asNullableString(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asNullableAud(value: unknown): string | string[] | null {
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  if (Array.isArray(value)) {
    const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
    return items.length > 0 ? items : null;
  }
  return null;
}

export function decodeJwt(token: string, now: () => number = () => Date.now()): DecodedJwtResult {
  if (!token || typeof token !== 'string') {
    return {
      valid: false,
      error: 'Token is empty',
      header: null,
      payload: null,
      claims: null,
      issuedAt: null,
      expiresAt: null,
      expiresAtMs: null,
      remainingSeconds: null,
      isExpired: null,
    };
  }

  const parts = token.trim().split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1]) {
    return {
      valid: false,
      error: 'Token is not a valid 3-segment JWT',
      header: null,
      payload: null,
      claims: null,
      issuedAt: null,
      expiresAt: null,
      expiresAtMs: null,
      remainingSeconds: null,
      isExpired: null,
    };
  }

  try {
    const header = JSON.parse(decodeBase64UrlSegment(parts[0])) as Record<string, unknown>;
    const payload = JSON.parse(decodeBase64UrlSegment(parts[1])) as Record<string, unknown>;

    if (!header || typeof header !== 'object' || Array.isArray(header)) {
      throw new Error('JWT header must be a JSON object');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('JWT payload must be a JSON object');
    }

    const iat = asNullableNumber(payload.iat);
    const exp = asNullableNumber(payload.exp);
    const expiresAtMs = exp !== null ? exp * 1000 : null;
    const remainingSeconds =
      expiresAtMs !== null ? Math.floor((expiresAtMs - now()) / 1000) : null;
    const isExpired = remainingSeconds !== null ? remainingSeconds <= 0 : null;

    const claims: DecodedJwtClaims = {
      sub: asNullableString(payload.sub),
      identity: asNullableString(payload.identity),
      entry: asNullableString(payload.entry),
      app_id: asNullableString(payload.app_id),
      domain_id: asNullableString(payload.domain_id),
      client_id: asNullableString(payload.client_id),
      aud: asNullableAud(payload.aud),
      scope: asNullableString(payload.scope),
      iss: asNullableString(payload.iss),
      jti: asNullableString(payload.jti),
      iat,
      exp,
    };

    return {
      valid: true,
      error: null,
      header,
      payload,
      claims,
      issuedAt: iat !== null ? new Date(iat * 1000).toISOString() : null,
      expiresAt: expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : null,
      expiresAtMs,
      remainingSeconds,
      isExpired,
    };
  } catch (error) {
    return {
      valid: false,
      error: error instanceof Error ? error.message : 'Failed to decode JWT',
      header: null,
      payload: null,
      claims: null,
      issuedAt: null,
      expiresAt: null,
      expiresAtMs: null,
      remainingSeconds: null,
      isExpired: null,
    };
  }
}
