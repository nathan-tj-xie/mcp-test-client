import type { QingtuiInboundMessage } from '@qingtui/socket-sdk';
import type { ConfigStore } from '../config/store.js';
import type { AgentSettings, ProfileConfig } from '../config/types.js';
import { OpenAiCompatibleClient } from '../llm/client.js';
import type { ChatMessage } from '../llm/types.js';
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
import { VisibilityWhitelistManager, type WhitelistSnapshot } from './whitelist.js';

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
  now?: () => number;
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
  private readonly deduper: SlidingEventDeduper;
  private readonly sessions: AgentSessionManager;
  private readonly whitelist: VisibilityWhitelistManager;
  private readonly now: () => number;
  private readonly unsubscribes: Unsubscribe[] = [];

  private connectedProfileId: string | null = null;
  private connectedAt: string | null = null;
  private lastObservedStatus: string | null = null;
  private previousSocketStatus: SocketConnectionState['status'] = 'disconnected';

  constructor(options: AgentServiceOptions) {
    this.configStore = options.configStore;
    this.observability = options.observability;
    this.socketAdapter = options.socketAdapter;
    this.now = options.now ?? (() => Date.now());
    this.llmClient = options.llmClient ?? new OpenAiCompatibleClient({ now: this.now });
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
    };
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
      summary: `已更新测试智能体运行设置（白名单过滤：${updated.agentSettings.whitelistEnabled ? '开启' : '关闭'}）`,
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
        raw,
      },
    });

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

    this.observability.record({
      type: 'llm',
      summary: `请求大模型 ${profile.llm.model}（会话 ${event.sessionKey}，消息数 ${messages.length}）`,
      correlationId: target.correlationId,
      payload: {
        phase: 'request',
        sessionKey: event.sessionKey,
        baseUrl: profile.llm.baseUrl,
        model: profile.llm.model,
        messageCount: messages.length,
        historyMessageCount: history.length,
        userTextPreview: truncatePreview(event.text),
      },
    });

    try {
      const completion = await this.llmClient.createChatCompletion({
        config: profile.llm,
        messages,
      });

      const replyText = completion.content.trim() || '（模型未返回文本内容）';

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

      this.observability.record({
        type: 'llm',
        summary: `大模型响应成功（${completion.model}，耗时 ${completion.durationMs}ms）`,
        correlationId: target.correlationId,
        payload: {
          phase: 'response',
          sessionKey: event.sessionKey,
          id: completion.id,
          model: completion.model,
          finishReason: completion.finishReason,
          durationMs: completion.durationMs,
          usage: completion.usage,
          replyPreview: truncatePreview(replyText),
        },
      });

      await sendTextReply(this.socketAdapter, this.observability, target, replyText);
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

      await sendTextReply(
        this.socketAdapter,
        this.observability,
        target,
        `调用大模型失败：${message}`,
      );
    }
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
