import type { AgentIdentityMode } from '../config/types.js';
import type { ChatMessage, OpenAiToolDefinition } from '../llm/types.js';
import type { QingtuiMcpErrorDetail } from '../mcp/types.js';
import { truncatePreview } from '../utils/format.js';
import type { ParsedMcpAuthResultEvent } from './inbound.js';
import type { ReplyTarget } from './outbound.js';

/** IM 补授权挂起上下文默认有效期：2 小时（与轻推服务端授权请求 TTL 对齐） */
export const DEFAULT_PENDING_AUTH_TTL_MS = 2 * 60 * 60 * 1000;

const MAX_EXPIRED_HISTORY = 200;

export interface PendingAuthToolItem {
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  rawArguments: string;
  requestId: string | null;
  authUrl: string | null;
  authMessage: string;
  missingPermissions: string[];
}

export interface PendingAuthContext {
  originalEventId: string;
  sessionKey: string;
  chatType: 'direct' | 'group';
  senderId: string;
  channelId: string | null;
  target: ReplyTarget;
  profileId: string;
  mcpEndpoint: string;
  identityMode: AgentIdentityMode;
  userMessage: ChatMessage;
  userText: string;
  tools: OpenAiToolDefinition[];
  /** 含挂起轮次 assistant tool_calls 及同轮已完成 tool 结果的对话快照 */
  messagesSnapshot: ChatMessage[];
  /** 截至挂起轮次已消耗的工具调用轮数 */
  roundsUsed: number;
  /** 本轮仍待用户确认授权的工具项列表 */
  pendingTools: PendingAuthToolItem[];
  /** 已通过补授权重试或拒绝回填的本轮 tool 结果消息 */
  resolvedToolMessages: ChatMessage[];
  createdAtMs: number;
  expiresAtMs: number;
}

export interface SavePendingAuthInput {
  originalEventId: string;
  sessionKey: string;
  chatType: 'direct' | 'group';
  senderId: string;
  channelId: string | null;
  target: ReplyTarget;
  profileId: string;
  mcpEndpoint: string;
  identityMode: AgentIdentityMode;
  userMessage: ChatMessage;
  userText: string;
  tools: OpenAiToolDefinition[];
  messagesSnapshot: ChatMessage[];
  roundsUsed: number;
  pendingTools: PendingAuthToolItem[];
}

export interface PendingAuthSummary {
  originalEventId: string;
  sessionKey: string;
  chatType: 'direct' | 'group';
  senderId: string;
  channelId: string | null;
  msgId: string | null;
  toolNames: string[];
  pendingToolCount: number;
  pendingTools: Array<{
    toolCallId: string;
    toolName: string;
    requestId: string | null;
    authUrl: string | null;
    missingPermissions: string[];
  }>;
  userTextPreview: string;
  createdAt: string;
  expiresAt: string;
  expiresAtMs: number;
  remainingSeconds: number;
}

export type PendingAuthLookupResult =
  | { status: 'found'; entry: PendingAuthContext }
  | { status: 'expired'; createdAt: string; expiredAt: string }
  | { status: 'not_found' };

interface ExpiredRecord {
  createdAt: string;
  expiredAt: string;
}

/**
 * 从轻推 MCP USER_NOT_AUTHORIZED 错误详情中提取发送给用户的授权提示文案
 */
export function resolveUserAuthMessage(detail: QingtuiMcpErrorDetail): string {
  const authMessage = detail.auth_message?.trim();
  if (authMessage) {
    return authMessage;
  }
  if (detail.auth_url) {
    return `调用工具需要您先完成授权，请点击授权链接确认：${detail.auth_url}`;
  }
  return detail.message?.trim() || '当前工具调用缺少用户授权，请在轻推内完成授权后再试。';
}

/**
 * 从 USER_NOT_AUTHORIZED 的原始 JSON 负载中提取可选 request_id
 */
export function extractAuthRequestId(detail: QingtuiMcpErrorDetail): string | null {
  const raw = detail.rawParsed;
  if (!raw) return null;
  const candidate = raw.request_id;
  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    return candidate.trim();
  }
  return null;
}

