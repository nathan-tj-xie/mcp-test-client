import crypto from 'node:crypto';
import http, { type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface StubTokenCall {
  headers: Record<string, string | undefined>;
  body: Record<string, string>;
  clientAuth: {
    method: 'basic' | 'post' | 'none';
    clientId: string;
    clientSecret: string;
  };
}

export interface StubOAuthServerOptions {
  clientId?: string;
  clientSecret?: string;
  assistantAppId?: string;
  assistantAppSecret?: string;
  expectedResource?: string;
  accessTokenTtlSeconds?: number;
  appTokenTtlSeconds?: number;
  now?: () => number;
  failWellKnown?: boolean;
  wellKnownStatus?: number;
  requireResource?: boolean;
  refreshDelayMs?: number;
}

export interface IssuedAuthCode {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  used: boolean;
}

export interface StubOAuthServer {
  readonly baseUrl: string;
  readonly issuer: string;
  readonly endpoints: {
    authorizationEndpoint: string;
    tokenEndpoint: string;
    revocationEndpoint: string;
    introspectionEndpoint: string;
  };
  readonly tokenCalls: StubTokenCall[];
  readonly introspectCalls: StubTokenCall[];
  readonly revokeCalls: StubTokenCall[];
  wellKnownCallCount: number;
  setFailWellKnown(fail: boolean, status?: number): void;
  setRefreshDelayMs(ms: number): void;
  issueAuthorizationCode(params: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    resource: string;
    scope: string;
  }): string;
  getCurrentRefreshToken(): string | null;
  close(): Promise<void>;
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

export function createUnsignedJwt(claims: Record<string, unknown>): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'stub-key-1' }));
  const payload = base64UrlEncode(JSON.stringify(claims));
  const signature = base64UrlEncode('stub-signature');
  return `${header}.${payload}.${signature}`;
}

async function readFormBody(req: IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  const params = new URLSearchParams(raw);
  const result: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    result[k] = v;
  }
  return result;
}

function parseClientAuth(
  req: IncomingMessage,
  body: Record<string, string>,
): { method: 'basic' | 'post' | 'none'; clientId: string; clientSecret: string } {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Basic ')) {
    const decoded = Buffer.from(authHeader.slice('Basic '.length).trim(), 'base64').toString('utf8');
    const sepIndex = decoded.indexOf(':');
    if (sepIndex !== -1) {
      return {
        method: 'basic',
        clientId: decodeURIComponent(decoded.slice(0, sepIndex)),
        clientSecret: decodeURIComponent(decoded.slice(sepIndex + 1)),
      };
    }
  }
  if (body.client_id) {
    return {
      method: 'post',
      clientId: body.client_id,
      clientSecret: body.client_secret ?? '',
    };
  }
  return { method: 'none', clientId: '', clientSecret: '' };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/**
 * 本地真实 HTTP OAuth 2.1 桩服务
 * 模拟轻推 OAuth Server 的元数据发现、PKCE + resource 令牌兑换、刷新轮换、Introspect 与 Revoke 行为。
 */
