import type { ChatMessage } from '../llm/types.js';

export const DEFAULT_MAX_SESSION_TURNS = 20;

export interface SessionMeta {
  chatType: 'direct' | 'group';
  senderId: string;
  channelId: string | null;
}

export interface AgentSessionSummary {
  sessionKey: string;
  chatType: 'direct' | 'group';
  senderId: string;
  channelId: string | null;
  turnCount: number;
  messageCount: number;
  lastMessageAt: string;
  lastUserPreview: string;
}

interface SessionRecord {
  sessionKey: string;
  chatType: 'direct' | 'group';
  senderId: string;
  channelId: string | null;
  messages: ChatMessage[];
  lastMessageAt: string;
  lastUserPreview: string;
}

/**
 * 测试智能体会话记忆与串行队列管理器
 * - 单聊按 direct:<senderId> 隔离，群聊按 group:<channelId>:<senderId> 隔离
 * - 每个会话保留最近 20 轮对话上下文（以 user 消息作为每轮起点）
 * - 同会话任务严格串行排队，不同会话互不阻塞
 */
export class AgentSessionManager {
  private readonly maxTurns: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(options?: { maxTurns?: number; now?: () => number }) {
    this.maxTurns = options?.maxTurns ?? DEFAULT_MAX_SESSION_TURNS;
    this.now = options?.now ?? (() => Date.now());
  }

  enqueue(sessionKey: string, task: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(sessionKey) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.finally(() => {
      if (this.queues.get(sessionKey) === tail) {
        this.queues.delete(sessionKey);
      }
    });
    this.queues.set(sessionKey, tail);
    return tail;
  }

  getHistory(sessionKey: string): ChatMessage[] {
    const record = this.sessions.get(sessionKey);
    if (!record) return [];
    return structuredClone(record.messages);
  }

  appendMessages(
    sessionKey: string,
    meta: SessionMeta,
    newMessages: ChatMessage[],
    lastUserText?: string,
  ): void {
    const nowIso = new Date(this.now()).toISOString();
    const existing = this.sessions.get(sessionKey);
    const merged = existing
      ? [...existing.messages, ...structuredClone(newMessages)]
      : structuredClone(newMessages);
    const trimmed = trimMessagesByTurns(merged, this.maxTurns);

    const preview =
      lastUserText !== undefined
        ? truncatePreview(lastUserText)
        : existing?.lastUserPreview ?? '';

    this.sessions.set(sessionKey, {
      sessionKey,
      chatType: meta.chatType,
      senderId: meta.senderId,
      channelId: meta.channelId,
      messages: trimmed,
      lastMessageAt: nowIso,
      lastUserPreview: preview,
    });
  }

  clearSession(sessionKey: string): boolean {
    return this.sessions.delete(sessionKey);
  }

  clearAll(): number {
    const count = this.sessions.size;
    this.sessions.clear();
    return count;
  }

  listSummaries(): AgentSessionSummary[] {
    return Array.from(this.sessions.values())
      .map((record) => ({
        sessionKey: record.sessionKey,
        chatType: record.chatType,
        senderId: record.senderId,
        channelId: record.channelId,
        turnCount: countUserTurns(record.messages),
        messageCount: record.messages.length,
        lastMessageAt: record.lastMessageAt,
        lastUserPreview: record.lastUserPreview,
      }))
      .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
  }
}

function countUserTurns(messages: ChatMessage[]): number {
  let turns = 0;
  for (const msg of messages) {
    if (msg.role === 'user') {
      turns += 1;
    }
  }
  return turns;
}

function trimMessagesByTurns(messages: ChatMessage[], maxTurns: number): ChatMessage[] {
  if (maxTurns <= 0) return [];
  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i].role === 'user') {
      userIndices.push(i);
    }
  }
  if (userIndices.length <= maxTurns) {
    return messages;
  }
  const startIndex = userIndices[userIndices.length - maxTurns];
  return messages.slice(startIndex);
}

function truncatePreview(text: string, maxLen = 80): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen)}...`;
}
