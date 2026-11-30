import type { EnvironmentPreset, EnvironmentPresetKey } from './types.js';

export const ENVIRONMENT_PRESETS: Record<EnvironmentPresetKey, EnvironmentPreset> = {
  qa: {
    key: 'qa',
    label: 'QA',
    description: '轻推 QA 联调环境预设',
    endpoints: {
      socketUrl: 'https://qaqtopen.qingtui.com',
      openApiBaseUrl: 'https://qaqtopen.qingtui.com',
      oauthIssuer: 'https://qaqtopen.qingtui.com/oauth-login',
      mcpEndpoint: 'https://qaqtai.qingtui.com/v2/mcp',
    },
  },
  prod: {
    key: 'prod',
    label: '生产',
    description: '轻推生产环境预设（地址可按需编辑）',
    endpoints: {
      socketUrl: 'https://open.qingtui.com',
      openApiBaseUrl: 'https://open.qingtui.com',
      oauthIssuer: 'https://open.qingtui.com/oauth-login',
      mcpEndpoint: 'https://ai.qingtui.com/v2/mcp',
    },
  },
  custom: {
    key: 'custom',
    label: '自定义',
    description: '自定义联调网关与本地桩服务地址',
    endpoints: {
      socketUrl: '',
      openApiBaseUrl: '',
      oauthIssuer: '',
      mcpEndpoint: '',
    },
  },
};

export function listEnvironmentPresets(): EnvironmentPreset[] {
  return [
    ENVIRONMENT_PRESETS.qa,
    ENVIRONMENT_PRESETS.prod,
    ENVIRONMENT_PRESETS.custom,
  ];
}
