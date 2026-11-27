import type { ProfileConfig } from '../config/types.js';
import type { ObservabilityBus } from '../observability/bus.js';
import { decodeJwt, type DecodedJwtResult } from './jwt.js';

export const APP_TOKEN_EARLY_REFRESH_MS = 60_000;
export const DEFAULT_APP_TOKEN_TTL_SECONDS = 7200;

export interface AppTokenResult {
  accessToken: string;
  tokenType: string;
  expiresIn: number;
  issuedAtMs: number;
  expiresAtMs: number;
  tokenEndpoint: string;
  resource: string;
  cached: boolean;
  decoded: DecodedJwtResult;
}

export interface AppTokenCacheSnapshot {
  cached: boolean;
  tokenEndpoint: string | null;
  resource: string | null;
  issuedAt: string | null;
  expiresAt: string | null;
  expiresAtMs: number | null;
  remainingSeconds: number | null;
  isExpired: boolean | null;
  tokenPreview: string | null;
  decoded: DecodedJwtResult | null;
}

interface CachedAppTokenEntry {
  cacheKey: string;
  appid: string;
  resource: string;
  tokenEndpoint: string;
  accessToken: string;
  tokenType: string;
  expiresIn: number;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface AppTokenManagerOptions {
  observability: ObservabilityBus;
  now?: () => number;
  earlyRefreshMs?: number;
}

export class AppTokenError extends Error {
  readonly statusCode: number | null;
  readonly rawBody: unknown;

  constructor(message: string, statusCode: number | null = null, rawBody: unknown = null) {
    super(message);
    this.name = 'AppTokenError';
    this.statusCode = statusCode;
    this.rawBody = rawBody;
  }
}

/**
 * 助理应用身份令牌管理器（OAuth 2.1 client_credentials）
 * 按配置解析 token_endpoint，凭当前助理 appid/appsecret 携带与 MCP 地址一致的 resource 换取令牌，
 * 并在内存中按 expires_in 提前 60 秒自动续取。
 */
export class AppTokenManager {
  private readonly observability: ObservabilityBus;
  private readonly now: () => number;
  private readonly earlyRefreshMs: number;
  private readonly cache = new Map<string, CachedAppTokenEntry>();
  private readonly inFlight = new Map<string, Promise<AppTokenResult>>();
  private readonly discoveredTokenEndpointByIssuer = new Map<string, string>();

  constructor(options: AppTokenManagerOptions) {
    this.observability = options.observability;
    this.now = options.now ?? (() => Date.now());
    this.earlyRefreshMs = options.earlyRefreshMs ?? APP_TOKEN_EARLY_REFRESH_MS;
  }

  async getToken(profile: ProfileConfig, correlationId?: string): Promise<AppTokenResult> {
    const appid = profile.assistant.appid.trim();
    const appsecret = profile.assistant.appsecret.trim();
    const resource = profile.endpoints.mcpEndpoint.trim();

    if (!appid || !appsecret) {
      throw new AppTokenError('Assistant appid/appsecret is required to acquire app identity token');
    }
    if (!resource) {
      throw new AppTokenError('MCP endpoint is required as OAuth resource for app identity token');
    }

    const tokenEndpoint = await this.resolveTokenEndpoint(profile);
    const cacheKey = buildCacheKey(tokenEndpoint, appid, appsecret, resource);

    const cached = this.cache.get(cacheKey);
    if (cached && this.now() < cached.expiresAtMs - this.earlyRefreshMs) {
      const decoded = decodeJwt(cached.accessToken, this.now);
      const remainingSeconds = Math.floor((cached.expiresAtMs - this.now()) / 1000);
      this.observability.record({
        type: 'token',
        summary: `命中应用身份令牌缓存（appid=${appid}，剩余 ${remainingSeconds}s）`,
        correlationId,
        payload: {
          source: 'app_client_credentials',
          cached: true,
          appid,
          tokenEndpoint,
          resource,
          expiresAt: new Date(cached.expiresAtMs).toISOString(),
          remainingSeconds,
          tokenPreview: maskTokenPreview(cached.accessToken),
          decoded,
        },
      });

      return {
        accessToken: cached.accessToken,
        tokenType: cached.tokenType,
        expiresIn: cached.expiresIn,
        issuedAtMs: cached.issuedAtMs,
        expiresAtMs: cached.expiresAtMs,
        tokenEndpoint,
        resource,
        cached: true,
        decoded,
      };
    }

    const existingPromise = this.inFlight.get(cacheKey);
    if (existingPromise) {
      return existingPromise;
    }

    const fetchPromise = this.fetchAndCacheToken({
      cacheKey,
      tokenEndpoint,
      appid,
      appsecret,
      resource,
      correlationId,
    }).finally(() => {
      this.inFlight.delete(cacheKey);
    });

    this.inFlight.set(cacheKey, fetchPromise);
    return fetchPromise;
  }

