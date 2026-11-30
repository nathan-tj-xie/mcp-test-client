import {
  QingtuiSocketClient,
  type QingtuiApiRequest,
  type QingtuiAuthenticatedData,
  type QingtuiInboundMessage,
  type QingtuiOutboundMessage,
  type QingtuiProxyResponse,
  type QingtuiTokenUpdate,
} from '@qingtui/socket-sdk';

export type SocketStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export interface SocketConnectionState {
  status: SocketStatus;
  authenticated: boolean;
  lastError: string | null;
  openUrl: string | null;
}

export interface SocketConnectOptions {
  appid: string;
  appsecret: string;
  serverUrl: string;
  openUrl: string;
  debug?: boolean;
}

export type Unsubscribe = () => void;

/** 单聊流式占位创建请求（chatType 固定为 "5"） */
export interface StreamPlaceholderRequest {
  chatType: '5';
  questionMsgId: string;
  senderAccountId: string;
  toUser?: string;
}

/** 单聊流式占位创建响应 */
export interface StreamPlaceholderResponse {
  ok: boolean;
  streamMsgId: string | null;
  streamAppMsgId?: string | null;
  rawResponse: QingtuiProxyResponse | null;
  errorMessage: string | null;
}

/** 轻推流式分片状态码：1=增量/保活，2=正常收尾，5=异常中断 */
export type QingtuiStreamChunkStatus = 1 | 2 | 5;

/** 单聊流式分片发送请求 */
export interface StreamChunkRequest {
  chatType: '5';
  streamMsgId: string;
  streamAppMsgId?: string | null;
  questionMsgId: string;
  senderAccountId: string;
  toUser?: string;
  delta: string;
  status: QingtuiStreamChunkStatus;
  seq: number;
}

/** 单聊流式分片发送响应 */
export interface StreamChunkResponse {
  ok: boolean;
  rawResponse: QingtuiProxyResponse | null;
  errorMessage: string | null;
}

/**
 * 轻推长连接传输边界适配器接口（测试接缝 1）
 * 生产环境薄包装 @qingtui/socket-sdk，测试环境可注入内存假实现。
 */
export interface QingtuiSocketAdapter {
  connect(options: SocketConnectOptions): Promise<void>;
  disconnect(): void;
  destroy(): void;
  getStatus(): SocketConnectionState;
  getAccessToken(): string | null;
  getOpenUrl(): string | null;
  sendMessage(message: QingtuiOutboundMessage): Promise<QingtuiProxyResponse>;
  sendApiRequest(request: QingtuiApiRequest): Promise<QingtuiProxyResponse>;
  streamPlaceholder?(request: StreamPlaceholderRequest): Promise<StreamPlaceholderResponse>;
  sendStreamChunk?(request: StreamChunkRequest): Promise<StreamChunkResponse>;
  onStatusChange(listener: (state: SocketConnectionState) => void): Unsubscribe;
  onInboundMessage(listener: (message: QingtuiInboundMessage) => void): Unsubscribe;
  onAuthenticated?(listener: (data: QingtuiAuthenticatedData) => void): Unsubscribe;
  onTokenUpdate?(listener: (token: QingtuiTokenUpdate) => void): Unsubscribe;
}

/**
 * 基于 @qingtui/socket-sdk 的轻推长连接生产实现
 * 固定 eventType: 'event'、maxReconnectAttempts: Infinity、autoAck: true。
 */
export class RealQingtuiSocketAdapter implements QingtuiSocketAdapter {
  private client: QingtuiSocketClient | null = null;
  private desiredConnected = false;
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
    // 切换配置或重新连接前，先彻底销毁旧连接避免泄漏定时器和重复监听
    this.teardownClient();

    this.desiredConnected = true;
    this.updateState({
      status: 'connecting',
      authenticated: false,
      lastError: null,
      openUrl: options.openUrl,
    });

    const client = new QingtuiSocketClient({
      appid: options.appid,
      appsecret: options.appsecret,
      eventType: 'event',
      serverUrl: options.serverUrl,
      openUrl: options.openUrl,
      maxReconnectAttempts: Infinity,
      autoAck: true,
      debug: options.debug ?? false,
    });

    this.client = client;

    client.on('connected', () => {
      if (this.client !== client) return;
      this.updateState({
        status: 'connected',
        lastError: null,
      });
    });

    client.on('authenticated', (data) => {
      if (this.client !== client) return;
      this.updateState({
        status: 'connected',
        authenticated: true,
        lastError: null,
        openUrl: data.baseUrl || options.openUrl,
      });
      for (const listener of this.authenticatedListeners) {
        listener(data);
      }
    });

    client.on('reconnected', () => {
      if (this.client !== client) return;
      this.updateState({
        status: 'connected',
        lastError: null,
      });
    });

    client.on('disconnected', (reason) => {
      if (this.client !== client) return;
      this.updateState({
        status: this.desiredConnected ? 'reconnecting' : 'disconnected',
        authenticated: false,
        lastError: reason || null,
      });
    });

    client.on('heartbeatTimeout', () => {
      if (this.client !== client) return;
      this.updateState({
        status: this.desiredConnected ? 'reconnecting' : 'disconnected',
        authenticated: false,
        lastError: 'Heartbeat timeout',
      });
    });

