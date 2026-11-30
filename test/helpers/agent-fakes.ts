import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  QingtuiApiRequest,
  QingtuiAuthenticatedData,
  QingtuiInboundMessage,
  QingtuiOutboundMessage,
  QingtuiProxyResponse,
  QingtuiTokenUpdate,
} from '@qingtui/socket-sdk';
import type { TimerScheduler } from '../../src/agent/streamSender.js';
import type {
  QingtuiSocketAdapter,
  SocketConnectOptions,
  SocketConnectionState,
  StreamChunkRequest,
  StreamChunkResponse,
  StreamPlaceholderRequest,
  StreamPlaceholderResponse,
  Unsubscribe,
} from '../../src/socket/adapter.js';

/**
 * 内存假轻推长连接适配器（测试接缝 1）
 * 支持模拟建连、认证、断线重连、推送入站事件并记录全部出站调用。
 */
export class FakeQingtuiSocketAdapter implements QingtuiSocketAdapter {
  readonly connectCalls: SocketConnectOptions[] = [];
  readonly sentMessages: QingtuiOutboundMessage[] = [];
  readonly sentApiRequests: QingtuiApiRequest[] = [];
  readonly streamPlaceholderCalls: StreamPlaceholderRequest[] = [];
  readonly streamChunkCalls: StreamChunkRequest[] = [];
  disconnectCount = 0;
  destroyCount = 0;

  nextConnectError: Error | null = null;
  autoAuthenticateOnConnect = true;
  initialAccessToken: string | null = 'socket-access-token-initial';
  sendMessageHandler:
    | ((message: QingtuiOutboundMessage) => Promise<QingtuiProxyResponse> | QingtuiProxyResponse)
    | null = null;
  streamPlaceholderHandler:
    | ((
        request: StreamPlaceholderRequest,
      ) => Promise<StreamPlaceholderResponse> | StreamPlaceholderResponse)
    | null = null;
  sendStreamChunkHandler:
    | ((request: StreamChunkRequest) => Promise<StreamChunkResponse> | StreamChunkResponse)
    | null = null;

  private accessToken: string | null = null;
  private state: SocketConnectionState = {
    status: 'disconnected',
    authenticated: false,
    lastError: null,
    openUrl: null,
  };

  private readonly statusListeners = new Set<(state: SocketConnectionState) => void>();
  private readonly messageListeners = new Set<(message: QingtuiInboundMessage) => void>();
  private readonly authenticatedListeners = new Set<(data: QingtuiAuthenticatedData) => void>();
  private readonly tokenUpdateListeners = new Set<(token: QingtuiTokenUpdate) => void>();

  async connect(options: SocketConnectOptions): Promise<void> {
    this.connectCalls.push({ ...options });
    this.updateState({
      status: 'connecting',
      authenticated: false,
      lastError: null,
      openUrl: options.openUrl,
    });

    if (this.nextConnectError) {
      const error = this.nextConnectError;
      this.nextConnectError = null;
      this.updateState({
        status: 'reconnecting',
        authenticated: false,
        lastError: error.message,
      });
      throw error;
    }

    this.updateState({
      status: 'connected',
      authenticated: false,
      lastError: null,
      openUrl: options.openUrl,
    });

    if (this.autoAuthenticateOnConnect) {
      this.simulateAuthenticated(this.initialAccessToken, options.openUrl);
    }
  }

  disconnect(): void {
    this.disconnectCount += 1;
    this.accessToken = null;
    this.updateState({
      status: 'disconnected',
      authenticated: false,
      lastError: null,
    });
  }

  destroy(): void {
    this.destroyCount += 1;
    this.disconnect();
    this.statusListeners.clear();
    this.messageListeners.clear();
    this.authenticatedListeners.clear();
    this.tokenUpdateListeners.clear();
  }

  getStatus(): SocketConnectionState {
    return { ...this.state };
  }

  getAccessToken(): string | null {
    return this.accessToken;
  }

  getOpenUrl(): string | null {
    return this.state.openUrl;
  }

  async sendMessage(message: QingtuiOutboundMessage): Promise<QingtuiProxyResponse> {
    this.sentMessages.push(structuredClone(message));
    if (this.sendMessageHandler) {
      return this.sendMessageHandler(message);
    }
    return { success: true, data: { msg_id: `out-${this.sentMessages.length}` } };
  }

  async sendApiRequest(request: QingtuiApiRequest): Promise<QingtuiProxyResponse> {
    this.sentApiRequests.push(structuredClone(request));
    return { success: true, data: {} };
  }

  async streamPlaceholder(request: StreamPlaceholderRequest): Promise<StreamPlaceholderResponse> {
    const cloned = structuredClone(request);
    this.streamPlaceholderCalls.push(cloned);
    if (this.streamPlaceholderHandler) {
      return this.streamPlaceholderHandler(cloned);
    }
    const streamMsgId = `stream-msg-${this.streamPlaceholderCalls.length}`;
    return {
      ok: true,
      streamMsgId,
      rawResponse: { success: true, data: { stream_msg_id: streamMsgId } },
      errorMessage: null,
    };
  }

  async sendStreamChunk(request: StreamChunkRequest): Promise<StreamChunkResponse> {
    const cloned = structuredClone(request);
    this.streamChunkCalls.push(cloned);
    if (this.sendStreamChunkHandler) {
      return this.sendStreamChunkHandler(cloned);
    }
    return {
      ok: true,
      rawResponse: { success: true, data: { seq: request.seq, status: request.status } },
      errorMessage: null,
    };
  }

