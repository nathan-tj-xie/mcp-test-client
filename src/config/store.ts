import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ENVIRONMENT_PRESETS } from './presets.js';
import type {
  ConnectorTokenState,
  EnvironmentPresetKey,
  PersistedAppState,
  ProfileConfig,
} from './types.js';

export const DEFAULT_REDIRECT_URI = 'http://127.0.0.1:38080/oauth/callback';
export const DEFAULT_SYSTEM_PROMPT =
  '你是轻推本地测试智能体，请基于可用工具和上下文给出简洁、准确的中文回复。';

const presetKeySchema = z.enum(['qa', 'prod', 'custom']);
const identityModeSchema = z.enum([
  'im_user_only',
  'im_user_with_app_fallback',
  'app_only',
]);
const tokenAuthMethodSchema = z.enum(['client_secret_basic', 'client_secret_post']);

const endpointsSchema = z.object({
  socketUrl: z.string().default(''),
  openApiBaseUrl: z.string().default(''),
  oauthIssuer: z.string().default(''),
  mcpEndpoint: z.string().default(''),
  authorizationEndpoint: z.string().default(''),
  tokenEndpoint: z.string().default(''),
  revocationEndpoint: z.string().default(''),
  introspectionEndpoint: z.string().default(''),
});

const assistantSchema = z.object({
  appid: z.string().default(''),
  appsecret: z.string().default(''),
});

const sourceClientSchema = z.object({
  clientId: z.string().default(''),
  clientSecret: z.string().default(''),
  scope: z.string().default('mcp'),
  resource: z.string().default(''),
  redirectUri: z.string().default(DEFAULT_REDIRECT_URI),
  tokenAuthMethod: tokenAuthMethodSchema.default('client_secret_basic'),
});

const llmSchema = z.object({
  baseUrl: z.string().default('https://api.openai.com/v1'),
  apiKey: z.string().default(''),
  model: z.string().default('gpt-4o-mini'),
  systemPrompt: z.string().default(DEFAULT_SYSTEM_PROMPT),
  timeoutMs: z.number().int().min(1000).max(600000).default(60000),
});

const agentSettingsSchema = z.object({
  identityMode: identityModeSchema.default('im_user_only'),
  whitelistEnabled: z.boolean().default(false),
  streamingEnabled: z.boolean().default(false),
});

const connectorSettingsSchema = z.object({
  autoRefresh: z.boolean().default(true),
});

const connectorTokenStateSchema = z
  .object({
    accessToken: z.string(),
    refreshToken: z.string().nullable().default(null),
    tokenType: z.string().default('Bearer'),
    scope: z.string().default('mcp'),
    resource: z.string().default(''),
    expiresIn: z.number().nullable().default(null),
    issuedAt: z.string(),
    expiresAt: z.string().nullable().default(null),
  })
  .nullable();

const profileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  preset: presetKeySchema,
  endpoints: endpointsSchema,
  assistant: assistantSchema,
  sourceClient: sourceClientSchema,
  llm: llmSchema,
  agentSettings: agentSettingsSchema,
  connectorSettings: connectorSettingsSchema,
  connectorTokens: connectorTokenStateSchema.default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const persistedStateSchema = z.object({
  version: z.literal(1),
  activeProfileId: z.string().min(1),
  profiles: z.array(profileSchema).min(1),
});

export const createProfileInputSchema = z.object({
  name: z.string().trim().min(1, '配置方案名称不能为空'),
  preset: presetKeySchema.default('qa'),
  endpoints: endpointsSchema.partial().optional(),
  assistant: assistantSchema.partial().optional(),
  sourceClient: sourceClientSchema.partial().optional(),
  llm: llmSchema.partial().optional(),
  agentSettings: agentSettingsSchema.partial().optional(),
  connectorSettings: connectorSettingsSchema.partial().optional(),
});

