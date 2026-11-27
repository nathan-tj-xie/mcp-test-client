import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OpenAiToolDefinition } from '../llm/types.js';
import type {
  McpCallToolOptions,
  McpCallToolResult,
  McpListToolsOptions,
  McpListToolsResult,
  McpToolDefinition,
  QingtuiMcpErrorDetail,
} from './types.js';

export const DEFAULT_MCP_TIMEOUT_MS = 30_000;

interface CapturedHttpInfo {
  status: number;
  wwwAuthenticate: string | null;
}

/**
 * 将 MCP 工具定义列表映射为 OpenAI Chat Completions tools（function calling）格式
 */
export function mcpToolsToOpenAiTools(tools: McpToolDefinition[]): OpenAiToolDefinition[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parameters:
        tool.inputSchema && typeof tool.inputSchema === 'object'
          ? tool.inputSchema
          : { type: 'object', properties: {} },
    },
  }));
}

/**
 * 解析轻推 MCP 工具 isError: true 响应中的结构化业务错误 JSON
 */
export function parseQingtuiMcpError(contentText: string): QingtuiMcpErrorDetail {
  const trimmed = contentText.trim();
  const parsedObj = tryExtractJsonObject(trimmed);

  if (!parsedObj) {
    return {
      error_code: null,
      message: trimmed || null,
      missing_permissions: [],
      auth_url: null,
      auth_message: null,
      first_auth: null,
      rawParsed: null,
    };
  }

  return {
    error_code: asNullableString(parsedObj.error_code),
    message: asNullableString(parsedObj.message),
    missing_permissions: asStringArray(parsedObj.missing_permissions),
    auth_url: asNullableString(parsedObj.auth_url),
    auth_message: asNullableString(parsedObj.auth_message),
    first_auth: typeof parsedObj.first_auth === 'boolean' ? parsedObj.first_auth : null,
    rawParsed: parsedObj,
  };
}

/**
 * 共享无状态 Streamable HTTP MCP 客户端（供测试智能体、连接器测试台原始调试与网页对话复用）
 * 每次调用创建独立 Client + StreamableHTTPClientTransport，不跨请求复用不同用户或身份状态。
 */
export class QingtuiMcpClient {
  private readonly now: () => number;
  private readonly clientName: string;
  private readonly clientVersion: string;

  constructor(options?: { now?: () => number; clientName?: string; clientVersion?: string }) {
    this.now = options?.now ?? (() => Date.now());
    this.clientName = options?.clientName ?? 'mcp-test-client';
    this.clientVersion = options?.clientVersion ?? '0.1.0';
  }

  async listTools(options: McpListToolsOptions): Promise<McpListToolsResult> {
    const startedAt = this.now();
    const timeoutMs = options.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const tracker = createHttpTracker();

    const transport = this.createTransport(options.endpoint, options.token, tracker.fetch);
    const client = new Client({ name: this.clientName, version: this.clientVersion });

    try {
      await client.connect(transport, { timeout: timeoutMs });
      const raw = await client.listTools(undefined, { timeout: timeoutMs });
      const tools: McpToolDefinition[] = Array.isArray(raw.tools)
        ? raw.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema:
              tool.inputSchema && typeof tool.inputSchema === 'object'
                ? (tool.inputSchema as Record<string, unknown>)
                : { type: 'object', properties: {} },
          }))
        : [];

      const http = tracker.getFinalHttp(false);
      return {
        ok: true,
        tools,
        httpStatus: http.status,
        wwwAuthenticate: http.wwwAuthenticate,
        isUnauthorized: false,
        errorMessage: null,
        durationMs: Math.max(0, this.now() - startedAt),
        raw,
      };
    } catch (error) {
      const failure = extractTransportFailure(error, tracker);
      return {
        ok: false,
        tools: [],
        httpStatus: failure.httpStatus,
        wwwAuthenticate: failure.wwwAuthenticate,
        isUnauthorized: failure.isUnauthorized,
        errorMessage: failure.errorMessage,
        durationMs: Math.max(0, this.now() - startedAt),
        raw: failure.raw,
      };
    } finally {
      await safeCloseClient(client);
    }
  }

  async callTool(options: McpCallToolOptions): Promise<McpCallToolResult> {
    const startedAt = this.now();
    const timeoutMs = options.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const tracker = createHttpTracker();

    const transport = this.createTransport(options.endpoint, options.token, tracker.fetch);
    const client = new Client({ name: this.clientName, version: this.clientVersion });

    try {
      await client.connect(transport, { timeout: timeoutMs });

      const hasMeta = Boolean(options.meta && Object.keys(options.meta).length > 0);
      // 严格按 @modelcontextprotocol/sdk 契约：_meta 必须置于 callTool 第一个参数 params 内
      const params = {
        name: options.name,
        arguments: options.arguments ?? {},
        ...(hasMeta ? { _meta: options.meta } : {}),
      };

      const raw = await client.callTool(params, undefined, { timeout: timeoutMs });
      const contentText = extractToolResultText(raw);
      const isError = Boolean((raw as { isError?: unknown })?.isError);
      const errorDetail = isError ? parseQingtuiMcpError(contentText) : null;
      const http = tracker.getFinalHttp(false);

      return {
        ok: !isError,
        isError,
        isUnauthorized: false,
        httpStatus: http.status,
        wwwAuthenticate: http.wwwAuthenticate,
        contentText,
        errorDetail,
        errorMessage: isError ? errorDetail?.message || contentText || 'MCP tool returned isError' : null,
        durationMs: Math.max(0, this.now() - startedAt),
        raw,
      };
    } catch (error) {
      const failure = extractTransportFailure(error, tracker);
      return {
        ok: false,
        isError: true,
        isUnauthorized: failure.isUnauthorized,
        httpStatus: failure.httpStatus,
        wwwAuthenticate: failure.wwwAuthenticate,
        contentText: failure.errorMessage,
        errorDetail: null,
        errorMessage: failure.errorMessage,
        durationMs: Math.max(0, this.now() - startedAt),
        raw: failure.raw,
      };
    } finally {
      await safeCloseClient(client);
    }
  }

  private createTransport(
    endpoint: string,
    token: string,
    customFetch: typeof fetch,
  ): StreamableHTTPClientTransport {
    const trimmedEndpoint = endpoint.trim();
    if (!trimmedEndpoint) {
      throw new Error('MCP endpoint is not configured');
    }
    const transport = new StreamableHTTPClientTransport(new URL(trimmedEndpoint), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      fetch: customFetch,
    });
    // 静默忽略无状态服务端在后台 GET SSE 或关闭连接时的非关键传输噪音
    transport.onerror = () => {};
    return transport;
  }
}