  onStatusChange(listener: (state: SocketConnectionState) => void): Unsubscribe {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  onInboundMessage(listener: (message: QingtuiInboundMessage) => void): Unsubscribe {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onAuthenticated(listener: (data: QingtuiAuthenticatedData) => void): Unsubscribe {
    this.authenticatedListeners.add(listener);
    return () => {
      this.authenticatedListeners.delete(listener);
    };
  }

  onTokenUpdate(listener: (token: QingtuiTokenUpdate) => void): Unsubscribe {
    this.tokenUpdateListeners.add(listener);
    return () => {
      this.tokenUpdateListeners.delete(listener);
    };
  }

  // 测试控制方法：模拟外部事件与状态变更
  simulateAuthenticated(accessToken: string | null, baseUrl?: string): void {
    this.accessToken = accessToken;
    const resolvedBaseUrl = baseUrl ?? this.state.openUrl ?? '';
    this.updateState({
      status: 'connected',
      authenticated: true,
      lastError: null,
      openUrl: resolvedBaseUrl || this.state.openUrl,
    });
    if (accessToken !== null) {
      const data: QingtuiAuthenticatedData = {
        accessToken,
        baseUrl: resolvedBaseUrl,
      };
      for (const listener of this.authenticatedListeners) {
        listener(data);
      }
    }
  }

  simulateDisconnect(reason = 'transport close'): void {
    this.updateState({
      status: 'reconnecting',
      authenticated: false,
      lastError: reason,
    });
  }

  simulateReconnect(accessToken?: string | null): void {
    this.updateState({
      status: 'connected',
      authenticated: false,
      lastError: null,
    });
    const nextToken = accessToken === undefined ? this.initialAccessToken : accessToken;
    this.simulateAuthenticated(nextToken, this.state.openUrl ?? undefined);
  }

  simulateTokenUpdate(accessToken: string): void {
    this.accessToken = accessToken;
    for (const listener of this.tokenUpdateListeners) {
      listener({ access_token: accessToken });
    }
  }

  pushInbound(message: QingtuiInboundMessage): void {
    for (const listener of this.messageListeners) {
      listener(structuredClone(message));
    }
  }

  private updateState(patch: Partial<SocketConnectionState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    const snapshot = { ...this.state };
    for (const listener of this.statusListeners) {
      listener(snapshot);
    }
  }
}

export interface StubHttpServer {
  baseUrl: string;
  close(): Promise<void>;
}

/**
 * 启动本地真实 HTTP 协议桩服务（测试接缝 2）
 */
export async function startStubHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, bodyText: string) => Promise<void> | void,
): Promise<StubHttpServer> {
  const server: Server = http.createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      }
      const bodyText = Buffer.concat(chunks).toString('utf8');
      await handler(req, res, bodyText);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
      }
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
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
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

/**
 * 轮询等待异步条件成立（用于等待入站消息异步处理完毕）
 */
export async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

interface ScheduledFakeTimer {
  id: number;
  runAt: number;
  delayMs: number;
  callback: () => void;
}

/**
 * 确定性虚拟时钟与定时器调度器（供流式 700ms 节流与 15s 保活测试使用）
 */
export class FakeClock {
  private currentTimeMs: number;
  private nextId = 1;
  private readonly pending = new Map<number, ScheduledFakeTimer>();
  readonly scheduledDelays: number[] = [];

  constructor(initialTimeMs = Date.UTC(2026, 4, 1, 12, 0, 0)) {
    this.currentTimeMs = initialTimeMs;
  }

  readonly now = (): number => this.currentTimeMs;

  readonly timers: TimerScheduler = {
    setTimeout: (callback: () => void, delayMs: number): unknown => {
      const id = this.nextId;
      this.nextId += 1;
      const safeDelay = Math.max(0, delayMs);
      this.scheduledDelays.push(safeDelay);
      this.pending.set(id, {
        id,
        runAt: this.currentTimeMs + safeDelay,
        delayMs: safeDelay,
        callback,
      });
      return id;
    },
    clearTimeout: (handle: unknown): void => {
      if (typeof handle === 'number') {
        this.pending.delete(handle);
      }
    },
  };

  pendingTimerCount(): number {
    return this.pending.size;
  }

  pendingDelays(): number[] {
    return [...this.pending.values()]
      .sort((a, b) => a.runAt - b.runAt || a.id - b.id)
      .map((entry) => entry.delayMs);
  }

  async advanceBy(ms: number): Promise<void> {
    const targetTime = this.currentTimeMs + Math.max(0, ms);
    while (true) {
      let nextTimer: ScheduledFakeTimer | null = null;
      for (const entry of this.pending.values()) {
        if (entry.runAt <= targetTime) {
          if (
            !nextTimer ||
            entry.runAt < nextTimer.runAt ||
            (entry.runAt === nextTimer.runAt && entry.id < nextTimer.id)
          ) {
            nextTimer = entry;
          }
        }
      }
      if (!nextTimer) {
        break;
      }
      this.pending.delete(nextTimer.id);
      this.currentTimeMs = nextTimer.runAt;
      nextTimer.callback();
      // 让触发后的异步队列（如串行 sendStreamChunk 后的保活重排）先完成微任务结算
      await flushMicrotasks();
    }
    this.currentTimeMs = targetTime;
    await flushMicrotasks();
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}
