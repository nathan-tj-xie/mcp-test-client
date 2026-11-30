import { z, ZodError } from 'zod';
import type { ConnectorChatService } from '../../connector/chatService.js';
import type { ConnectorMcpService } from '../../connector/mcpService.js';
import type { ConnectorOAuthService } from '../../connector/oauthService.js';
import { HttpError, readJsonBody, sendHtml, sendJson } from '../httpUtils.js';
import type { Router } from '../router.js';

const updateSettingsBodySchema = z.object({
  autoRefresh: z.boolean(),
});

const tokenOperationBodySchema = z.object({
  token: z.string().optional(),
  tokenTypeHint: z.enum(['access_token', 'refresh_token']).optional(),
  clearLocal: z.boolean().optional(),
});

const mcpCallToolBodySchema = z.object({
  name: z.string().trim().min(1, 'MCP 工具名称不能为空'),
  arguments: z.record(z.string(), z.unknown()).optional().default({}),
});

const chatSendMessageBodySchema = z.object({
  message: z.string().trim().min(1, '对话消息不能为空'),
});

function rethrowValidation(error: unknown): never {
  if (error instanceof ZodError) {
    const first = error.issues[0];
    throw new HttpError(
      400,
      first ? `${first.path.join('.') || 'body'}: ${first.message}` : 'Invalid request payload',
      'VALIDATION_ERROR',
    );
  }
  throw error;
}

export function registerConnectorRoutes(
  router: Router,
  connectorOAuth: ConnectorOAuthService,
  connectorMcp: ConnectorMcpService,
  connectorChat: ConnectorChatService,
): void {
  router.get('/api/connector/status', ({ res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    sendJson(res, 200, connectorOAuth.getStatus(profileId));
  });

  router.put('/api/connector/settings', async ({ req, res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    const raw = await readJsonBody(req);
    let parsed: { autoRefresh: boolean };
    try {
      parsed = updateSettingsBodySchema.parse(raw);
    } catch (error) {
      rethrowValidation(error);
    }
    const status = await connectorOAuth.updateSettings(parsed, profileId);
    sendJson(res, 200, status);
  });

  router.post('/api/connector/discover', async ({ res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    const result = await connectorOAuth.discover(profileId);
    sendJson(res, 200, result);
  });

  router.post('/api/connector/oauth/start', async ({ res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    const result = await connectorOAuth.startAuthorization(profileId);
    sendJson(res, 200, result);
  });

  router.post('/api/connector/oauth/refresh', async ({ res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    const result = await connectorOAuth.refreshTokens(profileId);
    sendJson(res, 200, result);
  });

  router.post('/api/connector/oauth/introspect', async ({ req, res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    const raw = await readJsonBody(req);
    let parsed: z.output<typeof tokenOperationBodySchema>;
    try {
      parsed = tokenOperationBodySchema.parse(raw);
    } catch (error) {
      rethrowValidation(error);
    }
    const result = await connectorOAuth.introspectToken(parsed, profileId);
    sendJson(res, 200, result);
  });

  router.post('/api/connector/oauth/revoke', async ({ req, res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    const raw = await readJsonBody(req);
    let parsed: z.output<typeof tokenOperationBodySchema>;
    try {
      parsed = tokenOperationBodySchema.parse(raw);
    } catch (error) {
      rethrowValidation(error);
    }
    const result = await connectorOAuth.revokeToken(parsed, profileId);
    sendJson(res, 200, result);
  });

  router.post('/api/connector/tokens/clear', async ({ res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    const status = await connectorOAuth.clearTokens(profileId);
    sendJson(res, 200, status);
  });

  router.post('/api/connector/token/ensure', async ({ res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    const result = await connectorOAuth.ensureValidAccessToken(profileId);
    sendJson(res, 200, result);
  });

  router.post('/api/connector/mcp/tools/list', async ({ res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    const result = await connectorMcp.listTools(profileId);
    sendJson(res, 200, result);
  });

  router.post('/api/connector/mcp/tools/call', async ({ req, res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    const raw = await readJsonBody(req);
    let parsed: z.output<typeof mcpCallToolBodySchema>;
    try {
      parsed = mcpCallToolBodySchema.parse(raw);
    } catch (error) {
      rethrowValidation(error);
    }
    const result = await connectorMcp.callTool(parsed, profileId);
    sendJson(res, 200, result);
  });

  router.get('/api/connector/chat/history', ({ res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    sendJson(res, 200, connectorChat.getHistory(profileId));
  });

  router.post('/api/connector/chat/messages', async ({ req, res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    const raw = await readJsonBody(req);
    let parsed: z.output<typeof chatSendMessageBodySchema>;
    try {
      parsed = chatSendMessageBodySchema.parse(raw);
    } catch (error) {
      rethrowValidation(error);
    }
    const result = await connectorChat.sendMessage(parsed.message, profileId);
    sendJson(res, 200, result);
  });

  router.delete('/api/connector/chat/history', ({ res, url }) => {
    const profileId = url.searchParams.get('profileId') || undefined;
    sendJson(res, 200, connectorChat.clearHistory(profileId));
  });

  router.get('/oauth/callback', async ({ res, url }) => {
    const result = await connectorOAuth.handleCallback(url);
    sendHtml(res, result.statusCode, result.html);
  });
}
