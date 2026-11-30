import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentService } from '../agent/service.js';
import type { TimerScheduler } from '../agent/streamSender.js';
import { ConfigStore } from '../config/store.js';
import { ConnectorChatService } from '../connector/chatService.js';
import { ConnectorMcpService } from '../connector/mcpService.js';
import { ConnectorOAuthService } from '../connector/oauthService.js';
import { QingtuiMcpClient } from '../mcp/client.js';
import {
  DEFAULT_MAX_OBSERVABILITY_EVENTS,
  ObservabilityBus,
} from '../observability/bus.js';
import {
  RealQingtuiSocketAdapter,
  type QingtuiSocketAdapter,
} from '../socket/adapter.js';
import { HttpError, sendHtml, sendJson, serveStaticFile } from './httpUtils.js';
import { Router } from './router.js';
import { registerAgentRoutes } from './routes/agent.js';
import { registerConfigRoutes } from './routes/config.js';
import { registerConnectorRoutes } from './routes/connector.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerObservabilityRoutes } from './routes/observability.js';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 38080;

export function getDefaultStateFilePath(): string {
  return path.resolve(process.cwd(), '.mcp-test-client', 'state.json');
}

function getDefaultPublicDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  // 兼容直接源码路径与编译后的 dist/src/server 路径
  const candidateFromDist = path.resolve(currentDir, '../../../public');
  const candidateFromSrc = path.resolve(currentDir, '../../public');
  return currentDir.includes(`${path.sep}dist${path.sep}`)
    ? candidateFromDist
    : candidateFromSrc;
}

export interface CreateAppOptions {
  host?: string;
  port?: number;
  stateFilePath?: string;
  socketAdapter?: QingtuiSocketAdapter;
  now?: () => number;
  timers?: TimerScheduler;
  publicDir?: string;
  maxObservabilityEvents?: number;
}

export interface AppAddress {
  host: string;
  port: number;
  baseUrl: string;
}

export interface AppInstance {
  readonly router: Router;
  readonly configStore: ConfigStore;
  readonly observability: ObservabilityBus;
  readonly socketAdapter: QingtuiSocketAdapter;
  readonly mcpClient: QingtuiMcpClient;
  readonly connectorOAuth: ConnectorOAuthService;
  readonly connectorMcp: ConnectorMcpService;
  readonly connectorChat: ConnectorChatService;
  readonly agentService: AgentService;
  readonly now: () => number;
  start(): Promise<AppAddress>;
  close(): Promise<void>;
  getAddress(): AppAddress | null;
}

export function createApp(options: CreateAppOptions = {}): AppInstance {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const now = options.now ?? (() => Date.now());
  const stateFilePath = options.stateFilePath ?? getDefaultStateFilePath();
  const publicDir = options.publicDir ?? getDefaultPublicDir();

  const configStore = new ConfigStore({ filePath: stateFilePath, now });
  const observability = new ObservabilityBus({
    maxEvents: options.maxObservabilityEvents ?? DEFAULT_MAX_OBSERVABILITY_EVENTS,
    now,
  });
  const socketAdapter = options.socketAdapter ?? new RealQingtuiSocketAdapter();
  const mcpClient = new QingtuiMcpClient({ now });
  const connectorOAuth = new ConnectorOAuthService({
    configStore,
    observability,
    now,
  });
  const connectorMcp = new ConnectorMcpService({
    connectorOAuth,
    mcpClient,
    observability,
  });
  const connectorChat = new ConnectorChatService({
    connectorOAuth,
    connectorMcp,
    observability,
    now,
  });
  const agentService = new AgentService({
    configStore,
    observability,
    socketAdapter,
    mcpClient,
    now,
    timers: options.timers,
  });
  const router = new Router();

  let server: Server | null = null;
  let address: AppAddress | null = null;
  const activeCloseHooks = new Set<() => void>();

  const registerCloseHook = (hook: () => void): (() => void) => {
    activeCloseHooks.add(hook);
    return () => {
      activeCloseHooks.delete(hook);
    };
  };

  registerHealthRoutes(router, now);
  registerConfigRoutes(router, configStore, observability, {
    onActiveProfileChanged: (profile) => {
      agentService.handleActiveProfileChanged(profile);
    },
  });
  registerAgentRoutes(router, agentService);
  registerConnectorRoutes(router, connectorOAuth, connectorMcp, connectorChat);
  registerObservabilityRoutes(router, observability, now, registerCloseHook);

  const requestHandler: http.RequestListener = async (req, res) => {
    try {
      const hostHeader = req.headers.host ?? `${host}:${port}`;
      const url = new URL(req.url ?? '/', `http://${hostHeader}`);

      const handled = await router.dispatch(req, res, url);
      if (handled) {
        return;
      }

      if (
        (req.method ?? 'GET').toUpperCase() === 'GET' &&
        connectorOAuth.isCustomCallbackPath(url.pathname)
      ) {
        const result = await connectorOAuth.handleCallback(url);
        sendHtml(res, result.statusCode, result.html);
        return;
      }

      if ((req.method ?? 'GET').toUpperCase() === 'GET') {
        const served = await serveStaticFile(publicDir, url.pathname, res);
        if (served) {
          return;
        }
      }

      sendJson(res, 404, {
        error: {
          code: 'NOT_FOUND',
          message: `Route not found: ${req.method} ${url.pathname}`,
        },
      });
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(res, error.statusCode, {
          error: {
            code: error.code,
            message: error.userMessage,
          },
        });
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      sendJson(res, 500, {
        error: {
          code: 'INTERNAL_ERROR',
          message,
        },
      });
    }
  };

  return {
    router,
    configStore,
    observability,
    socketAdapter,
    mcpClient,
    connectorOAuth,
    connectorMcp,
    connectorChat,
    agentService,
    now,
    getAddress() {
      return address;
    },
    async start(): Promise<AppAddress> {
      if (server && address) {
        return address;
      }

      await configStore.init();

      server = http.createServer(requestHandler);
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(port, host, () => {
          server!.off('error', reject);
          resolve();
        });
      });

      const bound = server.address() as AddressInfo;
      address = {
        host,
        port: bound.port,
        baseUrl: `http://${host}:${bound.port}`,
      };

      observability.record({
        type: 'system',
        summary: `服务已启动，监听 ${address.baseUrl}`,
        payload: {
          host: address.host,
          port: address.port,
          stateFilePath,
          activeProfileId: configStore.getState().activeProfileId,
        },
      });

      return address;
    },
    async close(): Promise<void> {
      for (const hook of activeCloseHooks) {
        hook();
      }
      activeCloseHooks.clear();
      agentService.dispose();
      socketAdapter.destroy();

      if (!server) return;
      const current = server;
      server = null;
      address = null;

      current.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        current.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
