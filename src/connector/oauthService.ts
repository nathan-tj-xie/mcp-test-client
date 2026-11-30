import crypto from 'node:crypto';
import { decodeJwt } from '../auth/jwt.js';
import type { ConfigStore } from '../config/store.js';
import type {
  ConnectorTokenState,
  ProfileConfig,
  TokenAuthMethod,
} from '../config/types.js';
import type { ObservabilityBus } from '../observability/bus.js';
import { HttpError } from '../server/httpUtils.js';
import { renderCallbackResultHtml } from './callbackPage.js';
import type {
  CallbackHandleResult,
  ConnectorStatusSnapshot,
  ConnectorTokenStatusView,
  DiscoveryResult,
  EnsureValidTokenResult,
  OAuthAuthorizationServerMetadata,
  OAuthHttpExchangeRecord,
  RefreshTokenResult,
  ResolvedEndpoint,
  ResolvedOAuthEndpoints,
  StartAuthorizationResult,
  TokenOperationResult,
  TokenTypeHint,
} from './types.js';

export const AUTO_REFRESH_THRESHOLD_MS = 60_000;
export const AUTH_TRANSACTION_TTL_MS = 15 * 60 * 1000;

interface CachedDiscoveryEntry {
  issuer: string;
  metadata: OAuthAuthorizationServerMetadata;
  fetchedAt: string;
}