/**
 * 构造用户拒绝授权（DENIED）回传给 OpenAI 模型的工具结果 JSON 字符串
 */
export function buildDeniedToolResultContent(
  toolName: string,
  requestId: string | null,
): string {
  return JSON.stringify({
    error_code: 'USER_AUTH_DENIED',
    status: 'DENIED',
    tool_name: toolName,
    request_id: requestId,
    message:
      '用户已拒绝本次工具授权请求，未能获取该工具的数据或执行操作。请礼貌向用户说明无法继续执行该步骤。',
  });
}

/**
 * 构造补授权 APPROVED 回调缺少重签 user_token 时回传给 OpenAI 模型的结构化失败工具结果 JSON 字符串
 */
export function buildMissingReissuedTokenToolResultContent(
  toolName: string,
  requestId: string | null,
): string {
  return JSON.stringify({
    error_code: 'MISSING_REISSUED_USER_TOKEN',
    status: 'APPROVED_WITHOUT_USER_TOKEN',
    tool_name: toolName,
    request_id: requestId,
    message:
      '用户已同意本次授权，但回调事件未携带重签的用户身份令牌（user_token），无法重试该工具。请说明该步骤未能获取结果。',
  });
}

/**
 * 在已发出授权提示的工具项中查找缺失权限完全覆盖 missing 的一项。
 * 同一轮模型并行调用多个缺同一权限的工具时，后续工具复用该项的授权链接，不再重复发送授权提示。
 * missing 为空（服务端未给出缺失权限）或代表项没有授权链接时不合并，避免误把无关授权归并到一起。
 */
export function findCoveringAuthItem(
  notified: PendingAuthToolItem[],
  missing: string[],
): PendingAuthToolItem | undefined {
  if (missing.length === 0) {
    return undefined;
  }
  return notified.find(
    (item) => Boolean(item.authUrl) && missing.every((p) => item.missingPermissions.includes(p)),
  );
}

/**
 * 将 mcp_auth_result 回调事件与挂起上下文中的待授权工具项进行匹配
 * 支持按 request_id、granted_tool_codes、事件内可选 tool_code 精确匹配，支持单轮多工具逐个或一次性授权。
 * 命中项会连带与其共用同一授权链接的工具项（见 findCoveringAuthItem），一次授权结果同时解决它们。
 */
export function matchPendingTools(
  entry: PendingAuthContext,
  authEvent: ParsedMcpAuthResultEvent,
): { matched: PendingAuthToolItem[]; fallbackUsed: boolean } {
  const result = matchPendingToolsDirect(entry, authEvent);
  if (result.matched.length === 0) {
    return result;
  }
  const linkedUrls = new Set(
    result.matched.map((item) => item.authUrl).filter((url): url is string => Boolean(url)),
  );
  const matched = entry.pendingTools.filter(
    (item) =>
      result.matched.includes(item) || (item.authUrl !== null && linkedUrls.has(item.authUrl)),
  );
  return { matched, fallbackUsed: result.fallbackUsed };
}