  invalidate(profile?: ProfileConfig): number {
    if (!profile) {
      const count = this.cache.size;
      this.cache.clear();
      return count;
    }
    const appid = profile.assistant.appid.trim();
    const resource = profile.endpoints.mcpEndpoint.trim();
    let removed = 0;
    for (const [key, entry] of this.cache.entries()) {
      if (entry.appid === appid && (!resource || entry.resource === resource)) {
        this.cache.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  getCacheSnapshot(profile: ProfileConfig): AppTokenCacheSnapshot {
    const appid = profile.assistant.appid.trim();
    const resource = profile.endpoints.mcpEndpoint.trim();
    let matched: CachedAppTokenEntry | null = null;

    for (const entry of this.cache.values()) {
      if (entry.appid === appid && entry.resource === resource) {
        matched = entry;
        break;
      }
    }

    if (!matched) {
      return {
        cached: false,
        tokenEndpoint: null,
        resource: resource || null,
        issuedAt: null,
        expiresAt: null,
        expiresAtMs: null,
        remainingSeconds: null,
        isExpired: null,
        tokenPreview: null,
        decoded: null,
      };
    }

    const remainingSeconds = Math.floor((matched.expiresAtMs - this.now()) / 1000);
    return {
      cached: true,
      tokenEndpoint: matched.tokenEndpoint,
      resource: matched.resource,
      issuedAt: new Date(matched.issuedAtMs).toISOString(),
      expiresAt: new Date(matched.expiresAtMs).toISOString(),
      expiresAtMs: matched.expiresAtMs,
      remainingSeconds,
      isExpired: remainingSeconds <= 0,
      tokenPreview: maskTokenPreview(matched.accessToken),
      decoded: decodeJwt(matched.accessToken, this.now),
    };
  }

  private async resolveTokenEndpoint(profile: ProfileConfig): Promise<string> {
    const override = profile.endpoints.tokenEndpoint.trim();
    if (override) {
      return override;
    }

    const issuer = profile.endpoints.oauthIssuer.trim().replace(/\/+$/, '');
    if (!issuer) {
      throw new AppTokenError(
        'OAuth token_endpoint or oauthIssuer is not configured for client_credentials grant',
      );
    }

    const cachedEndpoint = this.discoveredTokenEndpointByIssuer.get(issuer);
    if (cachedEndpoint) {
      return cachedEndpoint;
    }

    // 优先通过 .well-known 发现 token_endpoint，失败时回退 <issuer>/oauth2/token
    const wellKnownUrl = `${issuer}/.well-known/oauth-authorization-server`;
    try {
      const response = await fetch(wellKnownUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (response.ok) {
        const body = (await response.json()) as { token_endpoint?: unknown };
        if (typeof body.token_endpoint === 'string' && body.token_endpoint.trim()) {
          const discovered = body.token_endpoint.trim();
          this.discoveredTokenEndpointByIssuer.set(issuer, discovered);
          return discovered;
        }
      }
    } catch {
      // 发现失败时平滑回退默认路径
    }

    const fallback = `${issuer}/oauth2/token`;
    this.discoveredTokenEndpointByIssuer.set(issuer, fallback);
    return fallback;
  }

  private async fetchAndCacheToken(params: {
    cacheKey: string;
    tokenEndpoint: string;
    appid: string;
    appsecret: string;
    resource: string;
    correlationId?: string;
  }): Promise<AppTokenResult> {
    const startedAt = this.now();
    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: params.appid,
      client_secret: params.appsecret,
      resource: params.resource,
    });

    let response: Response;
    try {
      response = await fetch(params.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.observability.record({
        type: 'token',
        summary: `换取应用身份令牌失败（网络异常）：${message}`,
        correlationId: params.correlationId,
        payload: {
          source: 'app_client_credentials',
          ok: false,
          appid: params.appid,
          tokenEndpoint: params.tokenEndpoint,
          resource: params.resource,
          error: message,
          durationMs: Math.max(0, this.now() - startedAt),
        },
      });
      throw new AppTokenError(`Failed to request app identity token: ${message}`);
    }

    const rawText = await response.text();
    const parsedBody = tryParseJson(rawText);
    const durationMs = Math.max(0, this.now() - startedAt);

    if (!response.ok || !parsedBody || typeof parsedBody !== 'object') {
      const errObj =
        parsedBody && typeof parsedBody === 'object'
          ? (parsedBody as { error?: unknown; error_description?: unknown })
          : null;
      const errDesc =
        (typeof errObj?.error_description === 'string' && errObj.error_description) ||
        (typeof errObj?.error === 'string' && errObj.error) ||
        `HTTP ${response.status}`;

      this.observability.record({
        type: 'token',
        summary: `换取应用身份令牌失败（HTTP ${response.status}）：${errDesc}`,
        correlationId: params.correlationId,
        payload: {
          source: 'app_client_credentials',
          ok: false,
          appid: params.appid,
          tokenEndpoint: params.tokenEndpoint,
          resource: params.resource,
          httpStatus: response.status,
          error: errDesc,
          responseBody: parsedBody,
          durationMs,
        },
      });
      throw new AppTokenError(
        `OAuth client_credentials returned HTTP ${response.status}: ${errDesc}`,
        response.status,
        parsedBody,
      );
    }

    const tokenData = parsedBody as {
      access_token?: unknown;
      token_type?: unknown;
      expires_in?: unknown;
    };

    const accessToken =
      typeof tokenData.access_token === 'string' ? tokenData.access_token.trim() : '';
    if (!accessToken) {
      throw new AppTokenError(
        'OAuth client_credentials response missing access_token',
        response.status,
        parsedBody,
      );
    }

    const issuedAtMs = this.now();
    const decoded = decodeJwt(accessToken, this.now);
    const rawExpiresIn = Number(tokenData.expires_in);
    let expiresIn: number;
    let expiresAtMs: number;

    if (Number.isFinite(rawExpiresIn) && rawExpiresIn > 0) {
      expiresIn = rawExpiresIn;
      expiresAtMs = issuedAtMs + expiresIn * 1000;
    } else if (decoded.valid && decoded.expiresAtMs !== null) {
      expiresAtMs = decoded.expiresAtMs;
      expiresIn = Math.max(1, Math.floor((expiresAtMs - issuedAtMs) / 1000));
    } else {
      expiresIn = DEFAULT_APP_TOKEN_TTL_SECONDS;
      expiresAtMs = issuedAtMs + expiresIn * 1000;
    }

    const tokenType =
      typeof tokenData.token_type === 'string' && tokenData.token_type.trim()
        ? tokenData.token_type.trim()
        : 'Bearer';

    const entry: CachedAppTokenEntry = {
      cacheKey: params.cacheKey,
      appid: params.appid,
      resource: params.resource,
      tokenEndpoint: params.tokenEndpoint,
      accessToken,
      tokenType,
      expiresIn,
      issuedAtMs,
      expiresAtMs,
    };
    this.cache.set(params.cacheKey, entry);

    this.observability.record({
      type: 'token',
      summary: `已换取并缓存应用身份令牌（appid=${params.appid}，有效期 ${expiresIn}s，提前 ${Math.floor(this.earlyRefreshMs / 1000)}s 续取）`,
      correlationId: params.correlationId,
      payload: {
        source: 'app_client_credentials',
        ok: true,
        cached: false,
        appid: params.appid,
        tokenEndpoint: params.tokenEndpoint,
        resource: params.resource,
        tokenType,
        expiresIn,
        expiresAt: new Date(expiresAtMs).toISOString(),
        durationMs,
        tokenPreview: maskTokenPreview(accessToken),
        decoded,
      },
    });

    return {
      accessToken,
      tokenType,
      expiresIn,
      issuedAtMs,
      expiresAtMs,
      tokenEndpoint: params.tokenEndpoint,
      resource: params.resource,
      cached: false,
      decoded,
    };
  }
}

function buildCacheKey(
  tokenEndpoint: string,
  appid: string,
  appsecret: string,
  resource: string,
): string {
  return `${tokenEndpoint}|${appid}|${appsecret}|${resource}`;
}

function tryParseJson(rawText: string): unknown {
  if (!rawText) return null;
  try {
    return JSON.parse(rawText);
  } catch {
    return rawText;
  }
}

function maskTokenPreview(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length <= 16) return `${trimmed.slice(0, 4)}***`;
  return `${trimmed.slice(0, 10)}...${trimmed.slice(-6)}`;
}
