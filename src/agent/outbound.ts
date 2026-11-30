import type { QingtuiOutboundMessage, QingtuiProxyResponse } from '@qingtui/socket-sdk';
import type { ObservabilityBus } from '../observability/bus.js';
import type { QingtuiSocketAdapter } from '../socket/adapter.js';

export interface ReplyTarget {
  chatType: 'direct' | 'group';
  senderId: string;
  openId: string | null;
  accountId: string | null;
  channelId: string | null;
  msgId: string | null;
  correlationId?: string;
}

export interface OutboundSendResult {
  ok: boolean;
  payload: QingtuiOutboundMessage;
  response: QingtuiProxyResponse | null;
  errorMessage: string | null;
}

/**
 * 构造轻推文本出站消息（对齐 app-qingtui-msg-proxy / openclaw-nudge 真实契约）：
 * - 单聊：sendType: 'single', type: 'text', message: { to_user, message: { content } }
 * - 群聊：携带 msgId 时自动走引用回复 type: 'ref'，message: { channel_id, message: { ref_msg_id, content } }；
 *         否则回退群文本 type: 'text'，message: { channel_id, message: { content } }
 */
export function buildTextReplyPayload(target: ReplyTarget, content: string): QingtuiOutboundMessage {
  if (target.chatType === 'group') {
    if (!target.channelId) {
      throw new Error('Cannot build group reply without channelId');
    }
    if (target.msgId) {
      return {
        type: 'ref',
        sendType: 'channel',
        message: {
          channel_id: target.channelId,
          message: {
            ref_msg_id: target.msgId,
            content,
          },
        },
      };
    }
    return {
      type: 'text',
      sendType: 'channel',
      message: {
        channel_id: target.channelId,
        message: { content },
      },
    };
  }

  return {
    type: 'text',
    sendType: 'single',
    message: {
      to_user: target.openId ?? target.senderId,
      message: { content },
    },
  };
}

/**
 * 经长连接发送文本/引用回复，显式检查 proxy 返回的 success 字段并记录实时观测事件。
 */
export async function sendTextReply(
  socketAdapter: QingtuiSocketAdapter,
  observability: ObservabilityBus,
  target: ReplyTarget,
  content: string,
): Promise<OutboundSendResult> {
  const payload = buildTextReplyPayload(target, content);
  const destinationLabel =
    target.chatType === 'group' ? `群 ${target.channelId}` : `单聊 ${target.senderId}`;

  try {
    const response = await socketAdapter.sendMessage(payload);
    // 注意：@qingtui/socket-sdk 在 { success: false } 时仍会 resolve，必须显式检查 success
    const ok = response.success !== false;
    const errorMessage = ok
      ? null
      : response.error?.errmsg
        ? `${response.error.errmsg}${response.error.errcode !== undefined ? ` (errcode: ${response.error.errcode})` : ''}`
        : 'Proxy returned success: false';

    observability.record({
      type: 'outbound',
      summary: ok
        ? `已发送${payload.type === 'ref' ? '群引用' : '文本'}回复至${destinationLabel}`
        : `发送回复至${destinationLabel}失败：${errorMessage}`,
      correlationId: target.correlationId,
      payload: {
        ok,
        request: payload,
        response,
        error: errorMessage,
      },
    });

    return {
      ok,
      payload,
      response,
      errorMessage,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    observability.record({
      type: 'outbound',
      summary: `发送回复至${destinationLabel}异常：${errorMessage}`,
      correlationId: target.correlationId,
      payload: {
        ok: false,
        request: payload,
        response: null,
        error: errorMessage,
      },
    });
    return {
      ok: false,
      payload,
      response: null,
      errorMessage,
    };
  }
}
