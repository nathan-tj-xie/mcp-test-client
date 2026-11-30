import type { QingtuiInboundMessage } from '@qingtui/socket-sdk';
import {
  AppTokenManager,
  type AppTokenCacheSnapshot,
} from '../auth/appTokenManager.js';
import { decodeJwt, type DecodedJwtResult } from '../auth/jwt.js';
import type { ConfigStore } from '../config/store.js';
import type { AgentIdentityMode, AgentSettings, ProfileConfig } from '../config/types.js';
import { OpenAiCompatibleClient } from '../llm/client.js';
import { DEFAULT_MAX_TOOL_ROUNDS, runToolCallingLoop } from '../llm/toolLoop.js';
import type { ChatMessage, OpenAiToolDefinition } from '../llm/types.js';
import { mcpToolsToOpenAiTools, QingtuiMcpClient } from '../mcp/client.js';
import type { ObservabilityBus } from '../observability/bus.js';
import type {
  QingtuiSocketAdapter,
  SocketConnectionState,
  Unsubscribe,
} from '../socket/adapter.js';
import { SlidingEventDeduper } from './dedup.js';
import { parseInboundMessage, type ParsedChatInboundEvent } from './inbound.js';
import { sendTextReply, type ReplyTarget } from './outbound.js';
import { AgentSessionManager, type AgentSessionSummary } from './sessions.js';
import {
  checkSingleChatStreamEligibility,
  DEFAULT_TIMER_SCHEDULER,
  QingtuiStreamSender,
  type TimerScheduler,
} from './streamSender.js';
import { VisibilityWhitelistManager, type WhitelistSnapshot } from './whitelist.js';

export type McpTokenSource = 'im_user_token' | 'app_client_credentials';

export interface InboundUserTokenSnapshot {
  eventId: string | null;
  sessionKey: string;
  senderId: string;
  chatType: 'direct' | 'group';
  receivedAt: string;
  tokenPreview: string;
  decoded: DecodedJwtResult;
}

export interface AgentConnectionSnapshot extends SocketConnectionState {
  profileId: string;
  profileName: string;
  appid: string;
  socketUrl: string;
  connectedAt: string | null;
}

export interface AgentStatusSnapshot {
  connection: AgentConnectionSnapshot;
  settings: AgentSettings;
  whitelist: WhitelistSnapshot;
  sessions: AgentSessionSummary[];
  lastInboundUserToken: InboundUserTokenSnapshot | null;
  appTokenCache: AppTokenCacheSnapshot;
}

export class AgentValidationError extends Error {
  readonly code: string;

  constructor(message: string, code = 'AGENT_VALIDATION_ERROR') {
    super(message);
    this.code = code;
  }
}

export interface AgentServiceOptions {
  configStore: ConfigStore;
  observability: ObservabilityBus;
  socketAdapter: QingtuiSocketAdapter;
  llmClient?: OpenAiCompatibleClient;
  mcpClient?: QingtuiMcpClient;
  appTokenManager?: AppTokenManager;
  now?: () => number;
  timers?: TimerScheduler;
}

interface StoredInboundUserToken {
  eventId: string | null;
  sessionKey: string;
  senderId: string;
  chatType: 'direct' | 'group';
  receivedAt: string;
  rawToken: string;
}

interface ResolvedMcpInvocationAuth {
  token: string;
  identity: 'user' | 'app';
  tokenSource: McpTokenSource;
  identityMode: AgentIdentityMode;
}

/**
 * 测试智能体核心服务
 * 负责维护单个活跃助理的轻推长连接生命周期、入站消息调度、会话记忆与回复。
 */
export class AgentService {
  private readonly configStore: ConfigStore;
  private readonly observability: ObservabilityBus;
  private readonly socketAdapter: QingtuiSocketAdapter;
  private readonly llmClient: OpenAiCompatibleClient;
  private readonly mcpClient: QingtuiMcpClient;
  private readonly appTokenManager: AppTokenManager;
  private readonly deduper: SlidingEventDeduper;
  private readonly sessions: AgentSessionManager;
  private readonly whitelist: VisibilityWhitelistManager;
  private readonly now: () => number;
  private readonly timers: TimerScheduler;
  private readonly activeStreamSenders = new Set<QingtuiStreamSender>();
  private readonly unsubscribes: Unsubscribe[] = [];

  private connectedProfileId: string | null = null;
  private connectedAt: string | null = null;
  private lastObservedStatus: string | null = null;
  private previousSocketStatus: SocketConnectionState['status'] = 'disconnected';
  private lastInboundUserToken: StoredInboundUserToken | null = null;

