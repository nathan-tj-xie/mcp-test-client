export type EnvironmentPresetKey = 'qa' | 'prod' | 'custom';

export type AgentIdentityMode =
  | 'im_user_only'
  | 'im_user_with_app_fallback'
  | 'app_only';

export type TokenAuthMethod = 'client_secret_basic' | 'client_secret_post';

export interface EnvironmentEndpoints {
  socketUrl: string;
  openApiBaseUrl: string;
  oauthIssuer: string;
  mcpEndpoint: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  introspectionEndpoint: string;
}

export interface EnvironmentPreset {
  key: EnvironmentPresetKey;
  label: string;
  description: string;
  endpoints: {
    socketUrl: string;
    openApiBaseUrl: string;
    oauthIssuer: string;
    mcpEndpoint: string;
  };
}

/** 助理凭证配置 */
export interface AssistantCredentials {
  appid: string;
  appsecret: string;
}

/** 来源客户端凭证与连接器参数配置 */
export interface SourceClientConfig {
  clientId: string;
  clientSecret: string;
  scope: string;
  resource: string;
  redirectUri: string;
  tokenAuthMethod: TokenAuthMethod;
}

/** OpenAI 兼容模型配置（测试智能体与连接器测试台共享） */
export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  timeoutMs: number;
}

/** 测试智能体运行偏好 */
export interface AgentSettings {
  identityMode: AgentIdentityMode;
  whitelistEnabled: boolean;
  streamingEnabled: boolean;
}

/** 连接器测试台运行偏好 */
export interface ConnectorSettings {
  autoRefresh: boolean;
}

/** 连接器测试台持久化令牌状态（用户身份令牌与刷新令牌） */
export interface ConnectorTokenState {
  accessToken: string;
  refreshToken: string | null;
  tokenType: string;
  scope: string;
  resource: string;
  expiresIn: number | null;
  issuedAt: string;
  expiresAt: string | null;
}

export interface ProfileConfig {
  id: string;
  name: string;
  preset: EnvironmentPresetKey;
  endpoints: EnvironmentEndpoints;
  assistant: AssistantCredentials;
  sourceClient: SourceClientConfig;
  llm: LlmConfig;
  agentSettings: AgentSettings;
  connectorSettings: ConnectorSettings;
  connectorTokens: ConnectorTokenState | null;
  createdAt: string;
  updatedAt: string;
}

export interface PersistedAppState {
  version: 1;
  activeProfileId: string;
  profiles: ProfileConfig[];
}
