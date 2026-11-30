import type { QingtuiMcpClient } from '../mcp/client.js';
import type { ObservabilityBus } from '../observability/bus.js';
import { HttpError } from '../server/httpUtils.js';
import type { ConnectorOAuthService } from './oauthService.js';
import type {
  ConnectorMcpAuthRequiredInfo,
  ConnectorMcpCallToolResult,
  ConnectorMcpChannel,
  ConnectorMcpListToolsResult,
  ConnectorMcpObservabilityContext,
} from './types.js';

export const CONNECTOR_TOKEN_SOURCE = 'connector_user_token' as const;
export const CONNECTOR_TOKEN_SOURCE_LABEL = '连接器用户身份令牌' as const;

const CHANNEL_LABEL_MAP: Record<ConnectorMcpChannel, string> = {
  connector_debug: '连接器原始工具调试',
  connector_chat: '连接器网页对话',
};

export interface ConnectorMcpServiceOptions {
  connectorOAuth: ConnectorOAuthService;
  mcpClient: QingtuiMcpClient;
  observability: ObservabilityBus;
}

export interface ResolvedConnectorMcpContext {
  profileId: string;
  endpoint: string;
  accessToken: string;
  tokenRefreshed: boolean;
}

/**
 * 连接器测试台 MCP 调用服务
 * 复用共享无状态 Streamable HTTP MCP 客户端，调用前按自动刷新开关确保连接器用户身份令牌有效，
 * 并将全部调用明细同步推送至全链路实时观测面板。
 */
export class ConnectorMcpService {
  private readonly connectorOAuth: ConnectorOAuthService;
  private readonly mcpClient: QingtuiMcpClient;
  private readonly observability: ObservabilityBus;

  constructor(options: ConnectorMcpServiceOptions) {
    this.connectorOAuth = options.connectorOAuth;
    this.mcpClient = options.mcpClient;
    this.observability = options.observability;
  }

  /**
   * 解析当前连接器方案的 MCP 端点与有效用户身份令牌（供原始调试与后续网页对话共享）
   */
  async resolveContext(profileId?: string): Promise<ResolvedConnectorMcpContext> {
    const profile = this.connectorOAuth.getProfile(profileId);
    const ensured = await this.connectorOAuth.ensureValidAccessToken(profile.id);
    if (!ensured.accessToken || !ensured.tokenState) {
      throw new HttpError(
        400,
        'Connector user identity token is missing; complete OAuth authorization first',
        'MISSING_CONNECTOR_TOKEN',
        '当前方案暂无连接器用户身份令牌，请先完成连接器授权',
      );
    }

    const endpoint =
      profile.sourceClient.resource.trim() ||
      profile.endpoints.mcpEndpoint.trim() ||
      ensured.tokenState.resource.trim();
    if (!endpoint) {
      throw new HttpError(
        400,
        'Target MCP resource or MCP endpoint is not configured',
        'MISSING_MCP_ENDPOINT',
        '未配置目标 MCP resource 或轻推 MCP Server 地址',
      );
    }

    return {
      profileId: profile.id,
      endpoint,
      accessToken: ensured.accessToken,
      tokenRefreshed: ensured.refreshed,
    };
  }

  async listTools(
    profileId?: string,
    obsContext?: ConnectorMcpObservabilityContext,
  ): Promise<ConnectorMcpListToolsResult> {
    const ctx = await this.resolveContext(profileId);
    const channel: ConnectorMcpChannel = obsContext?.channel ?? 'connector_debug';
    const channelLabel = CHANNEL_LABEL_MAP[channel];
    const sourceTag =
      channel === 'connector_chat'
        ? `${channelLabel}·${CONNECTOR_TOKEN_SOURCE_LABEL}`
        : CONNECTOR_TOKEN_SOURCE_LABEL;

    const result = await this.mcpClient.listTools({
      endpoint: ctx.endpoint,
      token: ctx.accessToken,
    });

    const errorCode = result.isUnauthorized ? 'HTTP_401' : null;
    const hint = result.isUnauthorized
      ? '连接器用户身份令牌无效或已过期（HTTP 401）。可手动点击「刷新令牌（Refresh）」续期，或重新发起连接器授权。'
      : null;

    this.observability.record({
      type: 'mcp',
      summary: result.ok
        ? `MCP tools/list 成功（${result.tools.length} 个工具，来源=${sourceTag}${ctx.tokenRefreshed ? '，已自动刷新' : ''}）`
        : `MCP tools/list 失败（HTTP ${result.httpStatus ?? 'N/A'}，来源=${sourceTag}${result.isUnauthorized ? '，令牌无效或已过期' : ''}）`,
      correlationId: obsContext?.correlationId ?? ctx.profileId,
      payload: {
        operation: 'tools/list',
        channel,
        channelLabel,
        source: CONNECTOR_TOKEN_SOURCE,
        sourceLabel: CONNECTOR_TOKEN_SOURCE_LABEL,
        tokenSource: CONNECTOR_TOKEN_SOURCE,
        identity: 'user',
        identityMode: CONNECTOR_TOKEN_SOURCE,
        profileId: ctx.profileId,
        endpoint: ctx.endpoint,
        tokenRefreshed: ctx.tokenRefreshed,
        toolName: null,
        arguments: null,
        _meta: null,
        httpStatus: result.httpStatus,
        wwwAuthenticate: result.wwwAuthenticate,
        isError: !result.ok,
        isUnauthorized: result.isUnauthorized,
        errorCode,
        errorDetail: null,
        durationMs: result.durationMs,
        toolNames: result.tools.map((t) => t.name),
        raw: result.raw,
      },
    });

    return {
      ok: result.ok,
      endpoint: ctx.endpoint,
      tokenSource: CONNECTOR_TOKEN_SOURCE,
      tokenSourceLabel: CONNECTOR_TOKEN_SOURCE_LABEL,
      tokenRefreshed: ctx.tokenRefreshed,
      tools: result.tools,
      httpStatus: result.httpStatus,
      wwwAuthenticate: result.wwwAuthenticate,
      isUnauthorized: result.isUnauthorized,
      errorCode,
      errorMessage: result.errorMessage,
      hint,
      durationMs: result.durationMs,
      raw: result.raw,
    };
  }