interface PendingAuthTransaction {
  state: string;
  profileId: string;
  codeVerifier: string;
  codeChallenge: string;
  redirectUri: string;
  redirectPathname: string;
  resource: string;
  scope: string;
  clientId: string;
  clientSecret: string;
  tokenAuthMethod: TokenAuthMethod;
  tokenEndpoint: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface ConnectorOAuthServiceOptions {
  configStore: ConfigStore;
  observability: ObservabilityBus;
  now?: () => number;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

function tryParseJson(rawText: string): unknown {
  if (!rawText) return null;
  try {
    return JSON.parse(rawText);
  } catch {
    return rawText;
  }
}

function resolveSingleEndpoint(overrideValue: string, discoveredValue?: string): ResolvedEndpoint {
  const trimmedOverride = overrideValue.trim();
  if (trimmedOverride) {
    return { url: trimmedOverride, source: 'override' };
  }
  const trimmedDiscovered = (discoveredValue ?? '').trim();
  if (trimmedDiscovered) {
    return { url: trimmedDiscovered, source: 'discovered' };
  }
  return { url: '', source: 'unset' };
}

/**
 * 连接器测试台 OAuth 2.1 服务
 * 负责元数据发现、授权发起、回调兑换、令牌轮换与生命周期调试。
 */
export class ConnectorOAuthService {
  private readonly configStore: ConfigStore;
  private readonly observability: ObservabilityBus;
  private readonly now: () => number;
  private readonly discoveryCache = new Map<string, CachedDiscoveryEntry>();
  private readonly lastDiscoveryError = new Map<string, string>();
  private readonly pendingTransactions = new Map<string, PendingAuthTransaction>();
  private readonly refreshInFlightByProfile = new Map<string, Promise<RefreshTokenResult>>();

  constructor(options: ConnectorOAuthServiceOptions) {
    this.configStore = options.configStore;
    this.observability = options.observability;
    this.now = options.now ?? (() => Date.now());
  }

  private pruneExpiredTransactions(): void {
    const current = this.now();
    for (const [state, tx] of this.pendingTransactions.entries()) {
      if (current > tx.expiresAtMs) {
        this.pendingTransactions.delete(state);
      }
    }
  }

  private getPendingCountForProfile(profileId: string): number {
    this.pruneExpiredTransactions();
    let count = 0;
    for (const tx of this.pendingTransactions.values()) {
      if (tx.profileId === profileId) {
        count += 1;
      }
    }
    return count;
  }

  isCustomCallbackPath(pathname: string): boolean {
    if (!pathname || pathname === '/' || pathname.startsWith('/api/')) {
      return false;
    }
    this.pruneExpiredTransactions();
    for (const tx of this.pendingTransactions.values()) {
      if (tx.redirectPathname === pathname) {
        return true;
      }
    }
    try {
      const profile = this.configStore.getActiveProfile();
      const configuredUri = profile.sourceClient.redirectUri.trim();
      if (configuredUri) {
        const parsed = new URL(configuredUri);
        if (parsed.pathname === pathname) {
          return true;
        }
      }
    } catch {
      // 忽略尚未初始化或非法 URL
    }
    return false;
  }

  private async ensureResolvedEndpoints(
    profile: ProfileConfig,
    required: Array<keyof Omit<ResolvedOAuthEndpoints, 'issuer'>>,
  ): Promise<ResolvedOAuthEndpoints> {
    let endpoints = this.resolveEndpoints(profile);
    const missing = required.some((key) => !endpoints[key].url);
    if (missing && endpoints.issuer) {
      await this.discover(profile.id);
      endpoints = this.resolveEndpoints(profile);
    }
    for (const key of required) {
      if (!endpoints[key].url) {
        throw new HttpError(
          400,
          `Missing OAuth endpoint: ${key}. Run .well-known discovery or configure a manual override.`,
          'MISSING_OAUTH_ENDPOINT',
        );
      }
    }
    return endpoints;
  }

  private async postOAuthForm(params: {
    action: string;
    summaryPrefix: string;
    correlationId: string;
    endpointUrl: string;
    formFields: Record<string, string>;
    clientId: string;
    clientSecret: string;
    tokenAuthMethod: TokenAuthMethod;
  }): Promise<OAuthHttpExchangeRecord> {
    const bodyFields: Record<string, string> = { ...params.formFields };
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };

    if (params.tokenAuthMethod === 'client_secret_basic' && params.clientSecret) {
      const credentials = `${encodeURIComponent(params.clientId)}:${encodeURIComponent(params.clientSecret)}`;
      headers.Authorization = `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
    } else {
      bodyFields.client_id = params.clientId;
      if (params.clientSecret) {
        bodyFields.client_secret = params.clientSecret;
      }
    }

    const encodedBody = new URLSearchParams(bodyFields).toString();
    const redactedHeaders = redactOAuthHeaders(headers);
    const redactedBodyFields = redactOAuthFormFields(bodyFields);
    const startedAt = this.now();

    let response: Response;
    try {
      response = await fetch(params.endpointUrl, {
        method: 'POST',
        headers,
        body: encodedBody,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Network error';
      this.observability.record({
        type: 'oauth',
        summary: `${params.summaryPrefix}失败：${message}`,
        correlationId: params.correlationId,
        payload: {
          action: params.action,
          request: {
            method: 'POST',
            url: params.endpointUrl,
            headers: redactedHeaders,
            body: redactedBodyFields,
          },
          error: message,
          durationMs: Math.max(0, this.now() - startedAt),
        },
      });
      throw new HttpError(
        502,
        `OAuth ${params.action} request failed: ${message}`,
        'OAUTH_REQUEST_FAILED',
        `${params.summaryPrefix}失败：${message}`,
      );
    }

    const rawText = await response.text();
    const parsedBody = tryParseJson(rawText);
    const exchange: OAuthHttpExchangeRecord = {
      request: {
        method: 'POST',
        url: params.endpointUrl,
        headers: redactedHeaders,
        body: redactedBodyFields,
      },
      response: {
        status: response.status,
        ok: response.ok,
        headers: headersToRecord(response.headers),
        body: parsedBody,
        rawText,
      },
      durationMs: Math.max(0, this.now() - startedAt),
    };

    this.observability.record({
      type: 'oauth',
      summary: response.ok
        ? `${params.summaryPrefix}成功（HTTP ${response.status}）`
        : `${params.summaryPrefix}失败（HTTP ${response.status}）`,
      correlationId: params.correlationId,
      payload: {
        action: params.action,
        ...exchange,
      },
    });

    return exchange;
  }

  private buildTokenStateFromResponse(params: {
    responseBody: Record<string, unknown>;
    fallbackRefreshToken: string | null;
    fallbackScope: string;
    resource: string;
  }): ConnectorTokenState {
    const accessToken =
      typeof params.responseBody.access_token === 'string'
        ? params.responseBody.access_token
        : '';
    if (!accessToken) {
      throw new HttpError(502, 'OAuth token response missing access_token', 'INVALID_TOKEN_RESPONSE');
    }

    const refreshToken =
      typeof params.responseBody.refresh_token === 'string' && params.responseBody.refresh_token
        ? params.responseBody.refresh_token
        : params.fallbackRefreshToken;
    const tokenType =
      typeof params.responseBody.token_type === 'string' && params.responseBody.token_type
        ? params.responseBody.token_type
        : 'Bearer';
    const scope =
      typeof params.responseBody.scope === 'string' && params.responseBody.scope
        ? params.responseBody.scope
        : params.fallbackScope;
    const rawExpiresIn = params.responseBody.expires_in;
    const expiresIn =
      typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn)
        ? rawExpiresIn
        : typeof rawExpiresIn === 'string' && Number.isFinite(Number(rawExpiresIn))
          ? Number(rawExpiresIn)
          : null;

    const nowMs = this.now();
    const issuedAt = new Date(nowMs).toISOString();
    const decoded = decodeJwt(accessToken, this.now);
    let expiresAt: string | null = null;
    if (expiresIn !== null) {
      expiresAt = new Date(nowMs + expiresIn * 1000).toISOString();
    } else if (decoded.expiresAt) {
      expiresAt = decoded.expiresAt;
    }

    return {
      accessToken,
      refreshToken,
      tokenType,
      scope,
      resource: params.resource,
      expiresIn,
      issuedAt,
      expiresAt,
    };
  }

  private recordDecodedTokenEvent(
    action: string,
    summary: string,
    correlationId: string,
    tokenState: ConnectorTokenState,
  ): void {
    const decoded = decodeJwt(tokenState.accessToken, this.now);
    this.observability.record({
      type: 'token',
      summary,
      correlationId,
      payload: {
        action,
        tokenType: tokenState.tokenType,
        resource: tokenState.resource,
        scope: tokenState.scope,
        hasRefreshToken: Boolean(tokenState.refreshToken),
        issuedAt: tokenState.issuedAt,
        expiresAt: tokenState.expiresAt,
        decoded,
      },
    });
  }

  async startAuthorization(profileId?: string): Promise<StartAuthorizationResult> {
    const profile = this.getProfile(profileId);
    const clientId = profile.sourceClient.clientId.trim();
    if (!clientId) {
      throw new HttpError(
        400,
        'Source client client_id is required',
        'MISSING_CLIENT_ID',
        '来源客户端 client_id 不能为空',
      );
    }

    const scope = profile.sourceClient.scope.trim() || 'mcp';
    const resource =
      profile.sourceClient.resource.trim() || profile.endpoints.mcpEndpoint.trim();
    if (!resource) {
      throw new HttpError(
        400,
        'Target MCP resource is required',
        'MISSING_RESOURCE',
        '目标 MCP resource 不能为空',
      );
    }

    const redirectUri = profile.sourceClient.redirectUri.trim();
    if (!redirectUri) {
      throw new HttpError(
        400,
        'Local callback redirect_uri is required',
        'MISSING_REDIRECT_URI',
        '本地回调 redirect_uri 不能为空',
      );
    }

    let parsedRedirect: URL;
    try {
      parsedRedirect = new URL(redirectUri);
    } catch {
      throw new HttpError(
        400,
        `Invalid redirect_uri: ${redirectUri}`,
        'INVALID_REDIRECT_URI',
        `无效的 redirect_uri: ${redirectUri}`,
      );
    }

    const endpoints = await this.ensureResolvedEndpoints(profile, [
      'authorizationEndpoint',
      'tokenEndpoint',
    ]);

    this.pruneExpiredTransactions();

    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');
    const state = crypto.randomBytes(24).toString('base64url');
    const createdAtMs = this.now();
    const expiresAtMs = createdAtMs + AUTH_TRANSACTION_TTL_MS;

    const authUrl = new URL(endpoints.authorizationEndpoint.url);
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', scope);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('resource', resource);

    const tx: PendingAuthTransaction = {
      state,
      profileId: profile.id,
      codeVerifier,
      codeChallenge,
      redirectUri,
      redirectPathname: parsedRedirect.pathname,
      resource,
      scope,
      clientId,
      clientSecret: profile.sourceClient.clientSecret,
      tokenAuthMethod: profile.sourceClient.tokenAuthMethod,
      tokenEndpoint: endpoints.tokenEndpoint.url,
      createdAtMs,
      expiresAtMs,
    };

    this.pendingTransactions.set(state, tx);

    const authorizationUrl = authUrl.toString();
    const expiresAt = new Date(expiresAtMs).toISOString();

    this.observability.record({
      type: 'oauth',
      summary: `已生成连接器入口链接（state=${state.slice(0, 8)}...）`,
      correlationId: state,
      payload: {
        action: 'authorize_start',
        profileId: profile.id,
        authorizationUrl,
        state,
        codeChallenge,
        codeChallengeMethod: 'S256',
        redirectUri,
        resource,
        scope,
        expiresAt,
      },
    });

    return {
      authorizationUrl,
      state,
      codeChallenge,
      codeChallengeMethod: 'S256',
      redirectUri,
      resource,
      scope,
      expiresAt,
      endpoints,
    };
  }

  async handleCallback(url: URL): Promise<CallbackHandleResult> {
    const state = url.searchParams.get('state') ?? '';
    const code = url.searchParams.get('code') ?? '';
    const error = url.searchParams.get('error') ?? '';
    const errorDescription = url.searchParams.get('error_description') ?? '';
    const errorUri = url.searchParams.get('error_uri') ?? '';

    const tx = state ? this.pendingTransactions.get(state) : undefined;
    const isExpired = tx ? this.now() > tx.expiresAtMs : false;

    if (!state || !tx || isExpired) {
      if (tx && isExpired) {
        this.pendingTransactions.delete(state);
      }
      const reason = !state
        ? 'missing_state'
        : isExpired
          ? 'expired_state'
          : 'invalid_state';

      this.observability.record({
        type: 'oauth',
        summary: `连接器回调被拒绝：${reason === 'expired_state' ? 'state 已超过 15 分钟有效期' : 'state 无效或已被消费'}`,
        correlationId: state || undefined,
        payload: {
          action: 'callback_invalid_state',
          reason,
          callbackPath: url.pathname,
          query: Object.fromEntries(url.searchParams.entries()),
        },
      });

      return {
        statusCode: 400,
        outcome: 'error',
        html: renderCallbackResultHtml({
          status: 'error',
          title: '连接器授权回调校验失败',
          description:
            reason === 'expired_state'
              ? '本次授权事务已超过 15 分钟有效期，请返回连接器测试台重新发起授权。'
              : '回调携带的 state 参数缺失、不匹配或已被消费，已拒绝本次请求以防重放攻击。',
          details: [
            { label: '失败原因', value: reason },
            { label: '回调路径', value: url.pathname },
            { label: 'state', value: state || '(空)' },
          ],
          postMessagePayload: { reason, state },
        }),
      };
    }

    // 严格单次消费 state，防止授权码回调重放
    this.pendingTransactions.delete(state);

    if (error) {
      const isCancelled = error === 'access_denied';
      this.observability.record({
        type: 'oauth',
        summary: isCancelled
          ? `用户已取消连接器授权（${error}）`
          : `连接器授权回调返回错误（${error}）`,
        correlationId: state,
        payload: {
          action: 'callback_error',
          profileId: tx.profileId,
          state,
          error,
          errorDescription,
          errorUri,
          callbackPath: url.pathname,
        },
      });

      return {
        statusCode: 200,
        outcome: isCancelled ? 'cancelled' : 'error',
        html: renderCallbackResultHtml({
          status: isCancelled ? 'cancelled' : 'error',
          title: isCancelled ? '已取消连接器授权' : '连接器授权未完成',
          description: isCancelled
            ? '你在轻推连接器页面取消了本次授权，未签发用户身份令牌。如需继续联调，请返回控制台重新发起。'
            : `轻推 OAuth 服务返回授权错误（${error}），请查看观测面板中的回调详情。`,
          details: [
            { label: '错误码', value: error },
            ...(errorDescription ? [{ label: '错误说明', value: errorDescription }] : []),
            { label: 'state', value: state },
          ],
          postMessagePayload: { error, errorDescription, state },
        }),
      };
    }

    if (!code) {
      this.observability.record({
        type: 'oauth',
        summary: '连接器回调缺少授权码 code',
        correlationId: state,
        payload: {
          action: 'callback_missing_code',
          profileId: tx.profileId,
          state,
          callbackPath: url.pathname,
        },
      });

      return {
        statusCode: 400,
        outcome: 'error',
        html: renderCallbackResultHtml({
          status: 'error',
          title: '回调参数不完整',
          description: '本地回调未收到授权码 code，请重新发起连接器授权。',
          details: [{ label: 'state', value: state }],
          postMessagePayload: { reason: 'missing_code', state },
        }),
      };
    }

    try {
      const exchange = await this.postOAuthForm({
        action: 'token_exchange',
        summaryPrefix: '授权码兑换用户身份令牌',
        correlationId: state,
        endpointUrl: tx.tokenEndpoint,
        formFields: {
          grant_type: 'authorization_code',
          code,
          redirect_uri: tx.redirectUri,
          code_verifier: tx.codeVerifier,
          resource: tx.resource,
        },
        clientId: tx.clientId,
        clientSecret: tx.clientSecret,
        tokenAuthMethod: tx.tokenAuthMethod,
      });

      if (
        !exchange.response.ok ||
        !exchange.response.body ||
        typeof exchange.response.body !== 'object' ||
        Array.isArray(exchange.response.body)
      ) {
        const bodyObj =
          exchange.response.body && typeof exchange.response.body === 'object'
            ? (exchange.response.body as Record<string, unknown>)
            : null;
        const errCode = typeof bodyObj?.error === 'string' ? bodyObj.error : `HTTP_${exchange.response.status}`;
        const errDesc =
          typeof bodyObj?.error_description === 'string'
            ? bodyObj.error_description
            : exchange.response.rawText || '令牌端点返回非成功响应';

        return {
          statusCode: 502,
          outcome: 'error',
          html: renderCallbackResultHtml({
            status: 'error',
            title: '兑换用户身份令牌失败',
            description: '收到授权码后调用 token_endpoint 失败，请前往实时观测面板排查原始请求与响应。',
            details: [
              { label: 'HTTP 状态', value: String(exchange.response.status) },
              { label: '错误码', value: errCode },
              { label: '错误说明', value: errDesc },
            ],
            postMessagePayload: { error: errCode, errorDescription: errDesc, state },
          }),
        };
      }

      const tokenState = this.buildTokenStateFromResponse({
        responseBody: exchange.response.body as Record<string, unknown>,
        fallbackRefreshToken: null,
        fallbackScope: tx.scope,
        resource: tx.resource,
      });

      await this.configStore.updateConnectorTokens(tx.profileId, tokenState);
      this.recordDecodedTokenEvent(
        'token_exchange',
        '已持久化连接器用户身份令牌并完成 JWT 解码',
        state,
        tokenState,
      );

      const decoded = decodeJwt(tokenState.accessToken, this.now);

      return {
        statusCode: 200,
        outcome: 'success',
        html: renderCallbackResultHtml({
          status: 'success',
          title: '连接器授权成功',
          description: '已成功兑换连接器用户身份令牌与刷新令牌，并持久化到本地状态文件，控制台将自动更新视图。',
          details: [
            { label: '目标 resource', value: tokenState.resource },
            { label: '授权 scope', value: tokenState.scope },
            ...(decoded.claims?.sub ? [{ label: '用户 sub', value: decoded.claims.sub }] : []),
            ...(decoded.claims?.app_id ? [{ label: '绑定助理 app_id', value: decoded.claims.app_id }] : []),
            ...(tokenState.expiresAt ? [{ label: '令牌过期时间', value: tokenState.expiresAt }] : []),
          ],
          postMessagePayload: { profileId: tx.profileId, state },
        }),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Token exchange failed';
      return {
        statusCode: 502,
        outcome: 'error',
        html: renderCallbackResultHtml({
          status: 'error',
          title: '兑换用户身份令牌异常',
          description: `调用令牌端点时发生异常：${message}`,
          details: [{ label: 'state', value: state }],
          postMessagePayload: { error: 'token_exchange_error', errorDescription: message, state },
        }),
      };
    }
  }

  getProfile(profileId?: string): ProfileConfig {
    const profile = profileId
      ? this.configStore.getProfile(profileId)
      : this.configStore.getActiveProfile();
    if (!profile) {
      throw new HttpError(404, `Profile not found: ${profileId}`, 'PROFILE_NOT_FOUND');
    }
    return profile;
  }

  resolveEndpoints(profile: ProfileConfig): ResolvedOAuthEndpoints {
    const issuer = profile.endpoints.oauthIssuer.trim().replace(/\/+$/, '');
    const cached = issuer ? this.discoveryCache.get(issuer)?.metadata : undefined;
    return {
      issuer,
      authorizationEndpoint: resolveSingleEndpoint(
        profile.endpoints.authorizationEndpoint,
        cached?.authorization_endpoint,
      ),
      tokenEndpoint: resolveSingleEndpoint(
        profile.endpoints.tokenEndpoint,
        cached?.token_endpoint,
      ),
      revocationEndpoint: resolveSingleEndpoint(
        profile.endpoints.revocationEndpoint,
        cached?.revocation_endpoint,
      ),
      introspectionEndpoint: resolveSingleEndpoint(
        profile.endpoints.introspectionEndpoint,
        cached?.introspection_endpoint,
      ),
    };
  }

  async discover(profileId?: string): Promise<DiscoveryResult> {
    const profile = this.getProfile(profileId);
    const issuer = profile.endpoints.oauthIssuer.trim().replace(/\/+$/, '');
    if (!issuer) {
      throw new HttpError(400, 'OAuth Issuer is required for metadata discovery', 'MISSING_ISSUER');
    }

    const discoveryUrl = `${issuer}/.well-known/oauth-authorization-server`;
    const startedAt = this.now();
    const requestHeaders = { Accept: 'application/json' };

    let response: Response;
    try {
      response = await fetch(discoveryUrl, {
        method: 'GET',
        headers: requestHeaders,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Network error during discovery';
      this.lastDiscoveryError.set(issuer, message);
      this.observability.record({
        type: 'oauth',
        summary: `OAuth 元数据发现失败：${message}`,
        correlationId: profile.id,
        payload: {
          action: 'discover',
          request: { method: 'GET', url: discoveryUrl, headers: requestHeaders, body: null },
          error: message,
          durationMs: Math.max(0, this.now() - startedAt),
        },
      });
      throw new HttpError(502, `OAuth metadata discovery failed: ${message}`, 'DISCOVERY_FAILED');
    }

    const rawText = await response.text();
    const parsedBody = tryParseJson(rawText);
    const exchange: OAuthHttpExchangeRecord = {
      request: {
        method: 'GET',
        url: discoveryUrl,
        headers: requestHeaders,
        body: null,
      },
      response: {
        status: response.status,
        ok: response.ok,
        headers: headersToRecord(response.headers),
        body: parsedBody,
        rawText,
      },
      durationMs: Math.max(0, this.now() - startedAt),
    };

    this.observability.record({
      type: 'oauth',
      summary: response.ok
        ? `OAuth 元数据发现成功（HTTP ${response.status}）`
        : `OAuth 元数据发现失败（HTTP ${response.status}）`,
      correlationId: profile.id,
      payload: {
        action: 'discover',
        ...exchange,
      },
    });

    if (!response.ok || !parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      const message = `HTTP ${response.status} from ${discoveryUrl}`;
      this.lastDiscoveryError.set(issuer, message);
      throw new HttpError(502, `OAuth metadata discovery failed: ${message}`, 'DISCOVERY_FAILED');
    }

    const metadata = parsedBody as OAuthAuthorizationServerMetadata;
    const fetchedAt = new Date(this.now()).toISOString();
    this.discoveryCache.set(issuer, { issuer, metadata, fetchedAt });
    this.lastDiscoveryError.delete(issuer);

    return {
      issuer,
      discoveryUrl,
      metadata,
      endpoints: this.resolveEndpoints(profile),
      fetchedAt,
      exchange,
    };
  }

  buildTokenStatusView(profile: ProfileConfig): ConnectorTokenStatusView {
    const tokenState = profile.connectorTokens;
    if (!tokenState) {
      return {
        tokenState: null,
        decodedAccessToken: null,
        expiresAtMs: null,
        remainingSeconds: null,
        isExpired: null,
        needsRefresh: false,
      };
    }

    const decoded = decodeJwt(tokenState.accessToken, this.now);
    let expiresAtMs: number | null = decoded.expiresAtMs;
    if (expiresAtMs === null && tokenState.expiresAt) {
      const parsed = Date.parse(tokenState.expiresAt);
      if (Number.isFinite(parsed)) {
        expiresAtMs = parsed;
      }
    }

    const remainingSeconds =
      expiresAtMs !== null ? Math.floor((expiresAtMs - this.now()) / 1000) : null;
    const isExpired = remainingSeconds !== null ? remainingSeconds <= 0 : null;
    const needsRefresh = Boolean(
      profile.connectorSettings.autoRefresh &&
        tokenState.refreshToken &&
        expiresAtMs !== null &&
        expiresAtMs - this.now() < AUTO_REFRESH_THRESHOLD_MS,
    );

    return {
      tokenState,
      decodedAccessToken: decoded,
      expiresAtMs,
      remainingSeconds,
      isExpired,
      needsRefresh,
    };
  }

  getStatus(profileId?: string): ConnectorStatusSnapshot {
    const profile = this.getProfile(profileId);
    const issuer = profile.endpoints.oauthIssuer.trim().replace(/\/+$/, '');
    const cachedEntry = issuer ? this.discoveryCache.get(issuer) : undefined;
    const effectiveResource =
      profile.sourceClient.resource.trim() || profile.endpoints.mcpEndpoint.trim();

    return {
      profileId: profile.id,
      profileName: profile.name,
      sourceClient: {
        clientId: profile.sourceClient.clientId,
        hasClientSecret: Boolean(profile.sourceClient.clientSecret),
        scope: profile.sourceClient.scope || 'mcp',
        resource: effectiveResource,
        redirectUri: profile.sourceClient.redirectUri,
        tokenAuthMethod: profile.sourceClient.tokenAuthMethod,
      },
      autoRefresh: profile.connectorSettings.autoRefresh,
      endpoints: this.resolveEndpoints(profile),
      discovery: {
        cached: Boolean(cachedEntry),
        fetchedAt: cachedEntry?.fetchedAt ?? null,
        metadata: cachedEntry?.metadata ?? null,
        lastError: issuer ? (this.lastDiscoveryError.get(issuer) ?? null) : null,
      },
      tokens: this.buildTokenStatusView(profile),
      pendingAuthCount: this.getPendingCountForProfile(profile.id),
    };
  }

  async updateSettings(
    settings: { autoRefresh: boolean },
    profileId?: string,
  ): Promise<ConnectorStatusSnapshot> {
    const profile = this.getProfile(profileId);
    const updated = await this.configStore.updateProfile(profile.id, {
      connectorSettings: {
        autoRefresh: settings.autoRefresh,
      },
    });
    if (!updated) {
      throw new HttpError(404, `Profile not found: ${profile.id}`, 'PROFILE_NOT_FOUND');
    }
    this.observability.record({
      type: 'oauth',
      summary: settings.autoRefresh
        ? '已开启连接器用户身份令牌「临近过期自动刷新」'
        : '已关闭连接器用户身份令牌「临近过期自动刷新」（允许自然过期测试 401）',
      correlationId: profile.id,
      payload: {
        action: 'update_settings',
        profileId: profile.id,
        autoRefresh: settings.autoRefresh,
      },
    });
    return this.getStatus(profile.id);
  }

  async refreshTokens(profileId?: string): Promise<RefreshTokenResult> {
    const profile = this.getProfile(profileId);
    const existingInFlight = this.refreshInFlightByProfile.get(profile.id);
    if (existingInFlight) {
      return existingInFlight;
    }

    const task = this.executeRefreshTokens(profile.id).finally(() => {
      if (this.refreshInFlightByProfile.get(profile.id) === task) {
        this.refreshInFlightByProfile.delete(profile.id);
      }
    });
    this.refreshInFlightByProfile.set(profile.id, task);
    return task;
  }

  private async executeRefreshTokens(profileId: string): Promise<RefreshTokenResult> {
    const profile = this.getProfile(profileId);
    const currentTokens = profile.connectorTokens;
    if (!currentTokens || !currentTokens.refreshToken) {
      throw new HttpError(
        400,
        'Missing refresh_token for token refresh',
        'MISSING_REFRESH_TOKEN',
        '当前方案缺少可用的 refresh_token，无法刷新令牌',
      );
    }

    const clientId = profile.sourceClient.clientId.trim();
    if (!clientId) {
      throw new HttpError(
        400,
        'Source client client_id is required',
        'MISSING_CLIENT_ID',
        '来源客户端 client_id 不能为空',
      );
    }

    const resource =
      currentTokens.resource.trim() ||
      profile.sourceClient.resource.trim() ||
      profile.endpoints.mcpEndpoint.trim();
    if (!resource) {
      throw new HttpError(
        400,
        'Target MCP resource is required',
        'MISSING_RESOURCE',
        '目标 MCP resource 不能为空',
      );
    }

    const endpoints = await this.ensureResolvedEndpoints(profile, ['tokenEndpoint']);
    const exchange = await this.postOAuthForm({
      action: 'token_refresh',
      summaryPrefix: '刷新连接器用户身份令牌',
      correlationId: profile.id,
      endpointUrl: endpoints.tokenEndpoint.url,
      formFields: {
        grant_type: 'refresh_token',
        refresh_token: currentTokens.refreshToken,
        resource,
      },
      clientId,
      clientSecret: profile.sourceClient.clientSecret,
      tokenAuthMethod: profile.sourceClient.tokenAuthMethod,
    });

    if (
      !exchange.response.ok ||
      !exchange.response.body ||
      typeof exchange.response.body !== 'object' ||
      Array.isArray(exchange.response.body)
    ) {
      throw new HttpError(
        502,
        `Token refresh failed with HTTP ${exchange.response.status}`,
        'TOKEN_REFRESH_FAILED',
      );
    }

    const nextTokenState = this.buildTokenStateFromResponse({
      responseBody: exchange.response.body as Record<string, unknown>,
      fallbackRefreshToken: currentTokens.refreshToken,
      fallbackScope: currentTokens.scope || profile.sourceClient.scope || 'mcp',
      resource,
    });

    await this.configStore.updateConnectorTokens(profile.id, nextTokenState);
    this.recordDecodedTokenEvent(
      'token_refresh',
      '已轮换并持久化新的连接器用户身份令牌与 refresh_token',
      profile.id,
      nextTokenState,
    );

    const updatedProfile = this.getProfile(profile.id);
    return {
      tokenState: nextTokenState,
      tokens: this.buildTokenStatusView(updatedProfile),
      exchange,
    };
  }

  async ensureValidAccessToken(profileId?: string): Promise<EnsureValidTokenResult> {
    const profile = this.getProfile(profileId);
    const inFlight = this.refreshInFlightByProfile.get(profile.id);
    if (inFlight) {
      const refreshed = await inFlight;
      return {
        refreshed: true,
        accessToken: refreshed.tokenState.accessToken,
        tokenState: refreshed.tokenState,
        decodedAccessToken: refreshed.tokens.decodedAccessToken,
        remainingSeconds: refreshed.tokens.remainingSeconds,
        isExpired: refreshed.tokens.isExpired,
      };
    }

    const view = this.buildTokenStatusView(profile);
    if (!view.tokenState) {
      return {
        refreshed: false,
        accessToken: null,
        tokenState: null,
        decodedAccessToken: null,
        remainingSeconds: null,
        isExpired: null,
      };
    }

    if (view.needsRefresh) {
      const refreshed = await this.refreshTokens(profile.id);
      return {
        refreshed: true,
        accessToken: refreshed.tokenState.accessToken,
        tokenState: refreshed.tokenState,
        decodedAccessToken: refreshed.tokens.decodedAccessToken,
        remainingSeconds: refreshed.tokens.remainingSeconds,
        isExpired: refreshed.tokens.isExpired,
      };
    }

    return {
      refreshed: false,
      accessToken: view.tokenState.accessToken,
      tokenState: view.tokenState,
      decodedAccessToken: view.decodedAccessToken,
      remainingSeconds: view.remainingSeconds,
      isExpired: view.isExpired,
    };
  }

  private pickTokenForOperation(
    profile: ProfileConfig,
    options?: { token?: string; tokenTypeHint?: TokenTypeHint },
    defaultHint: TokenTypeHint = 'access_token',
  ): { token: string; tokenTypeHint: TokenTypeHint } {
    const tokenTypeHint = options?.tokenTypeHint ?? defaultHint;
    if (options?.token && options.token.trim()) {
      return { token: options.token.trim(), tokenTypeHint };
    }
    const tokens = profile.connectorTokens;
    if (!tokens) {
      throw new HttpError(
        400,
        'No saved connector user identity token found for this profile',
        'MISSING_TOKEN',
        '当前方案暂无本地保存的连接器用户身份令牌',
      );
    }
    const candidate =
      tokenTypeHint === 'refresh_token' ? tokens.refreshToken : tokens.accessToken;
    if (!candidate) {
      throw new HttpError(
        400,
        tokenTypeHint === 'refresh_token'
          ? 'Missing refresh_token for this profile'
          : 'Missing user identity access_token for this profile',
        'MISSING_TOKEN',
        tokenTypeHint === 'refresh_token'
          ? '当前方案缺少可用的 refresh_token'
          : '当前方案缺少可用的用户身份令牌',
      );
    }
    return { token: candidate, tokenTypeHint };
  }

  async introspectToken(
    options?: { token?: string; tokenTypeHint?: TokenTypeHint },
    profileId?: string,
  ): Promise<TokenOperationResult> {
    const profile = this.getProfile(profileId);
    const clientId = profile.sourceClient.clientId.trim();
    if (!clientId) {
      throw new HttpError(
        400,
        'Source client client_id is required',
        'MISSING_CLIENT_ID',
        '来源客户端 client_id 不能为空',
      );
    }

    const { token, tokenTypeHint } = this.pickTokenForOperation(profile, options, 'access_token');
    const endpoints = await this.ensureResolvedEndpoints(profile, ['introspectionEndpoint']);

    const exchange = await this.postOAuthForm({
      action: 'introspect',
      summaryPrefix: `查询令牌状态（Introspect · ${tokenTypeHint}）`,
      correlationId: profile.id,
      endpointUrl: endpoints.introspectionEndpoint.url,
      formFields: {
        token,
        token_type_hint: tokenTypeHint,
      },
      clientId,
      clientSecret: profile.sourceClient.clientSecret,
      tokenAuthMethod: profile.sourceClient.tokenAuthMethod,
    });

    return {
      tokenTypeHint,
      exchange,
    };
  }

  async revokeToken(
    options?: { token?: string; tokenTypeHint?: TokenTypeHint; clearLocal?: boolean },
    profileId?: string,
  ): Promise<TokenOperationResult> {
    const profile = this.getProfile(profileId);
    const clientId = profile.sourceClient.clientId.trim();
    if (!clientId) {
      throw new HttpError(
        400,
        'Source client client_id is required',
        'MISSING_CLIENT_ID',
        '来源客户端 client_id 不能为空',
      );
    }

    const defaultHint: TokenTypeHint = profile.connectorTokens?.refreshToken
      ? 'refresh_token'
      : 'access_token';
    const { token, tokenTypeHint } = this.pickTokenForOperation(profile, options, defaultHint);
    const endpoints = await this.ensureResolvedEndpoints(profile, ['revocationEndpoint']);

    const exchange = await this.postOAuthForm({
      action: 'revoke',
      summaryPrefix: `撤销令牌（Revoke · ${tokenTypeHint}）`,
      correlationId: profile.id,
      endpointUrl: endpoints.revocationEndpoint.url,
      formFields: {
        token,
        token_type_hint: tokenTypeHint,
      },
      clientId,
      clientSecret: profile.sourceClient.clientSecret,
      tokenAuthMethod: profile.sourceClient.tokenAuthMethod,
    });

    if (options?.clearLocal && exchange.response.ok) {
      await this.clearTokens(profile.id);
    }

    return {
      tokenTypeHint,
      exchange,
    };
  }

  async clearTokens(profileId?: string): Promise<ConnectorStatusSnapshot> {
    const profile = this.getProfile(profileId);
    for (const [state, tx] of this.pendingTransactions.entries()) {
      if (tx.profileId === profile.id) {
        this.pendingTransactions.delete(state);
      }
    }
    await this.configStore.updateConnectorTokens(profile.id, null);
    this.observability.record({
      type: 'oauth',
      summary: '已清空本地连接器授权态与持久化令牌',
      correlationId: profile.id,
      payload: {
        action: 'clear_tokens',
        profileId: profile.id,
      },
    });
    return this.getStatus(profile.id);
  }
}

/**
 * 脱敏 OAuth 请求头中的 Authorization 凭证，保留认证方案名（如 Basic ***）
 */
function redactOAuthHeaders(headers: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'authorization') {
      const scheme = value.trim().split(/\s+/)[0];
      redacted[key] = scheme ? `${scheme} ***` : '***';
    } else {
      redacted[key] = value;
    }
  }
  return redacted;
}

/**
 * 脱敏 OAuth 表单请求体中的静态密钥与 PKCE code_verifier，保留 grant_type/resource/scope 等排障字段
 */
function redactOAuthFormFields(fields: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'client_secret' || key === 'code_verifier') {
      redacted[key] = '***';
    } else {
      redacted[key] = value;
    }
  }
  return redacted;
}