export const updateProfileInputSchema = z.object({
  name: z.string().trim().min(1, '配置方案名称不能为空').optional(),
  preset: presetKeySchema.optional(),
  endpoints: endpointsSchema.partial().optional(),
  assistant: assistantSchema.partial().optional(),
  sourceClient: sourceClientSchema.partial().optional(),
  llm: llmSchema.partial().optional(),
  agentSettings: agentSettingsSchema.partial().optional(),
  connectorSettings: connectorSettingsSchema.partial().optional(),
  connectorTokens: connectorTokenStateSchema.optional(),
});

export type CreateProfileInput = z.input<typeof createProfileInputSchema>;
export type UpdateProfileInput = z.input<typeof updateProfileInputSchema>;

/**
 * 配置与连接器状态持久化存储
 * 使用同目录临时文件 + rename 原子替换，确保异常退出不损坏本地 JSON 文件。
 */
export class ConfigStore {
  readonly filePath: string;
  private readonly now: () => number;
  private state: PersistedAppState | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: { filePath: string; now?: () => number }) {
    this.filePath = options.filePath;
    this.now = options.now ?? (() => Date.now());
  }

  async init(): Promise<PersistedAppState> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = persistedStateSchema.parse(JSON.parse(raw));
      if (!parsed.profiles.some((p) => p.id === parsed.activeProfileId)) {
        parsed.activeProfileId = parsed.profiles[0].id;
      }
      this.state = parsed;
      return this.getState();
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== 'ENOENT') {
        throw error;
      }
      const defaultProfile = this.buildProfile({
        name: 'QA 默认方案',
        preset: 'qa',
      });
      this.state = {
        version: 1,
        activeProfileId: defaultProfile.id,
        profiles: [defaultProfile],
      };
      await this.persist();
      return this.getState();
    }
  }

  getState(): PersistedAppState {
    const state = this.requireState();
    return structuredClone(state);
  }

  listProfiles(): ProfileConfig[] {
    return this.getState().profiles;
  }

  getActiveProfile(): ProfileConfig {
    const state = this.requireState();
    const found =
      state.profiles.find((profile) => profile.id === state.activeProfileId) ??
      state.profiles[0];
    return structuredClone(found);
  }

  getProfile(id: string): ProfileConfig | null {
    const state = this.requireState();
    const found = state.profiles.find((profile) => profile.id === id);
    return found ? structuredClone(found) : null;
  }

  async createProfile(input: CreateProfileInput): Promise<ProfileConfig> {
    const state = this.requireState();
    const parsed = createProfileInputSchema.parse(input);
    const profile = this.buildProfile(parsed);
    state.profiles.push(profile);
    await this.persist();
    return structuredClone(profile);
  }

  async updateProfile(id: string, input: UpdateProfileInput): Promise<ProfileConfig | null> {
    const state = this.requireState();
    const index = state.profiles.findIndex((p) => p.id === id);
    if (index === -1) return null;

    const parsed = updateProfileInputSchema.parse(input);
    const current = state.profiles[index];
    const updated: ProfileConfig = {
      ...current,
      name: parsed.name ?? current.name,
      preset: parsed.preset ?? current.preset,
      endpoints: {
        ...current.endpoints,
        ...(parsed.endpoints ?? {}),
      },
      assistant: {
        ...current.assistant,
        ...(parsed.assistant ?? {}),
      },
      sourceClient: {
        ...current.sourceClient,
        ...(parsed.sourceClient ?? {}),
      },
      llm: {
        ...current.llm,
        ...(parsed.llm ?? {}),
      },
      agentSettings: {
        ...current.agentSettings,
        ...(parsed.agentSettings ?? {}),
      },
      connectorSettings: {
        ...current.connectorSettings,
        ...(parsed.connectorSettings ?? {}),
      },
      connectorTokens:
        parsed.connectorTokens !== undefined
          ? parsed.connectorTokens
          : current.connectorTokens,
      updatedAt: new Date(this.now()).toISOString(),
    };

    state.profiles[index] = updated;
    await this.persist();
    return structuredClone(updated);
  }

  async deleteProfile(id: string): Promise<{ deleted: boolean; reason?: string; activeProfileId?: string }> {
    const state = this.requireState();
    const index = state.profiles.findIndex((p) => p.id === id);
    if (index === -1) {
      return { deleted: false, reason: 'NOT_FOUND' };
    }
    if (state.profiles.length <= 1) {
      return { deleted: false, reason: 'LAST_PROFILE' };
    }

    state.profiles.splice(index, 1);
    if (state.activeProfileId === id) {
      state.activeProfileId = state.profiles[0].id;
    }
    await this.persist();
    return { deleted: true, activeProfileId: state.activeProfileId };
  }

  async activateProfile(id: string): Promise<ProfileConfig | null> {
    const state = this.requireState();
    const found = state.profiles.find((p) => p.id === id);
    if (!found) return null;

    state.activeProfileId = found.id;
    await this.persist();
    return structuredClone(found);
  }

  async applyPreset(id: string, presetKey: EnvironmentPresetKey): Promise<ProfileConfig | null> {
    const state = this.requireState();
    const index = state.profiles.findIndex((p) => p.id === id);
    if (index === -1) return null;

    const current = state.profiles[index];
    const preset = ENVIRONMENT_PRESETS[presetKey];

    const nextEndpoints =
      presetKey === 'custom'
        ? { ...current.endpoints }
        : {
            ...current.endpoints,
            socketUrl: preset.endpoints.socketUrl,
            openApiBaseUrl: preset.endpoints.openApiBaseUrl,
            oauthIssuer: preset.endpoints.oauthIssuer,
            mcpEndpoint: preset.endpoints.mcpEndpoint,
          };

    const nextResource =
      presetKey === 'custom'
        ? current.sourceClient.resource
        : preset.endpoints.mcpEndpoint;

    const updated: ProfileConfig = {
      ...current,
      preset: presetKey,
      endpoints: nextEndpoints,
      sourceClient: {
        ...current.sourceClient,
        resource: nextResource,
      },
      updatedAt: new Date(this.now()).toISOString(),
    };

    state.profiles[index] = updated;
    await this.persist();
    return structuredClone(updated);
  }

  async updateConnectorTokens(
    profileId: string,
    tokens: ConnectorTokenState | null,
  ): Promise<ProfileConfig | null> {
    return this.updateProfile(profileId, { connectorTokens: tokens });
  }

  private buildProfile(input: z.output<typeof createProfileInputSchema>): ProfileConfig {
    const nowIso = new Date(this.now()).toISOString();
    const preset = ENVIRONMENT_PRESETS[input.preset];
    const endpoints = endpointsSchema.parse({
      socketUrl: preset.endpoints.socketUrl,
      openApiBaseUrl: preset.endpoints.openApiBaseUrl,
      oauthIssuer: preset.endpoints.oauthIssuer,
      mcpEndpoint: preset.endpoints.mcpEndpoint,
      ...(input.endpoints ?? {}),
    });

    const sourceClient = sourceClientSchema.parse({
      resource: endpoints.mcpEndpoint,
      ...(input.sourceClient ?? {}),
    });

    return {
      id: crypto.randomUUID(),
      name: input.name,
      preset: input.preset,
      endpoints,
      assistant: assistantSchema.parse(input.assistant ?? {}),
      sourceClient,
      llm: llmSchema.parse(input.llm ?? {}),
      agentSettings: agentSettingsSchema.parse(input.agentSettings ?? {}),
      connectorSettings: connectorSettingsSchema.parse(input.connectorSettings ?? {}),
      connectorTokens: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  private requireState(): PersistedAppState {
    if (!this.state) {
      throw new Error('ConfigStore is not initialized');
    }
    return this.state;
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.requireState(), null, 2);
    const task = this.writeQueue.then(async () => {
      const dir = path.dirname(this.filePath);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tmpPath, `${snapshot}\n`, { encoding: 'utf8', mode: 0o600 });
      await fs.chmod(tmpPath, 0o600);
      await fs.rename(tmpPath, this.filePath);
      await fs.chmod(this.filePath, 0o600);
    });
    this.writeQueue = task.catch(() => {
      // 保持队列可继续执行，错误由当前调用方接收
    });
    return task;
  }
}