function matchPendingToolsDirect(
  entry: PendingAuthContext,
  authEvent: ParsedMcpAuthResultEvent,
): { matched: PendingAuthToolItem[]; fallbackUsed: boolean } {
  const pending = entry.pendingTools;
  if (pending.length === 0) {
    return { matched: [], fallbackUsed: false };
  }

  // 1. 优先按 request_id 精确匹配（当 MCP 错误详情中携带过 request_id 时）
  if (authEvent.requestId) {
    const byRequestId = pending.filter((item) => item.requestId === authEvent.requestId);
    if (byRequestId.length > 0) {
      return { matched: byRequestId, fallbackUsed: false };
    }
  }

  const rawEventToolCode = extractRawEventToolCode(authEvent);

  if (authEvent.status === 'APPROVED') {
    if (authEvent.grantedToolCodes.length > 0) {
      const codeSet = new Set(authEvent.grantedToolCodes);
      const byToolCode = pending.filter((item) => codeSet.has(item.toolName));
      if (byToolCode.length > 0) {
        return { matched: byToolCode, fallbackUsed: false };
      }
      // 仅剩单个待授权工具且 granted_tool_codes 使用别名时安全兜底匹配该工具
      if (pending.length === 1) {
        return { matched: [pending[0]], fallbackUsed: true };
      }
      return { matched: [], fallbackUsed: false };
    }

    if (rawEventToolCode) {
      const byRawCode = pending.filter((item) => item.toolName === rawEventToolCode);
      if (byRawCode.length > 0) {
        return { matched: byRawCode, fallbackUsed: false };
      }
    }

    // 服务端省略 granted_tool_codes 时重试当前全部待授权工具
    return { matched: [...pending], fallbackUsed: false };
  }

  if (authEvent.status === 'DENIED') {
    if (rawEventToolCode) {
      const byRawCode = pending.filter((item) => item.toolName === rawEventToolCode);
      if (byRawCode.length > 0) {
        return { matched: byRawCode, fallbackUsed: false };
      }
    }
    if (authEvent.grantedToolCodes.length > 0) {
      const codeSet = new Set(authEvent.grantedToolCodes);
      const byToolCode = pending.filter((item) => codeSet.has(item.toolName));
      if (byToolCode.length > 0) {
        return { matched: byToolCode, fallbackUsed: false };
      }
    }
    // 未指定单个 tool_code 时按顺序匹配最早挂起的工具项（单工具场景直接唯一命中）
    return { matched: [pending[0]], fallbackUsed: pending.length > 1 };
  }

  return { matched: [], fallbackUsed: false };
}

/**
 * 将挂起快照与本轮所有已完成/补授权解决的 tool 消息按 assistant.tool_calls 原始顺序拼装为合法 OpenAI 消息序列
 */
export function assembleResumedMessages(entry: PendingAuthContext): ChatMessage[] {
  const snapshot = structuredClone(entry.messagesSnapshot);
  let lastAssistantIndex = -1;
  for (let i = snapshot.length - 1; i >= 0; i -= 1) {
    if (snapshot[i].role === 'assistant' && Array.isArray(snapshot[i].tool_calls)) {
      lastAssistantIndex = i;
      break;
    }
  }

  if (lastAssistantIndex === -1) {
    return [...snapshot, ...structuredClone(entry.resolvedToolMessages)];
  }

  const prefix = snapshot.slice(0, lastAssistantIndex + 1);
  const existingRoundTools = snapshot.slice(lastAssistantIndex + 1);
  const toolMessageByCallId = new Map<string, ChatMessage>();

  for (const msg of existingRoundTools) {
    if (msg.role === 'tool' && msg.tool_call_id) {
      toolMessageByCallId.set(msg.tool_call_id, msg);
    }
  }
  for (const msg of entry.resolvedToolMessages) {
    if (msg.role === 'tool' && msg.tool_call_id) {
      toolMessageByCallId.set(msg.tool_call_id, structuredClone(msg));
    }
  }

  const assistantToolCalls = snapshot[lastAssistantIndex].tool_calls ?? [];
  const orderedToolMessages: ChatMessage[] = [];
  const emittedIds = new Set<string>();

  for (const call of assistantToolCalls) {
    const found = toolMessageByCallId.get(call.id);
    if (found) {
      orderedToolMessages.push(found);
      emittedIds.add(call.id);
    }
  }

  for (const [callId, msg] of toolMessageByCallId) {
    if (!emittedIds.has(callId)) {
      orderedToolMessages.push(msg);
    }
  }

  return [...prefix, ...orderedToolMessages];
}

/**
 * IM 运行中补授权挂起上下文管理器
 * - 以原提问 event_id 为主键维护内存挂起上下文（默认 2 小时 TTL）
 * - 支持单轮多工具及多轮相继缺授权
 * - 自动清理过期项并记录近期已过期 event_id，便于迟到回调准确记录过期日志
 */
export class PendingAuthManager {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, PendingAuthContext>();
  private readonly expiredRecords = new Map<string, ExpiredRecord>();

