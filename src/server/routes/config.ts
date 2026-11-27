import { z, ZodError } from 'zod';
import { listEnvironmentPresets } from '../../config/presets.js';
import type { ConfigStore } from '../../config/store.js';
import type { ProfileConfig } from '../../config/types.js';
import type { ObservabilityBus } from '../../observability/bus.js';
import { HttpError, readJsonBody, sendJson } from '../httpUtils.js';
import type { Router } from '../router.js';

const applyPresetBodySchema = z.object({
  preset: z.enum(['qa', 'prod', 'custom']),
});

function redactProfileForLog(profile: ProfileConfig): Record<string, unknown> {
  return {
    id: profile.id,
    name: profile.name,
    preset: profile.preset,
    endpoints: profile.endpoints,
    assistant: {
      appid: profile.assistant.appid,
      hasAppsecret: Boolean(profile.assistant.appsecret),
    },
    sourceClient: {
      clientId: profile.sourceClient.clientId,
      hasClientSecret: Boolean(profile.sourceClient.clientSecret),
      scope: profile.sourceClient.scope,
      resource: profile.sourceClient.resource,
      redirectUri: profile.sourceClient.redirectUri,
      tokenAuthMethod: profile.sourceClient.tokenAuthMethod,
    },
    llm: {
      baseUrl: profile.llm.baseUrl,
      hasApiKey: Boolean(profile.llm.apiKey),
      model: profile.llm.model,
      timeoutMs: profile.llm.timeoutMs,
    },
    agentSettings: profile.agentSettings,
    connectorSettings: profile.connectorSettings,
    hasConnectorTokens: Boolean(profile.connectorTokens),
  };
}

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

export interface ConfigRouteHooks {
  onActiveProfileChanged?: (profile: ProfileConfig) => void;
}

export function registerConfigRoutes(
  router: Router,
  configStore: ConfigStore,
  observability: ObservabilityBus,
  hooks?: ConfigRouteHooks,
): void {
  router.get('/api/presets', ({ res }) => {
    sendJson(res, 200, {
      presets: listEnvironmentPresets(),
    });
  });

  router.get('/api/config', ({ res }) => {
    const state = configStore.getState();
    sendJson(res, 200, {
      activeProfileId: state.activeProfileId,
      profiles: state.profiles,
      presets: listEnvironmentPresets(),
    });
  });

  router.post('/api/config/profiles', async ({ req, res }) => {
    const body = await readJsonBody(req);
    try {
      const profile = await configStore.createProfile(body as never);
      observability.record({
        type: 'system',
        summary: `已创建配置方案「${profile.name}」`,
        correlationId: profile.id,
        payload: redactProfileForLog(profile),
      });
      sendJson(res, 201, {
        profile,
        activeProfileId: configStore.getState().activeProfileId,
      });
    } catch (error) {
      rethrowValidation(error);
    }
  });

  router.put('/api/config/profiles/:id', async ({ req, res, params }) => {
    const body = await readJsonBody(req);
    try {
      const profile = await configStore.updateProfile(params.id, body as never);
      if (!profile) {
        throw new HttpError(404, `Profile not found: ${params.id}`, 'PROFILE_NOT_FOUND');
      }
      observability.record({
        type: 'system',
        summary: `已更新配置方案「${profile.name}」`,
        correlationId: profile.id,
        payload: redactProfileForLog(profile),
      });
      sendJson(res, 200, { profile });
    } catch (error) {
      rethrowValidation(error);
    }
  });

  router.post('/api/config/profiles/:id/activate', async ({ res, params }) => {
    const profile = await configStore.activateProfile(params.id);
    if (!profile) {
      throw new HttpError(404, `Profile not found: ${params.id}`, 'PROFILE_NOT_FOUND');
    }
    hooks?.onActiveProfileChanged?.(profile);
    observability.record({
      type: 'system',
      summary: `已切换当前激活配置方案为「${profile.name}」`,
      correlationId: profile.id,
      payload: redactProfileForLog(profile),
    });
    sendJson(res, 200, {
      activeProfileId: profile.id,
      profile,
    });
  });

  router.post('/api/config/profiles/:id/apply-preset', async ({ req, res, params }) => {
    const body = await readJsonBody(req);
    let preset: 'qa' | 'prod' | 'custom';
    try {
      preset = applyPresetBodySchema.parse(body).preset;
    } catch (error) {
      rethrowValidation(error);
    }

    const profile = await configStore.applyPreset(params.id, preset);
    if (!profile) {
      throw new HttpError(404, `Profile not found: ${params.id}`, 'PROFILE_NOT_FOUND');
    }
    observability.record({
      type: 'system',
      summary: `已为配置方案「${profile.name}」套用环境预设 ${preset.toUpperCase()}`,
      correlationId: profile.id,
      payload: redactProfileForLog(profile),
    });
    sendJson(res, 200, { profile });
  });

  router.delete('/api/config/profiles/:id', async ({ res, params }) => {
    const existing = configStore.getProfile(params.id);
    const result = await configStore.deleteProfile(params.id);
    if (!result.deleted) {
      if (result.reason === 'NOT_FOUND') {
        throw new HttpError(404, `Profile not found: ${params.id}`, 'PROFILE_NOT_FOUND');
      }
      throw new HttpError(400, 'At least one profile must remain', 'LAST_PROFILE');
    }
    observability.record({
      type: 'system',
      summary: `已删除配置方案「${existing?.name ?? params.id}」`,
      correlationId: params.id,
      payload: {
        deletedProfileId: params.id,
        activeProfileId: result.activeProfileId,
      },
    });
    sendJson(res, 200, {
      deleted: true,
      activeProfileId: result.activeProfileId,
    });
  });
}
