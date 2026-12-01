import type { QingtuiInboundMessage } from '@qingtui/socket-sdk';

/** 入站消息中的文件元信息（图片或普通文件），凭 fileId 换取下载链接 */
export interface InboundFileRef {
  kind: 'image' | 'file';
  fileId: string;
  name: string | null;
  size: number | null;
  contentType: string | null;
  width: number | null;
  height: number | null;
}

/** 入站消息内容块，按原文顺序排列（图文消息可包含多段文本、图片与文件） */
export type InboundContentItem =
  | { type: 'text'; text: string }
  | { type: 'file'; file: InboundFileRef };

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
  /** 消息类型：text / image / file / news，缺省按 text */
  msgType: string;
  /** 纯文本摘要：文本消息为正文，非文本消息为回调 text 摘要或拼接的文本段 */
  text: string;
  /** 按原文顺序的内容块；纯文本消息为单个文本块 */
  contentItems: InboundContentItem[];
  /** contentItems 中全部文件引用 */
  files: InboundFileRef[];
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
  // 开放文档约定 chat_type "1"=单聊、"2"=群聊，兼容历史 group 取值
  const isGroup =
    rawChatType === 'group' ||
    rawChatType === '2' ||
    (innerType === 'app_mention' && Boolean(channelId));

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

  const msgType = asNonEmptyString(event.msg_type) ?? 'text';
  const summaryText = typeof event.text === 'string' ? event.text.trim() : '';
  const contentItems = extractContentItems(msgType, event as Record<string, unknown>, summaryText);
  if (contentItems === null) {
    return {
      kind: 'ignored',
      outerEventId,
      reason: `Unsupported msg_type: ${msgType}`,
      raw,
    };
  }
  const files = contentItems.flatMap((item) => (item.type === 'file' ? [item.file] : []));
  const textSegments = contentItems.flatMap((item) => (item.type === 'text' ? [item.text] : []));
  const text = msgType === 'news' && textSegments.length > 0 ? textSegments.join('\n') : summaryText;
  if (!text && files.length === 0) {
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
    msgType,
    text,
    contentItems,
    files,
    userToken,
    sessionKey,
    raw,
  };
}

/**
 * 按 msg_type 提取内容块：text 取正文；image / file 取单个文件；news 按 items[] 原文顺序遍历。
 * 未识别的 msg_type 返回 null，由调用方忽略。
 */
function extractContentItems(
  msgType: string,
  event: Record<string, unknown>,
  summaryText: string,
): InboundContentItem[] | null {
  switch (msgType) {
    case 'text':
      return summaryText ? [{ type: 'text', text: summaryText }] : [];
    case 'image':
    case 'file': {
      const file = parseFileRef(msgType, event[msgType]);
      return file ? [{ type: 'file', file }] : [];
    }
    case 'news': {
      const items = Array.isArray(event.items) ? event.items : [];
      const result: InboundContentItem[] = [];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Record<string, unknown>;
        const itemType = asNonEmptyString(record.type);
        if (itemType === 'text') {
          const text = typeof record.text === 'string' ? record.text.trim() : '';
          if (text) result.push({ type: 'text', text });
        } else if (itemType === 'image' || itemType === 'file') {
          const file = parseFileRef(itemType, record[itemType]);
          if (file) result.push({ type: 'file', file });
        }
        // 其余条目类型（语音、视频、卡片等）暂不支持，按文档约定忽略
      }
      return result;
    }
    default:
      return null;
  }
}

function parseFileRef(kind: 'image' | 'file', value: unknown): InboundFileRef | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  // file_id 必须原样透传，不做 trim 以外的任何改写
  const fileId = asNonEmptyString(record.file_id);
  if (!fileId) return null;
  return {
    kind,
    fileId,
    name: asNonEmptyString(record.name),
    size: asFiniteNumber(record.size),
    contentType: asNonEmptyString(record.content_type),
    width: asFiniteNumber(record.width),
    height: asFiniteNumber(record.height),
  };
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}
