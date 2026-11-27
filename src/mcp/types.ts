export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/**
 * 轻推 MCP 工具返回 isError: true 时，内嵌 JSON 解析出的结构化业务错误字段
 */
export interface QingtuiMcpErrorDetail {
  error_code: string | null;
  message: string | null;
  missing_permissions: string[];
  auth_url: string | null;
  auth_message: string | null;
  first_auth: boolean | null;
  rawParsed: Record<string, unknown> | null;
}

export interface McpListToolsOptions {
  endpoint: string;
  token: string;
  timeoutMs?: number;
}

export interface McpListToolsResult {
  ok: boolean;
  tools: McpToolDefinition[];
  httpStatus: number | null;
  wwwAuthenticate: string | null;
  isUnauthorized: boolean;
  errorMessage: string | null;
  durationMs: number;
  raw: unknown;
}

export interface McpCallToolOptions {
  endpoint: string;
  token: string;
  name: string;
  arguments: Record<string, unknown>;
  meta?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface McpCallToolResult {
  ok: boolean;
  isError: boolean;
  isUnauthorized: boolean;
  httpStatus: number | null;
  wwwAuthenticate: string | null;
  contentText: string;
  errorDetail: QingtuiMcpErrorDetail | null;
  errorMessage: string | null;
  durationMs: number;
  raw: unknown;
}
