import type { QingtuiInboundMessage } from '@qingtui/socket-sdk';

export interface ParsedChatInboundEvent {
  kind: 'chat';
  outerEventId: string | null;
  eventType: 'message' | 'app_mention';
  chatType: 'direct' | 'group';
  senderId: string;
  openId: string | null;
  accountId: string | null;
  channelId: string | null;
  msgId: string | null;
  text: string;
  userToken: string | null;
  sessionKey: string;
  raw: QingtuiInboundMessage;
}

export interface ParsedMcpAuthResultEvent {
  kind: 'mcp_auth_result';
  outerEventId: string | null;
  originalEventId: string | null;
  requestId: string | null;
  status: 'APPROVED' | 'DENIED' | string;
  accountId: string | null;
  domainId: string | null;
  grantedPermissions: string[];
  grantedToolCodes: string[];
  userToken: string | null;
  raw: QingtuiInboundMessage;
}

export interface IgnoredInboundEvent {
  kind: 'ignored';
  outerEventId: string | null;
  reason: string;
  raw: QingtuiInboundMessage;
}

export type ParsedInboundEvent =
  | ParsedChatInboundEvent
  | ParsedMcpAuthResultEvent
  | IgnoredInboundEvent;

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/**
 * 解析轻推长连接入站事件
 * 严格区分单聊 message、群聊 app_mention 与 mcp_auth_result，并丢弃群内非 @助理 普通消息与缺 channel_id 的异常群事件。
 */
export function parseInboundMessage(raw: QingtuiInboundMessage): ParsedInboundEvent {
  const outerEventId = asNonEmptyString(raw.event_id);

  if (raw.type !== 'event_callback') {
    return {
      kind: 'ignored',
      outerEventId,
      reason: `Unsupported outer envelope type: ${String(raw.type ?? 'unknown')}`,
      raw,
    };
  }

  const event = raw.event;
  if (!event || typeof event !== 'object') {
    return {
      kind: 'ignored',
      outerEventId,
      reason: 'Missing inner event object',
      raw,
    };
  }

  const innerType = asNonEmptyString(event.type);
  if (innerType === 'mcp_auth_result') {
    return {
      kind: 'mcp_auth_result',
      outerEventId,
      originalEventId: asNonEmptyString(event.event_id),
      requestId: asNonEmptyString(event.request_id),
      status: asNonEmptyString(event.status) ?? 'UNKNOWN',
      accountId: asNonEmptyString(event.account_id),
      domainId: asNonEmptyString(event.domain_id),
      grantedPermissions: asStringArray(event.granted_permissions),
      grantedToolCodes: asStringArray(event.granted_tool_codes),
      userToken: asNonEmptyString(event.user_token),
      raw,
    };
  }

  if (innerType !== 'message' && innerType !== 'app_mention') {
    return {
      kind: 'ignored',
      outerEventId,
      reason: `Unsupported inner event type: ${String(innerType ?? 'unknown')}`,
      raw,
    };
  }

  const rawChatType = asNonEmptyString(event.chat_type);
  const channelId = asNonEmptyString(event.channel_id);
  const isGroup = rawChatType === 'group' || (innerType === 'app_mention' && Boolean(channelId));

  if (isGroup && innerType !== 'app_mention') {
    return {
      kind: 'ignored',
      outerEventId,
      reason: 'Ignored non-mention group message',
      raw,
    };
  }

  if (isGroup && !channelId) {
    return {
      kind: 'ignored',
      outerEventId,
      reason: 'Dropped group event missing channel_id',
      raw,
    };
  }

  const openId = asNonEmptyString(event.open_id);
  const accountId = asNonEmptyString(event.account_id);
  const senderId = openId ?? accountId;
  if (!senderId) {
    return {
      kind: 'ignored',
      outerEventId,
      reason: 'Dropped chat event missing sender open_id/account_id',
      raw,
    };
  }

  const text = typeof event.text === 'string' ? event.text.trim() : '';
  if (!text) {
    return {
      kind: 'ignored',
      outerEventId,
      reason: 'Dropped empty text chat event',
      raw,
    };
  }

  const msgId = asNonEmptyString(event.msg_id) ?? outerEventId;
  const userToken = asNonEmptyString(event.user_token);
  const sessionKey = isGroup ? `group:${channelId}:${senderId}` : `direct:${senderId}`;

  return {
    kind: 'chat',
    outerEventId,
    eventType: innerType,
    chatType: isGroup ? 'group' : 'direct',
    senderId,
    openId,
    accountId,
    channelId: isGroup ? channelId : null,
    msgId,
    text,
    userToken,
    sessionKey,
    raw,
  };
}