function createHttpTracker(): {
  fetch: typeof fetch;
  getFinalHttp(preferError: boolean): { status: number | null; wwwAuthenticate: string | null };
} {
  let lastPostHttp: CapturedHttpInfo | null = null;
  let lastErrorHttp: CapturedHttpInfo | null = null;

  const customFetch: typeof fetch = async (input, init) => {
    const method = (
      init?.method ??
      (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();

    const response = await fetch(input, init);
    const info: CapturedHttpInfo = {
      status: response.status,
      wwwAuthenticate: response.headers.get('www-authenticate'),
    };

    if (method === 'POST') {
      lastPostHttp = info;
      if (!response.ok) {
        lastErrorHttp = info;
      }
    } else if (!response.ok && response.status !== 405) {
      lastErrorHttp = info;
    }

    return response;
  };

  return {
    fetch: customFetch,
    getFinalHttp(preferError: boolean) {
      if (preferError && lastErrorHttp) {
        return { status: lastErrorHttp.status, wwwAuthenticate: lastErrorHttp.wwwAuthenticate };
      }
      if (lastPostHttp) {
        return { status: lastPostHttp.status, wwwAuthenticate: lastPostHttp.wwwAuthenticate };
      }
      if (lastErrorHttp) {
        return { status: lastErrorHttp.status, wwwAuthenticate: lastErrorHttp.wwwAuthenticate };
      }
      return { status: null, wwwAuthenticate: null };
    },
  };
}

function extractTransportFailure(
  error: unknown,
  tracker: ReturnType<typeof createHttpTracker>,
): {
  httpStatus: number | null;
  wwwAuthenticate: string | null;
  isUnauthorized: boolean;
  errorMessage: string;
  raw: Record<string, unknown>;
} {
  const tracked = tracker.getFinalHttp(true);
  const statusFromErr =
    error instanceof StreamableHTTPError && typeof error.code === 'number'
      ? error.code
      : null;
  const httpStatus = statusFromErr ?? tracked.status;
  const wwwAuthenticate = tracked.wwwAuthenticate;
  const isUnauthorized = httpStatus === 401;
  const errorMessage = error instanceof Error ? error.message : String(error);

  return {
    httpStatus,
    wwwAuthenticate,
    isUnauthorized,
    errorMessage,
    raw: {
      error: errorMessage,
      httpStatus,
      wwwAuthenticate,
    },
  };
}

async function safeCloseClient(client: Client): Promise<void> {
  try {
    await client.close();
  } catch {
    // 忽略关闭阶段清理异常
  }
}

function extractToolResultText(raw: unknown): string {
  if (!raw || typeof raw !== 'object') {
    return typeof raw === 'string' ? raw : '';
  }
  const content = (raw as { content?: unknown }).content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const typed = item as { type?: unknown; text?: unknown };
      if (typed.type === 'text' && typeof typed.text === 'string') {
        texts.push(typed.text);
      } else {
        texts.push(JSON.stringify(item));
      }
    }
    if (texts.length > 0) {
      return texts.join('\n');
    }
  }
  const structured = (raw as { structuredContent?: unknown }).structuredContent;
  if (structured !== undefined) {
    return JSON.stringify(structured);
  }
  return JSON.stringify(raw);
}

function tryExtractJsonObject(text: string): Record<string, unknown> | null {
  if (!text) return null;
  const direct = tryParseObject(text);
  if (direct) return direct;

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return tryParseObject(text.slice(firstBrace, lastBrace + 1));
  }
  return null;
}

function tryParseObject(candidate: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}