export async function startStubOAuthServer(
  options: StubOAuthServerOptions = {},
): Promise<StubOAuthServer> {
  const expectedClientId = options.clientId ?? 'source_client_test';
  const expectedClientSecret = options.clientSecret ?? 'source_secret_test';
  const expectedAppId = options.assistantAppId ?? expectedClientId;
  const expectedAppSecret = options.assistantAppSecret ?? expectedClientSecret;
  const expectedResource = options.expectedResource;
  const accessTokenTtlSeconds = options.accessTokenTtlSeconds ?? 900;
  const appTokenTtlSeconds = options.appTokenTtlSeconds ?? 7200;
  const now = options.now ?? (() => Date.now());
  const requireResource = options.requireResource ?? true;

  let failWellKnown = options.failWellKnown ?? false;
  let wellKnownStatus = options.wellKnownStatus ?? 503;
  let refreshDelayMs = options.refreshDelayMs ?? 0;
  let wellKnownCallCount = 0;

  const authCodes = new Map<string, IssuedAuthCode>();
  const activeAccessTokens = new Map<string, Record<string, unknown>>();
  const activeRefreshTokens = new Map<string, { scope: string; resource: string; used: boolean }>();
  let latestRefreshToken: string | null = null;
  let tokenSeq = 0;

  const tokenCalls: StubTokenCall[] = [];
  const introspectCalls: StubTokenCall[] = [];
  const revokeCalls: StubTokenCall[] = [];

  let baseUrl = '';
  let issuer = '';

  const server: Server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', baseUrl || 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && reqUrl.pathname === '/oauth-login/.well-known/oauth-authorization-server') {
      wellKnownCallCount += 1;
      if (failWellKnown) {
        sendJson(res, wellKnownStatus, {
          error: 'temporarily_unavailable',
          error_description: 'Well-known discovery disabled in stub',
        });
        return;
      }
      sendJson(res, 200, {
        issuer,
        authorization_endpoint: `${baseUrl}/oauth-login/oauth2/authorize`,
        token_endpoint: `${baseUrl}/oauth-login/oauth2/token`,
        revocation_endpoint: `${baseUrl}/oauth-login/oauth2/revoke`,
        introspection_endpoint: `${baseUrl}/oauth-login/oauth2/introspect`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      });
      return;
    }

    if (method === 'POST' && reqUrl.pathname === '/oauth-login/oauth2/token') {
      const body = await readFormBody(req);
      const clientAuth = parseClientAuth(req, body);
      tokenCalls.push({
        headers: {
          authorization: req.headers.authorization,
          'content-type': req.headers['content-type'],
        },
        body,
        clientAuth,
      });

      const grantType = body.grant_type;
      if (grantType === 'client_credentials') {
        if (
          clientAuth.clientId !== expectedAppId ||
          clientAuth.clientSecret !== expectedAppSecret
        ) {
          sendJson(res, 401, {
            error: 'invalid_client',
            error_description: 'Invalid assistant credentials',
          });
          return;
        }

        if (requireResource && !body.resource) {
          sendJson(res, 400, {
            error: 'invalid_target',
            error_description: 'resource parameter is required for client_credentials grant',
          });
          return;
        }

        if (expectedResource && body.resource !== expectedResource) {
          sendJson(res, 400, {
            error: 'invalid_target',
            error_description: 'resource does not match allowed MCP server',
          });
          return;
        }

        const issued = issueAppToken(body.scope || 'mcp', body.resource || expectedResource || '');
        sendJson(res, 200, issued);
        return;
      }

      if (
        clientAuth.clientId !== expectedClientId ||
        clientAuth.clientSecret !== expectedClientSecret
      ) {
        sendJson(res, 401, {
          error: 'invalid_client',
          error_description: 'Invalid source client credentials',
        });
        return;
      }

      if (grantType === 'authorization_code') {
        const codeRecord = authCodes.get(body.code ?? '');
        if (!codeRecord || codeRecord.used) {
          sendJson(res, 400, {
            error: 'invalid_grant',
            error_description: 'Authorization code is invalid or already consumed',
          });
          return;
        }
        codeRecord.used = true;

        if (body.redirect_uri !== codeRecord.redirectUri) {
          sendJson(res, 400, {
            error: 'invalid_grant',
            error_description: 'redirect_uri mismatch',
          });
          return;
        }

        const expectedChallenge = crypto
          .createHash('sha256')
          .update(body.code_verifier ?? '')
          .digest('base64url');
        if (!body.code_verifier || expectedChallenge !== codeRecord.codeChallenge) {
          sendJson(res, 400, {
            error: 'invalid_grant',
            error_description: 'PKCE code_verifier verification failed',
          });
          return;
        }

        if (requireResource && (!body.resource || body.resource !== codeRecord.resource)) {
          sendJson(res, 400, {
            error: 'invalid_target',
            error_description: 'resource parameter is missing or mismatched',
          });
          return;
        }

        if (expectedResource && body.resource !== expectedResource) {
          sendJson(res, 400, {
            error: 'invalid_target',
            error_description: 'resource does not match allowed MCP server',
          });
          return;
        }

        const issued = issueTokenPair(codeRecord.scope, body.resource || codeRecord.resource);
        sendJson(res, 200, issued);
        return;
      }

      if (grantType === 'refresh_token') {
        if (refreshDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, refreshDelayMs));
        }

        const rt = body.refresh_token ?? '';
        const record = activeRefreshTokens.get(rt);
        if (!record || record.used) {
          sendJson(res, 400, {
            error: 'invalid_grant',
            error_description: 'Refresh token is invalid, revoked, or already rotated',
          });
          return;
        }

        if (requireResource && (!body.resource || body.resource !== record.resource)) {
          sendJson(res, 400, {
            error: 'invalid_target',
            error_description: 'resource parameter is required for refresh_token grant',
          });
          return;
        }

        // 严格模拟服务端 refresh token 单次轮换
        record.used = true;
        activeRefreshTokens.delete(rt);

        const issued = issueTokenPair(record.scope, body.resource || record.resource);
        sendJson(res, 200, issued);
        return;
      }

      sendJson(res, 400, {
        error: 'unsupported_grant_type',
        error_description: `Unsupported grant_type: ${grantType}`,
      });
      return;
    }

    if (method === 'POST' && reqUrl.pathname === '/oauth-login/oauth2/introspect') {
      const body = await readFormBody(req);
      const clientAuth = parseClientAuth(req, body);
      introspectCalls.push({
        headers: {
          authorization: req.headers.authorization,
          'content-type': req.headers['content-type'],
        },
        body,
        clientAuth,
      });

      if (
        clientAuth.clientId !== expectedClientId ||
        clientAuth.clientSecret !== expectedClientSecret
      ) {
        sendJson(res, 401, { error: 'invalid_client' });
        return;
      }

      const token = body.token ?? '';
      const claims = activeAccessTokens.get(token);
      if (claims) {
        const exp = typeof claims.exp === 'number' ? claims.exp : 0;
        const isStillValid = exp * 1000 > now();
        sendJson(res, 200, isStillValid ? { active: true, ...claims } : { active: false });
        return;
      }

      const rtRecord = activeRefreshTokens.get(token);
      if (rtRecord && !rtRecord.used) {
        sendJson(res, 200, {
          active: true,
          token_type: 'refresh_token',
          client_id: expectedClientId,
          scope: rtRecord.scope,
          aud: rtRecord.resource,
        });
        return;
      }

      sendJson(res, 200, { active: false });
      return;
    }

    if (method === 'POST' && reqUrl.pathname === '/oauth-login/oauth2/revoke') {
      const body = await readFormBody(req);
      const clientAuth = parseClientAuth(req, body);
      revokeCalls.push({
        headers: {
          authorization: req.headers.authorization,
          'content-type': req.headers['content-type'],
        },
        body,
        clientAuth,
      });

      if (
        clientAuth.clientId !== expectedClientId ||
        clientAuth.clientSecret !== expectedClientSecret
      ) {
        sendJson(res, 401, { error: 'invalid_client' });
        return;
      }

      const token = body.token ?? '';
      activeAccessTokens.delete(token);
      activeRefreshTokens.delete(token);
      sendJson(res, 200, { revoked: true });
      return;
    }

    sendJson(res, 404, { error: 'not_found', path: reqUrl.pathname });
  });

  function issueTokenPair(scope: string, resource: string) {
    tokenSeq += 1;
    const iat = Math.floor(now() / 1000);
    const exp = iat + accessTokenTtlSeconds;
    const claims: Record<string, unknown> = {
      iss: issuer,
      sub: `user_open_${tokenSeq}`,
      identity: 'user',
      entry: 'connector',
      app_id: 'assistant_app_001',
      domain_id: 'domain_ent_888',
      client_id: expectedClientId,
      aud: resource,
      scope,
      iat,
      exp,
      jti: `jti_${tokenSeq}`,
    };
    const accessToken = createUnsignedJwt(claims);
    const refreshToken = `rt_stub_${tokenSeq}_${crypto.randomBytes(6).toString('hex')}`;

    activeAccessTokens.set(accessToken, claims);
    activeRefreshTokens.set(refreshToken, { scope, resource, used: false });
    latestRefreshToken = refreshToken;

    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: accessTokenTtlSeconds,
      scope,
    };
  }

  function issueAppToken(scope: string, resource: string) {
    tokenSeq += 1;
    const iat = Math.floor(now() / 1000);
    const exp = iat + appTokenTtlSeconds;
    const claims: Record<string, unknown> = {
      iss: issuer,
      sub: expectedAppId,
      identity: 'app',
      entry: 'im',
      app_id: expectedAppId,
      domain_id: 'domain_ent_888',
      aud: resource,
      scope,
      iat,
      exp,
      jti: `jti_app_${tokenSeq}`,
    };
    const accessToken = createUnsignedJwt(claims);
    activeAccessTokens.set(accessToken, claims);

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: appTokenTtlSeconds,
      scope,
    };
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
  issuer = `${baseUrl}/oauth-login`;

  return {
    baseUrl,
    issuer,
    endpoints: {
      authorizationEndpoint: `${baseUrl}/oauth-login/oauth2/authorize`,
      tokenEndpoint: `${baseUrl}/oauth-login/oauth2/token`,
      revocationEndpoint: `${baseUrl}/oauth-login/oauth2/revoke`,
      introspectionEndpoint: `${baseUrl}/oauth-login/oauth2/introspect`,
    },
    tokenCalls,
    introspectCalls,
    revokeCalls,
    get wellKnownCallCount() {
      return wellKnownCallCount;
    },
    set wellKnownCallCount(val: number) {
      wellKnownCallCount = val;
    },
    setFailWellKnown(fail: boolean, status = 503) {
      failWellKnown = fail;
      wellKnownStatus = status;
    },
    setRefreshDelayMs(ms: number) {
      refreshDelayMs = ms;
    },
    issueAuthorizationCode(params) {
      const code = `code_${crypto.randomBytes(8).toString('hex')}`;
      authCodes.set(code, {
        code,
        clientId: params.clientId,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        resource: params.resource,
        scope: params.scope,
        used: false,
      });
      return code;
    },
    getCurrentRefreshToken() {
      return latestRefreshToken;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