  constructor(options?: { ttlMs?: number; now?: () => number }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_PENDING_AUTH_TTL_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  save(input: SavePendingAuthInput): PendingAuthContext {
    const current = this.now();
    this.purgeExpired(current);
    this.expiredRecords.delete(input.originalEventId);

    const context: PendingAuthContext = {
      originalEventId: input.originalEventId,
      sessionKey: input.sessionKey,
      chatType: input.chatType,
      senderId: input.senderId,
      channelId: input.channelId,
      target: structuredClone(input.target),
      profileId: input.profileId,
      mcpEndpoint: input.mcpEndpoint,
      identityMode: input.identityMode,
      userMessage: structuredClone(input.userMessage),
      userText: input.userText,
      tools: structuredClone(input.tools),
      messagesSnapshot: structuredClone(input.messagesSnapshot),
      roundsUsed: input.roundsUsed,
      pendingTools: structuredClone(input.pendingTools),
      resolvedToolMessages: [],
      createdAtMs: current,
      expiresAtMs: current + this.ttlMs,
    };

    this.entries.set(input.originalEventId, context);
    return context;
  }

  lookup(originalEventId: string): PendingAuthLookupResult {
    const current = this.now();
    this.purgeExpired(current);

    const existing = this.entries.get(originalEventId);
    if (existing) {
      return { status: 'found', entry: existing };
    }

    const expired = this.expiredRecords.get(originalEventId);
    if (expired) {
      return {
        status: 'expired',
        createdAt: expired.createdAt,
        expiredAt: expired.expiredAt,
      };
    }

    return { status: 'not_found' };
  }

  refreshExpiry(originalEventId: string): void {
    const entry = this.entries.get(originalEventId);
    if (!entry) return;
    entry.expiresAtMs = this.now() + this.ttlMs;
  }

  delete(originalEventId: string): boolean {
    const current = this.now();
    this.purgeExpired(current);
    return this.entries.delete(originalEventId);
  }

  clearAll(): number {
    const current = this.now();
    this.purgeExpired(current);
    const count = this.entries.size;
    this.entries.clear();
    return count;
  }

  listSummaries(): PendingAuthSummary[] {
    const current = this.now();
    this.purgeExpired(current);

    return Array.from(this.entries.values())
      .map((entry) => ({
        originalEventId: entry.originalEventId,
        sessionKey: entry.sessionKey,
        chatType: entry.chatType,
        senderId: entry.senderId,
        channelId: entry.channelId,
        msgId: entry.target.msgId,
        toolNames: entry.pendingTools.map((tool) => tool.toolName),
        pendingToolCount: entry.pendingTools.length,
        pendingTools: entry.pendingTools.map((tool) => ({
          toolCallId: tool.toolCallId,
          toolName: tool.toolName,
          requestId: tool.requestId,
          authUrl: tool.authUrl,
          missingPermissions: [...tool.missingPermissions],
        })),
        userTextPreview: truncatePreview(entry.userText, 80, { trim: true }),
        createdAt: new Date(entry.createdAtMs).toISOString(),
        expiresAt: new Date(entry.expiresAtMs).toISOString(),
        expiresAtMs: entry.expiresAtMs,
        remainingSeconds: Math.max(0, Math.floor((entry.expiresAtMs - current) / 1000)),
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private purgeExpired(current: number): void {
    for (const [eventId, entry] of this.entries) {
      if (current >= entry.expiresAtMs) {
        this.entries.delete(eventId);
        this.recordExpired(eventId, {
          createdAt: new Date(entry.createdAtMs).toISOString(),
          expiredAt: new Date(entry.expiresAtMs).toISOString(),
        });
      }
    }
  }

  private recordExpired(eventId: string, record: ExpiredRecord): void {
    this.expiredRecords.delete(eventId);
    this.expiredRecords.set(eventId, record);
    if (this.expiredRecords.size > MAX_EXPIRED_HISTORY) {
      const oldestKey = this.expiredRecords.keys().next().value;
      if (oldestKey !== undefined) {
        this.expiredRecords.delete(oldestKey);
      }
    }
  }
}

function extractRawEventToolCode(authEvent: ParsedMcpAuthResultEvent): string | null {
  const rawEvent = authEvent.raw?.event;
  if (!rawEvent || typeof rawEvent !== 'object') return null;
  const candidate = (rawEvent as Record<string, unknown>).tool_code;
  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    return candidate.trim();
  }
  return null;
}