  constructor(options: AgentServiceOptions) {
    this.configStore = options.configStore;
    this.observability = options.observability;
    this.socketAdapter = options.socketAdapter;
    this.now = options.now ?? (() => Date.now());
    this.timers = options.timers ?? DEFAULT_TIMER_SCHEDULER;
    this.llmClient = options.llmClient ?? new OpenAiCompatibleClient({ now: this.now });
    this.mcpClient = options.mcpClient ?? new QingtuiMcpClient({ now: this.now });
    this.appTokenManager =
      options.appTokenManager ??
      new AppTokenManager({
        observability: this.observability,
        now: this.now,
      });
    this.deduper = new SlidingEventDeduper({ now: this.now });
    this.sessions = new AgentSessionManager({ now: this.now });
    this.whitelist = new VisibilityWhitelistManager({
      observability: this.observability,
      now: this.now,
    });

    this.unsubscribes.push(
      this.socketAdapter.onStatusChange((state) => {
        this.handleSocketStatusChange(state);
      }),
    );

    this.unsubscribes.push(
      this.socketAdapter.onInboundMessage((raw) => {
        void this.handleInboundMessage(raw);
      }),
    );

    if (this.socketAdapter.onAuthenticated) {
      this.unsubscribes.push(
        this.socketAdapter.onAuthenticated((data) => {
          this.observability.record({
            type: 'socket',
            summary: '助理长连接认证成功',
            correlationId: this.connectedProfileId ?? undefined,
            payload: {
              baseUrl: data.baseUrl,
              hasAccessToken: Boolean(data.accessToken),
            },
          });
          // 建连与重连认证完成后，若已开启可见范围白名单则自动刷新
          const profile = this.getEffectiveProfile();
          if (profile.agentSettings.whitelistEnabled) {
            void this.syncWhitelistNow();
            this.whitelist.startAutoRefresh(() => this.syncWhitelistNow());
          }
        }),
      );
    }

    if (this.socketAdapter.onTokenUpdate) {
      this.unsubscribes.push(
        this.socketAdapter.onTokenUpdate((token) => {
          this.observability.record({
            type: 'socket',
            summary: '助理长连接访问令牌已更新',
            correlationId: this.connectedProfileId ?? undefined,
            payload: {
              hasAccessToken: Boolean(token.access_token),
            },
          });
        }),
      );
    }
  }

  getStatus(): AgentStatusSnapshot {
    const profile = this.configStore.getActiveProfile();
    const socketState = this.socketAdapter.getStatus();

    return {
      connection: {
        ...socketState,
        profileId: profile.id,
        profileName: profile.name,
        appid: profile.assistant.appid,
        socketUrl: profile.endpoints.socketUrl,
        connectedAt: socketState.status === 'connected' ? this.connectedAt : null,
      },
      settings: { ...profile.agentSettings },
      whitelist: this.whitelist.getSnapshot(profile.agentSettings.whitelistEnabled),
      sessions: this.sessions.listSummaries(),
      lastInboundUserToken: this.lastInboundUserToken
        ? {
            eventId: this.lastInboundUserToken.eventId,
            sessionKey: this.lastInboundUserToken.sessionKey,
            senderId: this.lastInboundUserToken.senderId,
            chatType: this.lastInboundUserToken.chatType,
            receivedAt: this.lastInboundUserToken.receivedAt,
            tokenPreview: maskTokenPreview(this.lastInboundUserToken.rawToken),
            decoded: decodeJwt(this.lastInboundUserToken.rawToken, this.now),
          }
        : null,
      appTokenCache: this.appTokenManager.getCacheSnapshot(profile),
    };
  }

  clearAppTokenCache(): AgentStatusSnapshot {
    const profile = this.configStore.getActiveProfile();
    const removed = this.appTokenManager.invalidate(profile);
    this.observability.record({
      type: 'token',
      summary: `已清除应用身份令牌本地缓存（移除 ${removed} 条）`,
      correlationId: profile.id,
      payload: {
        source: 'app_client_credentials',
        action: 'clear_cache',
        removed,
      },
    });
    return this.getStatus();
  }