  async callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    profileId?: string,
    obsContext?: ConnectorMcpObservabilityContext,
  ): Promise<ConnectorMcpCallToolResult> {
    const toolName = params.name.trim();
    if (!toolName) {
      throw new HttpError(400, 'MCP tool name is required', 'INVALID_TOOL_NAME', 'MCP 工具名称不能为空');
    }
    const toolArgs = params.arguments ?? {};

    const ctx = await this.resolveContext(profileId);
    const channel: ConnectorMcpChannel = obsContext?.channel ?? 'connector_debug';
    const channelLabel = CHANNEL_LABEL_MAP[channel];
    const sourceTag =
      channel === 'connector_chat'
        ? `${channelLabel}·${CONNECTOR_TOKEN_SOURCE_LABEL}`
        : CONNECTOR_TOKEN_SOURCE_LABEL;

    const result = await this.mcpClient.callTool({
      endpoint: ctx.endpoint,
      token: ctx.accessToken,
      name: toolName,
      arguments: toolArgs,
    });

    const errorCode = result.isUnauthorized
      ? 'HTTP_401'
      : result.errorDetail?.error_code ?? null;

    const authRequired: ConnectorMcpAuthRequiredInfo | null =
      errorCode === 'USER_NOT_AUTHORIZED' &&
      (result.errorDetail?.auth_url || result.errorDetail?.auth_message)
        ? {
            authUrl: result.errorDetail.auth_url ?? '',
            authMessage:
              result.errorDetail.auth_message ??
              result.errorDetail.message ??
              '当前用户尚未完成该工具所需授权，请打开授权链接完成授权后重试。',
            missingPermissions: result.errorDetail.missing_permissions,
            firstAuth: result.errorDetail.first_auth,
          }
        : null;

    const hint = buildDiagnosticHint(errorCode, result.isUnauthorized);

    this.observability.record({
      type: 'mcp',
      summary: result.ok
        ? `MCP 工具调用成功：${toolName}（HTTP ${result.httpStatus ?? 200}，${result.durationMs}ms，来源=${sourceTag}${ctx.tokenRefreshed ? '，已自动刷新' : ''}）`
        : `MCP 工具调用失败：${toolName}（HTTP ${result.httpStatus ?? 'N/A'}${errorCode ? `，${errorCode}` : ''}，来源=${sourceTag}）`,
      correlationId: obsContext?.correlationId ?? ctx.profileId,
      payload: {
        operation: 'tools/call',
        channel,
        channelLabel,
        source: CONNECTOR_TOKEN_SOURCE,
        sourceLabel: CONNECTOR_TOKEN_SOURCE_LABEL,
        tokenSource: CONNECTOR_TOKEN_SOURCE,
        identity: 'user',
        identityMode: CONNECTOR_TOKEN_SOURCE,
        profileId: ctx.profileId,
        endpoint: ctx.endpoint,
        tokenRefreshed: ctx.tokenRefreshed,
        toolName,
        arguments: toolArgs,
        _meta: null,
        httpStatus: result.httpStatus,
        wwwAuthenticate: result.wwwAuthenticate,
        isError: result.isError,
        isUnauthorized: result.isUnauthorized,
        errorCode,
        errorDetail: result.errorDetail,
        durationMs: result.durationMs,
        raw: result.raw,
      },
    });

    return {
      ok: result.ok,
      endpoint: ctx.endpoint,
      tokenSource: CONNECTOR_TOKEN_SOURCE,
      tokenSourceLabel: CONNECTOR_TOKEN_SOURCE_LABEL,
      tokenRefreshed: ctx.tokenRefreshed,
      toolName,
      arguments: toolArgs,
      isError: result.isError,
      isUnauthorized: result.isUnauthorized,
      httpStatus: result.httpStatus,
      wwwAuthenticate: result.wwwAuthenticate,
      contentText: result.contentText,
      errorCode,
      errorDetail: result.errorDetail,
      errorMessage: result.errorMessage,
      hint,
      authRequired,
      durationMs: result.durationMs,
      raw: result.raw,
    };
  }
}

function buildDiagnosticHint(errorCode: string | null, isUnauthorized: boolean): string | null {
  if (isUnauthorized || errorCode === 'HTTP_401') {
    return '连接器用户身份令牌无效或已过期（HTTP 401）。可手动点击「刷新令牌（Refresh）」续期，或重新发起连接器授权。';
  }
  switch (errorCode) {
    case 'USER_NOT_AUTHORIZED':
      return '当前用户尚未授予该工具所需权限，请点击授权链接完成外部补授权后，点击「授权完成后重试本次调用」。';
    case 'RATE_LIMITED':
      return '触发轻推 MCP 工具频次限制（RATE_LIMITED），请稍后重试或检查频控策略。';
    case 'IDENTITY_NOT_SUPPORTED':
      return '当前工具不支持以用户身份调用（IDENTITY_NOT_SUPPORTED），请确认该工具是否仅支持应用身份。';
    case 'USER_NOT_IN_VISIBLE_SCOPE':
      return '当前授权用户不在该助理的可见范围内（USER_NOT_IN_VISIBLE_SCOPE），请检查助理可见范围配置。';
    default:
      return null;
  }
}
