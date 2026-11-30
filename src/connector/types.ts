import type { DecodedJwtResult } from '../auth/jwt.js';
import type { ConnectorTokenState, TokenAuthMethod } from '../config/types.js';
import type { McpToolDefinition, QingtuiMcpErrorDetail } from '../mcp/types.js';

export type EndpointSource = 'override' | 'discovered' | 'unset';

export interface ResolvedEndpoint {
  url: string;
  source: EndpointSource;
}

export interface ResolvedOAuthEndpoints {
  issuer: string;
  authorizationEndpoint: ResolvedEndpoint;
  tokenEndpoint: ResolvedEndpoint;
  revocationEndpoint: ResolvedEndpoint;
  introspectionEndpoint: ResolvedEndpoint;
}

export interface OAuthAuthorizationServerMetadata {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  revocation_endpoint?: string;
  introspection_endpoint?: string;
  response_types_supported?: string[];
  grant_types_supported?: string[];
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
  [key: string]: unknown;
}

export interface OAuthHttpExchangeRecord {
  request: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: Record<string, string> | string | null;
  };
  response: {
    status: number;
    ok: boolean;
    headers: Record<string, string>;
    body: unknown;
    rawText: string;
  };
  durationMs: number;
}

export interface DiscoveryResult {
  issuer: string;
  discoveryUrl: string;
  metadata: OAuthAuthorizationServerMetadata;
  endpoints: ResolvedOAuthEndpoints;
  fetchedAt: string;
  exchange: OAuthHttpExchangeRecord;
}

export interface ConnectorTokenStatusView {
  tokenState: ConnectorTokenState | null;
  decodedAccessToken: DecodedJwtResult | null;
  expiresAtMs: number | null;
  remainingSeconds: number | null;
  isExpired: boolean | null;
  needsRefresh: boolean;
}

export interface ConnectorStatusSnapshot {
  profileId: string;
  profileName: string;
  sourceClient: {
    clientId: string;
    hasClientSecret: boolean;
    scope: string;
    resource: string;
    redirectUri: string;
    tokenAuthMethod: TokenAuthMethod;
  };
  autoRefresh: boolean;
  endpoints: ResolvedOAuthEndpoints;
  discovery: {
    cached: boolean;
    fetchedAt: string | null;
    metadata: OAuthAuthorizationServerMetadata | null;
    lastError: string | null;
  };
  tokens: ConnectorTokenStatusView;
  pendingAuthCount: number;
}

export interface StartAuthorizationResult {
  authorizationUrl: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  redirectUri: string;
  resource: string;
  scope: string;
  expiresAt: string;
  endpoints: ResolvedOAuthEndpoints;
}

export interface CallbackHandleResult {
  statusCode: number;
  html: string;
  outcome: 'success' | 'cancelled' | 'error';
}

export interface RefreshTokenResult {
  tokenState: ConnectorTokenState;
  tokens: ConnectorTokenStatusView;
  exchange: OAuthHttpExchangeRecord;
}

export interface EnsureValidTokenResult {
  refreshed: boolean;
  accessToken: string | null;
  tokenState: ConnectorTokenState | null;
  decodedAccessToken: DecodedJwtResult | null;
  remainingSeconds: number | null;
  isExpired: boolean | null;
}

export type TokenTypeHint = 'access_token' | 'refresh_token';

export interface TokenOperationResult {
  tokenTypeHint: TokenTypeHint;
  exchange: OAuthHttpExchangeRecord;
}

export interface ConnectorMcpListToolsResult {
  ok: boolean;
  endpoint: string;
  tokenSource: 'connector_user_token';
  tokenSourceLabel: '连接器用户身份令牌';
  tokenRefreshed: boolean;
  tools: McpToolDefinition[];
  httpStatus: number | null;
  wwwAuthenticate: string | null;
  isUnauthorized: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  hint: string | null;
  durationMs: number;
  raw: unknown;
}

export interface ConnectorMcpAuthRequiredInfo {
  authUrl: string;
  authMessage: string;
  missingPermissions: string[];
  firstAuth: boolean | null;
}

export interface ConnectorMcpCallToolResult {
  ok: boolean;
  endpoint: string;
  tokenSource: 'connector_user_token';
  tokenSourceLabel: '连接器用户身份令牌';
  tokenRefreshed: boolean;
  toolName: string;
  arguments: Record<string, unknown>;
  isError: boolean;
  isUnauthorized: boolean;
  httpStatus: number | null;
  wwwAuthenticate: string | null;
  contentText: string;
  errorCode: string | null;
  errorDetail: QingtuiMcpErrorDetail | null;
  errorMessage: string | null;
  hint: string | null;
  authRequired: ConnectorMcpAuthRequiredInfo | null;
  durationMs: number;
  raw: unknown;
}