  async updateSettings(patch: Partial<AgentSettings>): Promise<AgentStatusSnapshot> {
    const activeProfile = this.configStore.getActiveProfile();
    const prevWhitelistEnabled = activeProfile.agentSettings.whitelistEnabled;
    const updated = await this.configStore.updateProfile(activeProfile.id, {
      agentSettings: patch,
    });
    if (!updated) {
      throw new AgentValidationError(
        `Profile not found: ${activeProfile.id}`,
        'PROFILE_NOT_FOUND',
      );
    }

    this.observability.record({
      type: 'system',
      summary: `已更新测试智能体运行设置（身份模式：${formatIdentityMode(updated.agentSettings.identityMode)}，单聊流式回复：${updated.agentSettings.streamingEnabled ? '开启' : '关闭'}，白名单过滤：${updated.agentSettings.whitelistEnabled ? '开启' : '关闭'}）`,
      correlationId: updated.id,
      payload: updated.agentSettings,
    });

    if (updated.agentSettings.whitelistEnabled) {
      if (!prevWhitelistEnabled || !this.whitelist.isSynced()) {
        await this.syncWhitelistNow();
      }
      if (this.isSocketActive()) {
        this.whitelist.startAutoRefresh(() => this.syncWhitelistNow());
      }
    } else if (prevWhitelistEnabled) {
      this.whitelist.stopAutoRefresh();
    }

    return this.getStatus();
  }

  async refreshWhitelist(): Promise<AgentStatusSnapshot> {
    await this.syncWhitelistNow();
    return this.getStatus();
  }

  listSessions(): AgentSessionSummary[] {
    return this.sessions.listSummaries();
  }

  clearSession(sessionKey: string): boolean {
    const existed = this.sessions.clearSession(sessionKey);
    this.observability.record({
      type: 'system',
      summary: existed ? `已清空会话记忆：${sessionKey}` : `请求清空会话记忆（会话不存在）：${sessionKey}`,
      correlationId: sessionKey,
      payload: { sessionKey, existed },
    });
    return existed;
  }

  clearAllSessions(): number {
    const count = this.sessions.clearAll();
    this.observability.record({
      type: 'system',
      summary: `已清空全部测试智能体会话记忆（共 ${count} 个会话）`,
      payload: { clearedCount: count },
    });
    return count;
  }

