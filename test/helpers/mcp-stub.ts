import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export interface StubMcpToolCallRecord {
  toolName: string;
  arguments: Record<string, unknown>;
  authorization: string | null;
  meta: Record<string, unknown> | null;
}

export interface StubMcpHttpRequestRecord {
  method: string;
  url: string;
  authorization: string | null;
}

export interface StubMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodTypeAny>;
  handler: (
    args: Record<string, unknown>,
    ctx: {
      authorization: string | null;
      meta: Record<string, unknown> | null;
    },
  ) =>
    | Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>
    | { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
}

export interface StubMcpServerOptions {
  tools: StubMcpToolDefinition[];
  /** 返回 null 表示放行；返回对象则以指定 HTTP 状态拒绝（例如 401 + WWW-Authenticate） */
  authorize?: (params: {
    method: string;
    authorization: string | null;
    rpcMethod: string | null;
  }) => {
    status: number;
    wwwAuthenticate?: string;
    body?: unknown;
  } | null;
}

export interface StubMcpServer {
  readonly baseUrl: string;
  readonly endpoint: string;
  readonly httpRequests: StubMcpHttpRequestRecord[];
  readonly toolCalls: StubMcpToolCallRecord[];
  setAuthorize(fn: StubMcpServerOptions['authorize']): void;
  close(): Promise<void>;
}

/**
 * 本地真实无状态 Streamable HTTP MCP 桩服务（测试接缝 2）
 * 严格按 @modelcontextprotocol/sdk 1.32.2 无状态模式：每次 POST 创建新 McpServer + StreamableHTTPServerTransport，GET/DELETE 返回 405。
 */
export async function startStubMcpServer(options: StubMcpServerOptions): Promise<StubMcpServer> {
  const httpRequests: StubMcpHttpRequestRecord[] = [];
  const toolCalls: StubMcpToolCallRecord[] = [];
  let authorizeFn = options.authorize;

  function createPerRequestMcpServer(): McpServer {
    const server = new McpServer({ name: 'stub-qingtui-mcp', version: '0.1.0' });

    for (const tool of options.tools) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: tool.inputSchema,
        },
        async (args, extra) => {
          const authHeader = extra.requestInfo?.headers['authorization'];
          const authorization =
            typeof authHeader === 'string'
              ? authHeader
              : Array.isArray(authHeader)
                ? authHeader[0] ?? null
                : null;
          const meta =
            extra._meta && typeof extra._meta === 'object'
              ? ({ ...extra._meta } as Record<string, unknown>)
              : null;

          toolCalls.push({
            toolName: tool.name,
            arguments: structuredClone((args ?? {}) as Record<string, unknown>),
            authorization,
            meta,
          });

          return tool.handler((args ?? {}) as Record<string, unknown>, {
            authorization,
            meta,
          });
        },
      );
    }

    return server;
  }

  const server: Server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : null;
    httpRequests.push({
      method,
      url: req.url ?? '/',
      authorization,
    });

    if (req.url !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }

    // 无状态 MCP Server 对 GET/DELETE 返回 405，避免客户端开启挂起的后台 SSE
    if (method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let parsedBody: unknown;
    let rpcMethod: string | null = null;
    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
      if (parsedBody && typeof parsedBody === 'object' && 'method' in parsedBody) {
        const m = (parsedBody as { method?: unknown }).method;
        rpcMethod = typeof m === 'string' ? m : null;
      }
    } catch {
      parsedBody = undefined;
    }

    if (authorizeFn) {
      const rejection = authorizeFn({ method, authorization, rpcMethod });
      if (rejection) {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json; charset=utf-8',
        };
        if (rejection.wwwAuthenticate) {
          headers['WWW-Authenticate'] = rejection.wwwAuthenticate;
        }
        res.writeHead(rejection.status, headers);
        res.end(JSON.stringify(rejection.body ?? { error: 'unauthorized' }));
        return;
      }
    }

    const mcpServer = createPerRequestMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    endpoint: `${baseUrl}/mcp`,
    httpRequests,
    toolCalls,
    setAuthorize(fn) {
      authorizeFn = fn;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
