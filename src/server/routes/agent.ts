import { z, ZodError } from 'zod';
import { AgentValidationError, type AgentService } from '../../agent/service.js';
import { HttpError, readJsonBody, sendJson } from '../httpUtils.js';
import type { Router } from '../router.js';

const connectBodySchema = z
  .object({
    profileId: z.string().min(1).optional(),
  })
  .optional();

const updateSettingsBodySchema = z.object({
  identityMode: z
    .enum(['im_user_only', 'im_user_with_app_fallback', 'app_only'])
    .optional(),
  whitelistEnabled: z.boolean().optional(),
  streamingEnabled: z.boolean().optional(),
});

export function registerAgentRoutes(router: Router, agentService: AgentService): void {
  router.get('/api/agent/status', ({ res }) => {
    sendJson(res, 200, agentService.getStatus());
  });

  router.post('/api/agent/connect', async ({ req, res }) => {
    const rawBody = await readJsonBody(req);
    let profileId: string | undefined;
    try {
      const parsed = connectBodySchema.parse(
        rawBody && typeof rawBody === 'object' && Object.keys(rawBody).length > 0
          ? rawBody
          : undefined,
      );
      profileId = parsed?.profileId;
    } catch (error) {
      if (error instanceof ZodError) {
        throw new HttpError(400, error.issues[0]?.message ?? 'Invalid request', 'VALIDATION_ERROR');
      }
      throw error;
    }

    try {
      const status = await agentService.connect(profileId);
      sendJson(res, 200, status);
    } catch (error) {
      if (error instanceof AgentValidationError) {
        const statusCode = error.code === 'PROFILE_NOT_FOUND' ? 404 : 400;
        throw new HttpError(statusCode, error.message, error.code);
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new HttpError(502, `连接轻推消息代理失败：${message}`, 'SOCKET_CONNECT_FAILED');
    }
  });

  router.post('/api/agent/disconnect', ({ res }) => {
    const status = agentService.disconnect();
    sendJson(res, 200, status);
  });

  router.put('/api/agent/settings', async ({ req, res }) => {
    const rawBody = await readJsonBody(req);
    let patch: z.output<typeof updateSettingsBodySchema>;
    try {
      patch = updateSettingsBodySchema.parse(rawBody);
    } catch (error) {
      if (error instanceof ZodError) {
        throw new HttpError(400, error.issues[0]?.message ?? 'Invalid settings', 'VALIDATION_ERROR');
      }
      throw error;
    }

    const status = await agentService.updateSettings(patch);
    sendJson(res, 200, status);
  });

  router.post('/api/agent/whitelist/refresh', async ({ res }) => {
    const status = await agentService.refreshWhitelist();
    sendJson(res, 200, status);
  });

  router.delete('/api/agent/app-token', ({ res }) => {
    const status = agentService.clearAppTokenCache();
    sendJson(res, 200, status);
  });

  router.get('/api/agent/sessions', ({ res }) => {
    sendJson(res, 200, {
      sessions: agentService.listSessions(),
    });
  });

  router.delete('/api/agent/sessions', ({ res }) => {
    const clearedCount = agentService.clearAllSessions();
    sendJson(res, 200, {
      clearedCount,
      sessions: agentService.listSessions(),
    });
  });

  router.delete('/api/agent/sessions/:sessionKey', ({ res, params }) => {
    const existed = agentService.clearSession(params.sessionKey);
    sendJson(res, 200, {
      cleared: existed,
      sessionKey: params.sessionKey,
      sessions: agentService.listSessions(),
    });
  });

  router.get('/api/agent/pending-auth', ({ res }) => {
    sendJson(res, 200, {
      pendingAuthRequests: agentService.listPendingAuthRequests(),
    });
  });

  router.delete('/api/agent/pending-auth', ({ res }) => {
    const clearedCount = agentService.clearAllPendingAuthRequests();
    sendJson(res, 200, {
      clearedCount,
      pendingAuthRequests: agentService.listPendingAuthRequests(),
    });
  });

  router.delete('/api/agent/pending-auth/:eventId', ({ res, params }) => {
    const existed = agentService.clearPendingAuthRequest(params.eventId);
    sendJson(res, 200, {
      cleared: existed,
      originalEventId: params.eventId,
      pendingAuthRequests: agentService.listPendingAuthRequests(),
    });
  });
}
