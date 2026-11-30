import type { ObservabilityBus } from '../observability/bus.js';
import { truncatePreview } from '../utils/format.js';
import type {
  QingtuiSocketAdapter,
  QingtuiStreamChunkStatus,
  StreamChunkRequest,
  StreamPlaceholderRequest,
} from '../socket/adapter.js';
import type { ParsedChatInboundEvent } from './inbound.js';

export const DEFAULT_STREAM_THROTTLE_MS = 700;
export const DEFAULT_STREAM_KEEP_ALIVE_MS = 15_000;

/**
 * 可注入定时器调度器（供测试确定性验证 700ms 节流与 15s 保活）
 */
export interface TimerScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const DEFAULT_TIMER_SCHEDULER: TimerScheduler = {
  setTimeout(callback, delayMs) {
    return globalThis.setTimeout(callback, delayMs);
  },
  clearTimeout(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

export interface SingleChatStreamEligibility {
  eligible: boolean;
  reason: string | null;
}

/**
 * 判定当前入站消息是否满足单聊流式回复启用条件：
 * 仅在单聊、开关开启、且入站事件同时具备提问 msgId 与 senderAccountId（event.account_id）时启用。
 */
export function checkSingleChatStreamEligibility(
  streamingEnabled: boolean,
  event: Pick<ParsedChatInboundEvent, 'chatType' | 'msgId' | 'accountId'>,
): SingleChatStreamEligibility {
  if (!streamingEnabled) {
    return { eligible: false, reason: 'streaming_disabled' };
  }
  if (event.chatType !== 'direct') {
    return { eligible: false, reason: 'group_chat_not_supported' };
  }
  if (!event.msgId) {
    return { eligible: false, reason: 'missing_msg_id' };
  }
  if (!event.accountId) {
    return { eligible: false, reason: 'missing_sender_account_id' };
  }
  return { eligible: true, reason: null };
}

export interface QingtuiStreamSenderOptions {
  socketAdapter: QingtuiSocketAdapter;
  observability: ObservabilityBus;
  questionMsgId: string;
  senderAccountId: string;
  toUser?: string;
  correlationId?: string;
  throttleMs?: number;
  keepAliveMs?: number;
  timers?: TimerScheduler;
}

export interface StreamFinishResult {
  deliveredViaStream: boolean;
  shouldFallbackToText: boolean;
  streamMsgId: string | null;
  contentChunkCount: number;
  keepAliveChunkCount: number;
  totalSentChunks: number;
}

export interface StreamAbortResult {
  sentErrorStatus: boolean;
  shouldFallbackToText: boolean;
  hasDeliveredContent: boolean;
  streamMsgId: string | null;
}

type StreamSenderState = 'idle' | 'active' | 'fallback' | 'finished' | 'errored';

/**
 * 轻推单聊流式出站状态机
 * 协议契约：
 * - 创建占位消息：streamPlaceholder（chatType: "5"）
 * - 增量节流：700ms 串行合并发送分片（status: 1）
 * - 保活心跳：空闲 15s 发送空分片（status: 1, delta: ""）防代理 30s 超时断流
 * - 正常收尾：补发尾部增量并发送 status: 2，同时清理全部定时器
 * - 异常容错：占位失败或尚未推送任何内容前失败回退普通文本；已推送部分内容后中断发 status: 5 并清理定时器
 */
export class QingtuiStreamSender {
  private readonly socketAdapter: QingtuiSocketAdapter;
  private readonly observability: ObservabilityBus;
  private readonly questionMsgId: string;
  private readonly senderAccountId: string;
  private readonly toUser?: string;
  private readonly correlationId?: string;
  private readonly throttleMs: number;
  private readonly keepAliveMs: number;
  private readonly timers: TimerScheduler;

  private state: StreamSenderState = 'idle';
  private startPromise: Promise<boolean> | null = null;
  private streamMsgId: string | null = null;
  private streamAppMsgId: string | null = null;
  private pendingDelta = '';
  private accumulatedText = '';
  private seq = 0;
  private sentContentChunkCount = 0;
  private keepAliveChunkCount = 0;
  private totalSentChunks = 0;
  private deliveredChars = 0;
  private throttleTimer: unknown | null = null;
  private keepAliveTimer: unknown | null = null;
  private sendQueue: Promise<void> = Promise.resolve();

  constructor(options: QingtuiStreamSenderOptions) {
    this.socketAdapter = options.socketAdapter;
    this.observability = options.observability;
    this.questionMsgId = options.questionMsgId;
    this.senderAccountId = options.senderAccountId;
    this.toUser = options.toUser;
    this.correlationId = options.correlationId;
    this.throttleMs = options.throttleMs ?? DEFAULT_STREAM_THROTTLE_MS;
    this.keepAliveMs = options.keepAliveMs ?? DEFAULT_STREAM_KEEP_ALIVE_MS;
    this.timers = options.timers ?? DEFAULT_TIMER_SCHEDULER;
  }

  getState(): StreamSenderState {
    return this.state;
  }

  isActive(): boolean {
    return this.state === 'active';
  }

  isFallback(): boolean {
    return this.state === 'fallback';
  }

  hasDeliveredContent(): boolean {
    return this.sentContentChunkCount > 0;
  }

  getAccumulatedText(): string {
    return this.accumulatedText;
  }

  async start(): Promise<boolean> {
    if (this.state === 'active') return true;
    if (this.state !== 'idle') return false;
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.performStart();
    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async pushDelta(delta: string): Promise<void> {
    if (!delta) return;
    this.accumulatedText += delta;

    if (this.state === 'idle') {
      await this.start();
    }
    if (this.state !== 'active') {
      return;
    }

    this.pendingDelta += delta;
    if (this.throttleTimer === null) {
      this.throttleTimer = this.timers.setTimeout(() => {
        this.throttleTimer = null;
        this.flushPendingDelta();
      }, this.throttleMs);
    }
  }

  async finish(): Promise<StreamFinishResult> {
    this.clearThrottleTimer();
    this.clearKeepAliveTimer();

    if (this.startPromise) {
      await this.startPromise;
    }

    if (this.state === 'idle' || this.state === 'fallback') {
      this.clearAllTimers();
      return {
        deliveredViaStream: false,
        shouldFallbackToText: true,
        streamMsgId: this.streamMsgId,
        contentChunkCount: this.sentContentChunkCount,
        keepAliveChunkCount: this.keepAliveChunkCount,
        totalSentChunks: this.totalSentChunks,
      };
    }

    if (this.state === 'errored') {
      this.clearAllTimers();
      return {
        deliveredViaStream: this.sentContentChunkCount > 0,
        shouldFallbackToText: this.sentContentChunkCount === 0,
        streamMsgId: this.streamMsgId,
        contentChunkCount: this.sentContentChunkCount,
        keepAliveChunkCount: this.keepAliveChunkCount,
        totalSentChunks: this.totalSentChunks,
      };
    }

    // 结束时先补发尾部缓冲增量（status: 1），再发送收尾帧（status: 2）
    const trailing = this.pendingDelta;
    this.pendingDelta = '';
    if (trailing.length > 0) {
      this.enqueueChunkSend(1, trailing, false, true);
    }
    this.enqueueChunkSend(2, '', false, true);

    await this.sendQueue;
    this.clearAllTimers();

    if (this.getState() === 'active') {
      this.state = 'finished';
    }
    const finalState = this.getState();

    return {
      deliveredViaStream: finalState === 'finished',
      shouldFallbackToText:
        finalState === 'fallback' ||
        (finalState !== 'finished' && this.sentContentChunkCount === 0),
      streamMsgId: this.streamMsgId,
      contentChunkCount: this.sentContentChunkCount,
      keepAliveChunkCount: this.keepAliveChunkCount,
      totalSentChunks: this.totalSentChunks,
    };
  }

  async abortWithError(reason: string): Promise<StreamAbortResult> {
    this.clearAllTimers();
    this.pendingDelta = '';

    if (this.startPromise) {
      await this.startPromise;
    }

    if (this.state === 'idle' || this.state === 'fallback') {
      this.state = 'errored';
      this.observability.record({
        type: 'outbound',
        summary: `单聊流式回复在推送内容前失败，回退普通文本回复：${reason}`,
        correlationId: this.correlationId,
        payload: {
          mode: 'stream',
          phase: 'fallback_before_content',
          fallbackToText: true,
          streamMsgId: this.streamMsgId,
          sentContentChunkCount: 0,
          reason,
        },
      });
      return {
        sentErrorStatus: false,
        shouldFallbackToText: true,
        hasDeliveredContent: false,
        streamMsgId: this.streamMsgId,
      };
    }

    // 等待当前在途串行分片完成后再发送异常态（status: 5）
    await this.sendQueue;
    this.clearAllTimers();

    const hadContent = this.sentContentChunkCount > 0;
    const prevState = this.state;
    this.state = 'errored';

    let sentErrorStatus = false;
    if (prevState === 'active' && this.streamMsgId && this.socketAdapter.sendStreamChunk) {
      sentErrorStatus = await this.sendErrorStatusChunk(reason, hadContent);
    }

    this.clearAllTimers();

    return {
      sentErrorStatus,
      shouldFallbackToText: !hadContent,
      hasDeliveredContent: hadContent,
      streamMsgId: this.streamMsgId,
    };
  }

  dispose(): void {
    this.clearAllTimers();
    this.pendingDelta = '';
  }

  private async performStart(): Promise<boolean> {
    if (!this.socketAdapter.streamPlaceholder || !this.socketAdapter.sendStreamChunk) {
      this.state = 'fallback';
      this.observability.record({
        type: 'outbound',
        summary: '当前长连接适配器不支持单聊流式接口，已回退普通文本回复',
        correlationId: this.correlationId,
        payload: {
          mode: 'stream',
          phase: 'placeholder_failed',
          fallbackToText: true,
          reason: 'adapter_streaming_unsupported',
        },
      });
      return false;
    }

    const request: StreamPlaceholderRequest = {
      chatType: '5',
      questionMsgId: this.questionMsgId,
      senderAccountId: this.senderAccountId,
      ...(this.toUser ? { toUser: this.toUser } : {}),
    };

    try {
      const response = await this.socketAdapter.streamPlaceholder(request);
      if (!response.ok || !response.streamMsgId) {
        const errorMessage = response.errorMessage ?? 'streamPlaceholder failed';
        this.state = 'fallback';
        this.observability.record({
          type: 'outbound',
          summary: `单聊流式占位创建失败，回退普通文本回复：${errorMessage}`,
          correlationId: this.correlationId,
          payload: {
            mode: 'stream',
            phase: 'placeholder_failed',
            fallbackToText: true,
            request,
            response: response.rawResponse,
            error: errorMessage,
          },
        });
        return false;
      }

      this.streamMsgId = response.streamMsgId;
      this.streamAppMsgId = response.streamAppMsgId ?? null;
      this.state = 'active';
      this.resetKeepAliveTimer();

      this.observability.record({
        type: 'outbound',
        summary: `已创建单聊流式占位消息（streamMsgId: ${this.streamMsgId}，chatType="5"）`,
        correlationId: this.correlationId,
        payload: {
          mode: 'stream',
          phase: 'placeholder_created',
          chatType: '5',
          streamMsgId: this.streamMsgId,
          questionMsgId: this.questionMsgId,
          senderAccountId: this.senderAccountId,
          toUser: this.toUser ?? null,
          response: response.rawResponse,
        },
      });
      return true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.state = 'fallback';
      this.observability.record({
        type: 'outbound',
        summary: `单聊流式占位创建异常，回退普通文本回复：${errorMessage}`,
        correlationId: this.correlationId,
        payload: {
          mode: 'stream',
          phase: 'placeholder_failed',
          fallbackToText: true,
          request,
          response: null,
          error: errorMessage,
        },
      });
      return false;
    }
  }

  private flushPendingDelta(): void {
    if (this.state !== 'active') {
      this.pendingDelta = '';
      return;
    }
    const delta = this.pendingDelta;
    this.pendingDelta = '';
    if (!delta) {
      return;
    }
    this.enqueueChunkSend(1, delta, false, false);
  }

  private enqueueChunkSend(
    status: QingtuiStreamChunkStatus,
    delta: string,
    isKeepAlive: boolean,
    isFinishing: boolean,
  ): void {
    this.sendQueue = this.sendQueue.then(async () => {
      if (this.state !== 'active' || !this.streamMsgId || !this.socketAdapter.sendStreamChunk) {
        return;
      }

      const seq = this.seq + 1;
      this.seq = seq;
      const chunkRequest: StreamChunkRequest = {
        chatType: '5',
        streamMsgId: this.streamMsgId,
        ...(this.streamAppMsgId ? { streamAppMsgId: this.streamAppMsgId } : {}),
        questionMsgId: this.questionMsgId,
        senderAccountId: this.senderAccountId,
        ...(this.toUser ? { toUser: this.toUser } : {}),
        delta,
        status,
        seq,
      };

      try {
        const res = await this.socketAdapter.sendStreamChunk(chunkRequest);
        if (!res.ok) {
          await this.handleChunkSendFailure(
            res.errorMessage ?? `sendStreamChunk failed (seq=${seq}, status=${status})`,
            chunkRequest,
          );
          return;
        }

        this.totalSentChunks += 1;
        if (status === 1) {
          if (isKeepAlive || delta.length === 0) {
            this.keepAliveChunkCount += 1;
            this.observability.record({
              type: 'outbound',
              summary: `已发送单聊流式保活空分片（seq=${seq}，status=1，累计保活 ${this.keepAliveChunkCount} 次）`,
              correlationId: this.correlationId,
              payload: {
                mode: 'stream',
                phase: 'keep_alive_sent',
                streamMsgId: this.streamMsgId,
                seq,
                status,
                deltaLength: 0,
                keepAliveChunkCount: this.keepAliveChunkCount,
                response: res.rawResponse,
              },
            });
          } else {
            this.sentContentChunkCount += 1;
            this.deliveredChars += delta.length;
            this.observability.record({
              type: 'outbound',
              summary: `已发送单聊流式增量分片（seq=${seq}，+${delta.length} 字，status=1）`,
              correlationId: this.correlationId,
              payload: {
                mode: 'stream',
                phase: 'chunk_sent',
                streamMsgId: this.streamMsgId,
                seq,
                status,
                deltaLength: delta.length,
                deltaPreview: truncatePreview(delta, 80),
                sentContentChunkCount: this.sentContentChunkCount,
                deliveredChars: this.deliveredChars,
                response: res.rawResponse,
              },
            });
          }

          if (!isFinishing && this.state === 'active') {
            this.resetKeepAliveTimer();
          }
          return;
        }

        if (status === 2) {
          this.observability.record({
            type: 'outbound',
            summary: `单聊流式回复已收尾（status=2，共 ${this.sentContentChunkCount} 个内容分片，${this.keepAliveChunkCount} 次保活，总计 ${this.deliveredChars} 字）`,
            correlationId: this.correlationId,
            payload: {
              mode: 'stream',
              phase: 'finished',
              streamMsgId: this.streamMsgId,
              seq,
              status: 2,
              contentChunkCount: this.sentContentChunkCount,
              keepAliveChunkCount: this.keepAliveChunkCount,
              totalSentChunks: this.totalSentChunks,
              deliveredChars: this.deliveredChars,
              response: res.rawResponse,
            },
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.handleChunkSendFailure(message, chunkRequest);
      }
    });
  }

  private async handleChunkSendFailure(
    errorMessage: string,
    failedRequest: StreamChunkRequest,
  ): Promise<void> {
    this.clearAllTimers();
    this.pendingDelta = '';
    const hadContent = this.sentContentChunkCount > 0;
    this.state = hadContent ? 'errored' : 'fallback';

    this.observability.record({
      type: 'outbound',
      summary: hadContent
        ? `单聊流式分片发送失败（seq=${failedRequest.seq}），尝试发送异常态 status=5：${errorMessage}`
        : `单聊流式首片发送失败（seq=${failedRequest.seq}），将回退普通文本回复：${errorMessage}`,
      correlationId: this.correlationId,
      payload: {
        mode: 'stream',
        phase: hadContent ? 'chunk_failed' : 'fallback_before_content',
        fallbackToText: !hadContent,
        streamMsgId: this.streamMsgId,
        request: failedRequest,
        error: errorMessage,
      },
    });

    if (failedRequest.status !== 5 && this.streamMsgId && this.socketAdapter.sendStreamChunk) {
      await this.sendErrorStatusChunk(errorMessage, hadContent);
    }
  }

  private async sendErrorStatusChunk(reason: string, hadContent: boolean): Promise<boolean> {
    if (!this.streamMsgId || !this.socketAdapter.sendStreamChunk) {
      return false;
    }

    const seq = this.seq + 1;
    this.seq = seq;
    const errorRequest: StreamChunkRequest = {
      chatType: '5',
      streamMsgId: this.streamMsgId,
      ...(this.streamAppMsgId ? { streamAppMsgId: this.streamAppMsgId } : {}),
      questionMsgId: this.questionMsgId,
      senderAccountId: this.senderAccountId,
      ...(this.toUser ? { toUser: this.toUser } : {}),
      delta: '',
      status: 5,
      seq,
    };

    try {
      const res = await this.socketAdapter.sendStreamChunk(errorRequest);
      this.observability.record({
        type: 'outbound',
        summary: hadContent
          ? `单聊流式回复异常中断，已发送异常态（status=5，已送达 ${this.sentContentChunkCount} 个内容分片）：${reason}`
          : `单聊流式回复尚未送达内容即中断，已关闭占位（status=5）并回退普通文本回复：${reason}`,
        correlationId: this.correlationId,
        payload: {
          mode: 'stream',
          phase: hadContent ? 'error_status_sent' : 'fallback_before_content',
          fallbackToText: !hadContent,
          streamMsgId: this.streamMsgId,
          seq,
          status: 5,
          ok: res.ok,
          sentContentChunkCount: this.sentContentChunkCount,
          reason,
          response: res.rawResponse,
          error: res.errorMessage,
        },
      });
      return res.ok;
    } catch (error) {
      const sendErr = error instanceof Error ? error.message : String(error);
      this.observability.record({
        type: 'outbound',
        summary: `发送单聊流式异常态（status=5）失败：${sendErr}`,
        correlationId: this.correlationId,
        payload: {
          mode: 'stream',
          phase: 'error_status_failed',
          fallbackToText: !hadContent,
          streamMsgId: this.streamMsgId,
          seq,
          status: 5,
          reason,
          error: sendErr,
        },
      });
      return false;
    }
  }

  private resetKeepAliveTimer(): void {
    this.clearKeepAliveTimer();
    if (this.state !== 'active') return;
    this.keepAliveTimer = this.timers.setTimeout(() => {
      this.keepAliveTimer = null;
      if (this.state !== 'active') return;
      if (this.pendingDelta.length > 0) {
        this.clearThrottleTimer();
        this.flushPendingDelta();
      } else {
        this.enqueueChunkSend(1, '', true, false);
      }
    }, this.keepAliveMs);
  }

  private clearThrottleTimer(): void {
    if (this.throttleTimer !== null) {
      this.timers.clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
  }

  private clearKeepAliveTimer(): void {
    if (this.keepAliveTimer !== null) {
      this.timers.clearTimeout(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearThrottleTimer();
    this.clearKeepAliveTimer();
  }
}