    client.on('error', (error) => {
      if (this.client !== client) return;
      const errWithCode = error as Error & { code?: unknown };
      const detail = errWithCode.code
        ? `${error.message} (code: ${String(errWithCode.code)})`
        : error.message;
      // SDK 在已连接状态下发送失败也会触发 error，此时保持 connected 状态仅记录最近错误
      if (client.getStatus() === 'connected') {
        this.updateState({ lastError: detail });
        return;
      }
      this.updateState({
        status: this.desiredConnected ? 'reconnecting' : 'error',
        lastError: detail,
      });
    });

    client.on('message', (message) => {
      if (this.client !== client) return;
      for (const listener of this.messageListeners) {
        listener(message);
      }
    });

    client.on('tokenUpdate', (token) => {
      if (this.client !== client) return;
      for (const listener of this.tokenUpdateListeners) {
        listener(token);
      }
    });

    try {
      await client.connect();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.updateState({
        status: this.desiredConnected ? 'reconnecting' : 'error',
        authenticated: false,
        lastError: message,
      });
      throw error;
    }
  }

  disconnect(): void {
    this.desiredConnected = false;
    this.teardownClient();
    this.updateState({
      status: 'disconnected',
      authenticated: false,
      lastError: null,
    });
  }

  destroy(): void {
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
    return this.client?.getAccessToken() ?? null;
  }

  getOpenUrl(): string | null {
    return this.client?.getOpenUrl() ?? this.state.openUrl;
  }

  async sendMessage(message: QingtuiOutboundMessage): Promise<QingtuiProxyResponse> {
    if (!this.client) {
      throw new Error('Socket client is not connected');
    }
    return this.client.sendMessage(message);
  }

  async sendApiRequest(request: QingtuiApiRequest): Promise<QingtuiProxyResponse> {
    if (!this.client) {
      throw new Error('Socket client is not connected');
    }
    return this.client.sendApiRequest(request);
  }

  async streamPlaceholder(request: StreamPlaceholderRequest): Promise<StreamPlaceholderResponse> {
    // 对齐 app-qingtui-msg-proxy / openclaw-nudge 真实流式占位契约
    const payload: QingtuiOutboundMessage = {
      type: 'streamPlaceholder',
      sendType: 'single',
      message: {
        chatType: request.chatType,
        launchMsgId: request.questionMsgId,
        launchAccountId: request.senderAccountId,
        toObjectId: request.toUser ?? request.senderAccountId,
      },
    };

    try {
      const response = await this.sendMessage(payload);
      if (response.success === false) {
        return {
          ok: false,
          streamMsgId: null,
          streamAppMsgId: null,
          rawResponse: response,
          errorMessage: formatProxyError(response),
        };
      }
      const streamMsgId = extractStreamMsgId(response.data);
      const streamAppMsgId = extractStreamAppMsgId(response.data);
      if (!streamMsgId) {
        return {
          ok: false,
          streamMsgId: null,
          streamAppMsgId: null,
          rawResponse: response,
          errorMessage: 'streamPlaceholder response missing stream message id',
        };
      }
      return {
        ok: true,
        streamMsgId,
        streamAppMsgId,
        rawResponse: response,
        errorMessage: null,
      };
    } catch (error) {
      return {
        ok: false,
        streamMsgId: null,
        streamAppMsgId: null,
        rawResponse: null,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async sendStreamChunk(request: StreamChunkRequest): Promise<StreamChunkResponse> {
    // 对齐 app-qingtui-msg-proxy / openclaw-nudge 真实流式分片契约（type: "stream"）
    const payload: QingtuiOutboundMessage = {
      type: 'stream',
      sendType: 'single',
      options: { sendType: 'single' },
      message: {
        toUser: request.toUser ?? request.senderAccountId,
        status: request.status,
        placeholderMsgId: request.streamMsgId,
        placeholderAppMsgId: request.streamAppMsgId ?? '',
        launchMsgId: request.questionMsgId,
        launchAccountId: request.senderAccountId,
        message: request.delta,
      },
    };

    try {
      const response = await this.sendMessage(payload);
      const ok = response.success !== false;
      return {
        ok,
        rawResponse: response,
        errorMessage: ok ? null : formatProxyError(response),
      };
    } catch (error) {
      return {
        ok: false,
        rawResponse: null,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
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

  private teardownClient(): void {
    if (this.client) {
      const oldClient = this.client;
      this.client = null;
      oldClient.destroy();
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

function formatProxyError(response: QingtuiProxyResponse): string {
  if (response.error?.errmsg) {
    return response.error.errcode !== undefined
      ? `${response.error.errmsg} (errcode: ${response.error.errcode})`
      : response.error.errmsg;
  }
  return 'Proxy returned success: false';
}

function extractStreamAppMsgId(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const candidates = [record.appMsgId, record.app_msg_id, record.placeholderAppMsgId];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return null;
}

function extractStreamMsgId(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const candidates = [
    record.stream_msg_id,
    record.streamMsgId,
    record.msg_id,
    record.msgId,
    record.stream_id,
    record.streamId,
    record.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return null;
}