  async connect(profileId?: string): Promise<AgentStatusSnapshot> {
    const profile = profileId
      ? this.configStore.getProfile(profileId)
      : this.configStore.getActiveProfile();

    if (!profile) {
      throw new AgentValidationError(`Profile not found: ${profileId}`, 'PROFILE_NOT_FOUND');
    }

    this.validateAssistantConfig(profile);

    // 进程内仅维持 1 个活跃助理连接；切换或手动重连前先释放旧连接与白名单定时器
    this.whitelist.reset();
    if (this.isSocketActive()) {
      this.socketAdapter.disconnect();
    }

    this.connectedProfileId = profile.id;
    this.connectedAt = null;

    this.observability.record({
      type: 'socket',
      summary: `开始建立助理长连接（appid: ${profile.assistant.appid}）`,
      correlationId: profile.id,
      payload: {
        profileId: profile.id,
        profileName: profile.name,
        appid: profile.assistant.appid,
        socketUrl: profile.endpoints.socketUrl,
        openUrl: profile.endpoints.openApiBaseUrl,
      },
    });

    try {
      await this.socketAdapter.connect({
        appid: profile.assistant.appid.trim(),
        appsecret: profile.assistant.appsecret.trim(),
        serverUrl: profile.endpoints.socketUrl.trim(),
        openUrl: profile.endpoints.openApiBaseUrl.trim(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.observability.record({
        type: 'socket',
        summary: `助理长连接首次握手失败，将保持自动重连：${message}`,
        correlationId: profile.id,
        payload: {
          appid: profile.assistant.appid,
          socketUrl: profile.endpoints.socketUrl,
          error: message,
        },
      });
      throw error;
    }

    if (profile.agentSettings.whitelistEnabled) {
      if (!this.whitelist.isSynced()) {
        await this.syncWhitelistNow();
      }
      this.whitelist.startAutoRefresh(() => this.syncWhitelistNow());
    }

    return this.getStatus();
  }

  disconnect(reason = '手动断开助理长连接'): AgentStatusSnapshot {
    const prevProfileId = this.connectedProfileId;
    const wasActive = this.isSocketActive();
    this.connectedProfileId = null;
    this.connectedAt = null;
    this.deduper.clear();
    this.whitelist.reset();

    if (wasActive) {
      this.socketAdapter.disconnect();
      this.observability.record({
        type: 'socket',
        summary: reason,
        correlationId: prevProfileId ?? undefined,
        payload: { reason },
      });
    }

    return this.getStatus();
  }

  handleActiveProfileChanged(nextProfile: ProfileConfig): void {
    if (
      this.connectedProfileId &&
      this.connectedProfileId !== nextProfile.id &&
      this.isSocketActive()
    ) {
      this.disconnect(`切换激活配置方案为「${nextProfile.name}」，已自动断开旧助理长连接`);
    }
  }

  dispose(): void {
    this.connectedProfileId = null;
    this.connectedAt = null;
    this.whitelist.reset();
    for (const sender of this.activeStreamSenders) {
      sender.dispose();
    }
    this.activeStreamSenders.clear();
    while (this.unsubscribes.length > 0) {
      const unsubscribe = this.unsubscribes.pop();
      unsubscribe?.();
    }
  }

  private async handleInboundMessage(raw: QingtuiInboundMessage): Promise<void> {
    const outerEventId =
      typeof raw.event_id === 'string' && raw.event_id.trim() ? raw.event_id.trim() : undefined;

    if (this.deduper.isDuplicate(outerEventId)) {
      this.observability.record({
        type: 'inbound',
        summary: `已去重重复入站事件（event_id: ${outerEventId}）`,
        correlationId: outerEventId,
        payload: {
          deduplicated: true,
          event_id: outerEventId,
          raw,
        },
      });
      return;
    }

    const parsed = parseInboundMessage(raw);

    if (parsed.kind === 'ignored') {
      this.observability.record({
        type: 'inbound',
        summary: `已忽略入站事件：${parsed.reason}`,
        correlationId: outerEventId,
        payload: {
          ignored: true,
          reason: parsed.reason,
          raw,
        },
      });
      return;
    }

    if (parsed.kind === 'mcp_auth_result') {
      this.observability.record({
        type: 'inbound',
        summary: `收到 IM 补授权结果事件（status=${parsed.status}, 原 event_id=${parsed.originalEventId ?? 'unknown'}）`,
        correlationId: outerEventId,
        payload: {
          parsed: {
            originalEventId: parsed.originalEventId,
            requestId: parsed.requestId,
            status: parsed.status,
            hasUserToken: Boolean(parsed.userToken),
          },
          raw,
        },
      });
      return;
    }

    const decodedInboundToken = parsed.userToken
      ? decodeJwt(parsed.userToken, this.now)
      : null;

    if (parsed.userToken && decodedInboundToken) {
      this.lastInboundUserToken = {
        eventId: outerEventId ?? null,
        sessionKey: parsed.sessionKey,
        senderId: parsed.senderId,
        chatType: parsed.chatType,
        receivedAt: new Date(this.now()).toISOString(),
        rawToken: parsed.userToken,
      };
    }

    this.observability.record({
      type: 'inbound',
      summary: `收到${parsed.chatType === 'group' ? `群聊(${parsed.channelId}) @助理` : '单聊'}消息（发送者 ${parsed.senderId}）`,
      correlationId: outerEventId,
      payload: {
        sessionKey: parsed.sessionKey,
        chatType: parsed.chatType,
        senderId: parsed.senderId,
        channelId: parsed.channelId,
        msgId: parsed.msgId,
        hasUserToken: Boolean(parsed.userToken),
        decodedUserToken: decodedInboundToken,
        raw,
      },
    });

    if (parsed.userToken && decodedInboundToken) {
      const claims = decodedInboundToken.claims;
      this.observability.record({
        type: 'token',
        summary: decodedInboundToken.valid
          ? `提取 IM 用户身份令牌（sub=${claims?.sub ?? '—'}, identity=${claims?.identity ?? '—'}, entry=${claims?.entry ?? '—'}, 剩余 ${decodedInboundToken.remainingSeconds ?? '—'}s）`
          : `提取 IM 用户身份令牌（JWT 解码失败：${decodedInboundToken.error ?? 'unknown'}）`,
        correlationId: outerEventId,
        payload: {
          source: 'im_user_token',
          sessionKey: parsed.sessionKey,
          tokenPreview: maskTokenPreview(parsed.userToken),
          decoded: decodedInboundToken,
        },
      });
    }

    // 若开启可见范围白名单过滤，执行 5 分钟刷新检查与准入校验（首次同步前默认拒绝）
    const profile = this.getEffectiveProfile();
    if (profile.agentSettings.whitelistEnabled) {
      if (this.whitelist.isStale()) {
        await this.syncWhitelistNow();
      }
      if (!this.whitelist.isAllowed(parsed)) {
        const reason = this.whitelist.isSynced()
          ? parsed.chatType === 'group'
            ? `群聊 ${parsed.channelId} 不在可见范围白名单内`
            : `发送者 ${parsed.senderId} 不在可见范围白名单内`
          : '白名单首次同步尚未成功，按默认拒绝策略拦截';
        this.observability.record({
          type: 'inbound',
          summary: `白名单拦截入站消息：${reason}`,
          correlationId: outerEventId,
          payload: {
            blockedByWhitelist: true,
            reason,
            sessionKey: parsed.sessionKey,
            senderId: parsed.senderId,
            channelId: parsed.channelId,
          },
        });
        return;
      }
    }

    await this.sessions.enqueue(parsed.sessionKey, async () => {
      await this.processChatMessage(parsed);
    });
  }

  private async syncWhitelistNow(): Promise<void> {
    const profile = this.getEffectiveProfile();
    const openApiBaseUrl = this.socketAdapter.getOpenUrl() || profile.endpoints.openApiBaseUrl;
    await this.whitelist.sync({
      openApiBaseUrl,
      appid: profile.assistant.appid,
      appsecret: profile.assistant.appsecret,
      socketAccessToken: this.socketAdapter.getAccessToken(),
      correlationId: profile.id,
    });
  }

  private async processChatMessage(event: ParsedChatInboundEvent): Promise<void> {
    const profile = this.getEffectiveProfile();
    const target: ReplyTarget = {
      chatType: event.chatType,
      senderId: event.senderId,
      openId: event.openId,
      accountId: event.accountId,
      channelId: event.channelId,
      msgId: event.msgId,
      correlationId: event.outerEventId ?? event.msgId ?? undefined,
    };

    // 支持轻推会话内发送 /reset 清空当前会话记忆
    if (event.text === '/reset') {
      this.sessions.clearSession(event.sessionKey);
      this.observability.record({
        type: 'system',
        summary: `收到 /reset 指令，已重置会话记忆（${event.sessionKey}）`,
        correlationId: target.correlationId,
        payload: {
          sessionKey: event.sessionKey,
          senderId: event.senderId,
          channelId: event.channelId,
        },
      });
      await sendTextReply(
        this.socketAdapter,
        this.observability,
        target,
        '当前会话上下文已清空，可以开始新的对话。',
      );
      return;
    }

    const history = this.sessions.getHistory(event.sessionKey);
    const userMessage: ChatMessage = {
      role: 'user',
      content: event.text,
    };

    const messages: ChatMessage[] = [];
    if (profile.llm.systemPrompt.trim()) {
      messages.push({
        role: 'system',
        content: profile.llm.systemPrompt.trim(),
      });
    }
    messages.push(...history, userMessage);

    const mcpEndpoint = profile.endpoints.mcpEndpoint.trim();
    const identityMode = profile.agentSettings.identityMode;
    let mcpAuth: ResolvedMcpInvocationAuth | null = null;
    let openAiTools: OpenAiToolDefinition[] = [];

    if (mcpEndpoint) {
      const resolvedAuth = await this.resolveMcpInvocationAuth(
        profile,
        event,
        target.correlationId,
      );
      if (resolvedAuth.ok) {
        mcpAuth = resolvedAuth.auth;
      } else if (resolvedAuth.replyToUser) {
        await sendTextReply(
          this.socketAdapter,
          this.observability,
          target,
          resolvedAuth.replyToUser,
        );
        return;
      }
    }

    if (mcpAuth && mcpEndpoint) {
      const listResult = await this.mcpClient.listTools({
        endpoint: mcpEndpoint,
        token: mcpAuth.token,
      });

      this.observability.record({
        type: 'mcp',
        summary: listResult.ok
          ? `MCP tools/list 成功（${listResult.tools.length} 个工具，模式=${mcpAuth.identityMode}，来源=${mcpAuth.tokenSource}）`
          : `MCP tools/list 失败（HTTP ${listResult.httpStatus ?? 'N/A'}，模式=${mcpAuth.identityMode}，来源=${mcpAuth.tokenSource}）`,
        correlationId: target.correlationId,
        payload: {
          operation: 'tools/list',
          endpoint: mcpEndpoint,
          identityMode: mcpAuth.identityMode,
          tokenSource: mcpAuth.tokenSource,
          identity: mcpAuth.identity,
          toolName: null,
          arguments: null,
          _meta: null,
          httpStatus: listResult.httpStatus,
          wwwAuthenticate: listResult.wwwAuthenticate,
          isError: !listResult.ok,
          errorCode: listResult.isUnauthorized ? 'HTTP_401' : null,
          errorDetail: null,
          durationMs: listResult.durationMs,
          toolNames: listResult.tools.map((t) => t.name),
          raw: listResult.raw,
        },
      });

      if (listResult.isUnauthorized) {
        const replyText = this.handleMcpUnauthorized(profile, mcpAuth);
        await sendTextReply(this.socketAdapter, this.observability, target, replyText);
        return;
      }

      if (listResult.ok) {
        openAiTools = mcpToolsToOpenAiTools(listResult.tools);
      }
    }

    const streamEligibility = checkSingleChatStreamEligibility(
      profile.agentSettings.streamingEnabled,
      event,
    );
    const streamSender =
      streamEligibility.eligible && event.msgId && event.accountId
        ? new QingtuiStreamSender({
            socketAdapter: this.socketAdapter,
            observability: this.observability,
            questionMsgId: event.msgId,
            senderAccountId: event.accountId,
            toUser: event.openId ?? undefined,
            correlationId: target.correlationId,
            timers: this.timers,
          })
        : null;

    if (streamSender) {
      this.activeStreamSenders.add(streamSender);
    }

    try {
      // 无可用 MCP 工具时首轮即为最终回复阶段，预先创建占位符以保障首字等待期间 15s 保活生效；
      // 存在 MCP 工具时，推迟到模型输出首个文本 delta 时再懒创建占位符，避免工具调用轮产生空占位。
      if (streamSender && openAiTools.length === 0) {
        await streamSender.start();
      }

      const loopResult = await runToolCallingLoop({
        llmClient: this.llmClient,
        llmConfig: profile.llm,
        initialMessages: messages,
        tools: openAiTools,
        maxRounds: DEFAULT_MAX_TOOL_ROUNDS,
        customCompletion: streamSender
          ? (request) =>
              this.llmClient.createChatCompletionStream(request, {
                onDelta: async (delta) => {
                  await streamSender.pushDelta(delta);
                },
              })
          : undefined,
        onLlmRequest: ({ round, messages: reqMessages, tools }) => {
          this.observability.record({
            type: 'llm',
            summary: `请求大模型 ${profile.llm.model}（第 ${round} 轮，会话 ${event.sessionKey}，消息数 ${reqMessages.length}${tools.length > 0 ? `，工具数 ${tools.length}` : ''}${streamSender ? '，流式' : ''}）`,
            correlationId: target.correlationId,
            payload: {
              phase: 'request',
              round,
              stream: Boolean(streamSender),
              sessionKey: event.sessionKey,
              baseUrl: profile.llm.baseUrl,
              model: profile.llm.model,
              messageCount: reqMessages.length,
              historyMessageCount: history.length,
              toolCount: tools.length,
              toolNames: tools.map((t) => t.function.name),
              userTextPreview: truncatePreview(event.text),
            },
          });
        },
        onLlmResponse: ({ round, completion }) => {
          this.observability.record({
            type: 'llm',
            summary:
              completion.toolCalls.length > 0
                ? `大模型第 ${round} 轮发起 ${completion.toolCalls.length} 个工具调用（${completion.toolCalls.map((c) => c.function.name).join(', ')}）`
                : `大模型第 ${round} 轮响应成功（${completion.model}，耗时 ${completion.durationMs}ms）`,
            correlationId: target.correlationId,
            payload: {
              phase: 'response',
              round,
              sessionKey: event.sessionKey,
              id: completion.id,
              model: completion.model,
              finishReason: completion.finishReason,
              durationMs: completion.durationMs,
              usage: completion.usage,
              toolCalls: completion.toolCalls.map((call) => ({
                id: call.id,
                name: call.function.name,
                arguments: call.function.arguments,
              })),
              replyPreview: truncatePreview(completion.content),
            },
          });
        },
        onMaxRoundsExceeded: ({ maxRounds, toolTraces }) => {
          this.observability.record({
            type: 'llm',
            summary: `工具调用循环达到最大上限（${maxRounds} 轮），已中止继续调用`,
            correlationId: target.correlationId,
            payload: {
              phase: 'max_rounds_exceeded',
              sessionKey: event.sessionKey,
              maxRounds,
              maxRoundsExceeded: true,
              toolCallCount: toolTraces.length,
            },
          });
        },
        executeTool: async ({ toolName, parsedArgs }) => {
          if (!mcpAuth || !mcpEndpoint) {
            return {
              kind: 'result',
              isError: true,
              content: JSON.stringify({
                error_code: 'MCP_UNAVAILABLE',
                message: 'MCP client or token is unavailable for this request',
              }),
            };
          }

          // 严格规则：仅在群聊且使用应用身份令牌时透传 _meta["qingtui/channel_id"]
          const meta =
            event.chatType === 'group' && event.channelId && mcpAuth.identity === 'app'
              ? { 'qingtui/channel_id': event.channelId }
              : undefined;

          const callResult = await this.mcpClient.callTool({
            endpoint: mcpEndpoint,
            token: mcpAuth.token,
            name: toolName,
            arguments: parsedArgs,
            meta,
          });

          const errorCode = callResult.isUnauthorized
            ? 'HTTP_401'
            : callResult.errorDetail?.error_code ?? null;

          this.observability.record({
            type: 'mcp',
            summary: callResult.ok
              ? `MCP 工具调用成功：${toolName}（HTTP ${callResult.httpStatus ?? 200}，${callResult.durationMs}ms）`
              : `MCP 工具调用失败：${toolName}（HTTP ${callResult.httpStatus ?? 'N/A'}${errorCode ? `，${errorCode}` : ''}）`,
            correlationId: target.correlationId,
            payload: {
              operation: 'tools/call',
              endpoint: mcpEndpoint,
              identityMode: mcpAuth.identityMode,
              tokenSource: mcpAuth.tokenSource,
              identity: mcpAuth.identity,
              toolName,
              arguments: parsedArgs,
              _meta: meta ?? null,
              httpStatus: callResult.httpStatus,
              wwwAuthenticate: callResult.wwwAuthenticate,
              isError: callResult.isError,
              errorCode,
              errorDetail: callResult.errorDetail,
              durationMs: callResult.durationMs,
              raw: callResult.raw,
            },
          });

          if (callResult.isUnauthorized) {
            const replyText = this.handleMcpUnauthorized(profile, mcpAuth);
            return {
              kind: 'abort',
              abortCode: 'MCP_HTTP_401',
              abortReason: callResult.wwwAuthenticate || 'MCP returned HTTP 401 Unauthorized',
              replyText,
              meta,
            };
          }

          return {
            kind: 'result',
            isError: callResult.isError,
            content: callResult.contentText || JSON.stringify(callResult.raw),
            meta,
          };
        },
      });

      const replyText = loopResult.replyText;

      if (loopResult.status === 'completed') {
        this.sessions.appendMessages(
          event.sessionKey,
          {
            chatType: event.chatType,
            senderId: event.senderId,
            channelId: event.channelId,
          },
          [
            userMessage,
            {
              role: 'assistant',
              content: replyText,
            },
          ],
          event.text,
        );
      }

      if (streamSender && loopResult.status === 'completed') {
        if (streamSender.isActive() && streamSender.getAccumulatedText().length === 0) {
          await streamSender.pushDelta(replyText);
        }
        const finishResult = await streamSender.finish();
        if (finishResult.shouldFallbackToText) {
          await sendTextReply(this.socketAdapter, this.observability, target, replyText);
        }
      } else {
        if (streamSender) {
          streamSender.dispose();
        }
        await sendTextReply(this.socketAdapter, this.observability, target, replyText);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.observability.record({
        type: 'llm',
        summary: `大模型调用失败：${message}`,
        correlationId: target.correlationId,
        payload: {
          phase: 'error',
          sessionKey: event.sessionKey,
          baseUrl: profile.llm.baseUrl,
          model: profile.llm.model,
          error: message,
        },
      });

      if (streamSender) {
        const abortResult = await streamSender.abortWithError(message);
        if (abortResult.shouldFallbackToText) {
          await sendTextReply(
            this.socketAdapter,
            this.observability,
            target,
            `调用大模型失败：${message}`,
          );
        }
      } else {
        await sendTextReply(
          this.socketAdapter,
          this.observability,
          target,
          `调用大模型失败：${message}`,
        );
      }
    } finally {
      if (streamSender) {
        streamSender.dispose();
        this.activeStreamSenders.delete(streamSender);
      }
    }
  }

  private async resolveMcpInvocationAuth(
    profile: ProfileConfig,
    event: ParsedChatInboundEvent,
    correlationId?: string,
  ): Promise<
    | { ok: true; auth: ResolvedMcpInvocationAuth | null }
    | { ok: false; replyToUser: string }
  > {
    const identityMode = profile.agentSettings.identityMode;

    if (identityMode === 'im_user_only') {
      if (event.userToken) {
        return {
          ok: true,
          auth: {
            token: event.userToken,
            identity: 'user',
            tokenSource: 'im_user_token',
            identityMode,
          },
        };
      }
      this.observability.record({
        type: 'token',
        summary: '当前为「仅用户身份令牌」模式且入站事件未携带 event.user_token，已跳过 MCP 工具加载',
        correlationId,
        payload: {
          identityMode,
          hasUserToken: false,
          skippedMcp: true,
        },
      });
      return { ok: true, auth: null };
    }

    if (identityMode === 'im_user_with_app_fallback' && event.userToken) {
      return {
        ok: true,
        auth: {
          token: event.userToken,
          identity: 'user',
          tokenSource: 'im_user_token',
          identityMode,
        },
      };
    }

    // im_user_with_app_fallback（缺 user_token 回退）或 app_only（强制应用身份）
    if (identityMode === 'im_user_with_app_fallback') {
      this.observability.record({
        type: 'token',
        summary: '入站事件未携带 event.user_token，按策略自动回退至应用身份令牌',
        correlationId,
        payload: {
          identityMode,
          hasUserToken: false,
          fallbackToAppToken: true,
        },
      });
    }

    try {
      const appToken = await this.appTokenManager.getToken(profile, correlationId);
      return {
        ok: true,
        auth: {
          token: appToken.accessToken,
          identity: 'app',
          tokenSource: 'app_client_credentials',
          identityMode,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        replyToUser: `获取应用身份令牌失败，无法调用轻推 MCP：${message}`,
      };
    }
  }

  private handleMcpUnauthorized(
    profile: ProfileConfig,
    mcpAuth: ResolvedMcpInvocationAuth,
  ): string {
    if (mcpAuth.identity === 'app') {
      this.appTokenManager.invalidate(profile);
      return '当前应用身份令牌校验失败或已过期（HTTP 401），已清理本地应用身份令牌缓存，请重新提问或检查助理凭证配置。';
    }
    return '当前 IM 用户身份令牌已过期或无效（HTTP 401），请重新发送提问以获取新令牌后再试。';
  }

  private getEffectiveProfile(): ProfileConfig {
    if (this.connectedProfileId) {
      const found = this.configStore.getProfile(this.connectedProfileId);
      if (found) return found;
    }
    return this.configStore.getActiveProfile();
  }

  private validateAssistantConfig(profile: ProfileConfig): void {
    if (!profile.assistant.appid.trim()) {
      throw new AgentValidationError('请先在「全局配置与预设」填写助理 appid', 'MISSING_APPID');
    }
    if (!profile.assistant.appsecret.trim()) {
      throw new AgentValidationError(
        '请先在「全局配置与预设」填写助理 appsecret',
        'MISSING_APPSECRET',
      );
    }
    if (!profile.endpoints.socketUrl.trim()) {
      throw new AgentValidationError(
        '请先在「全局配置与预设」填写轻推消息代理地址',
        'MISSING_SOCKET_URL',
      );
    }
  }

  private isSocketActive(): boolean {
    return this.socketAdapter.getStatus().status !== 'disconnected';
  }

  private handleSocketStatusChange(state: SocketConnectionState): void {
    const prevStatus = this.previousSocketStatus;
    this.previousSocketStatus = state.status;

    if (state.status === 'connected' && !this.connectedAt) {
      this.connectedAt = new Date(this.now()).toISOString();
    } else if (state.status === 'disconnected') {
      this.connectedAt = null;
    }

    // 兼容未实现 onAuthenticated 的最小适配器：从重连恢复至已连接时刷新白名单
    if (
      prevStatus === 'reconnecting' &&
      state.status === 'connected' &&
      !this.socketAdapter.onAuthenticated
    ) {
      const profile = this.getEffectiveProfile();
      if (profile.agentSettings.whitelistEnabled) {
        void this.syncWhitelistNow();
      }
    }

    const statusKey = `${state.status}:${state.authenticated}:${state.lastError ?? ''}`;
    if (statusKey === this.lastObservedStatus) {
      return;
    }
    this.lastObservedStatus = statusKey;

    this.observability.record({
      type: 'socket',
      summary: `长连接状态变更：${formatSocketStatus(state.status)}${state.lastError ? `（${state.lastError}）` : ''}`,
      correlationId: this.connectedProfileId ?? undefined,
      payload: state,
    });
  }
}

function truncatePreview(text: string, maxLen = 120): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}...`;
}

function maskTokenPreview(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length <= 16) return `${trimmed.slice(0, 4)}***`;
  return `${trimmed.slice(0, 10)}...${trimmed.slice(-6)}`;
}

function formatIdentityMode(mode: AgentIdentityMode): string {
  switch (mode) {
    case 'im_user_only':
      return '仅用户身份令牌';
    case 'im_user_with_app_fallback':
      return '优先用户身份，缺失回退应用身份';
    case 'app_only':
      return '强制使用应用身份令牌';
  }
}

function formatSocketStatus(status: SocketConnectionState['status']): string {
  switch (status) {
    case 'disconnected':
      return '未连接';
    case 'connecting':
      return '连接中';
    case 'connected':
      return '已连接';
    case 'reconnecting':
      return '重连中';
    case 'error':
      return '错误';
  }
}
