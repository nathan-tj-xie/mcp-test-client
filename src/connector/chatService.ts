import crypto from 'node:crypto';
import { OpenAiCompatibleClient } from '../llm/client.js';
import { DEFAULT_MAX_TOOL_ROUNDS, runToolCallingLoop } from '../llm/toolLoop.js';
import type { ChatMessage } from '../llm/types.js';
import { mcpToolsToOpenAiTools } from '../mcp/client.js';
import type { ObservabilityBus } from '../observability/bus.js';
import { HttpError } from '../server/httpUtils.js';
import { truncatePreview } from '../utils/format.js';
import type { ConnectorMcpService } from './mcpService.js';
import type { ConnectorOAuthService } from './oauthService.js';
import type {
  ConnectorChatAuthLink,
  ConnectorChatClearResult,
  ConnectorChatHistorySnapshot,
  ConnectorChatMessage,
  ConnectorChatSendResult,
  ConnectorChatToolCallDetail,
  ConnectorChatTurnStatus,
} from './types.js';

export const DEFAULT_MAX_CONNECTOR_CHAT_TURNS = 20;
export const CONNECTOR_CHAT_SOURCE = 'connector_chat' as const;
export const CONNECTOR_CHAT_SOURCE_LABEL = '连接器网页对话' as const;

interface StoredChatTurn {
  turnId: string;
  userMessage: ConnectorChatMessage;
  assistantMessage: ConnectorChatMessage;
}

export interface ConnectorChatServiceOptions {
  connectorOAuth: ConnectorOAuthService;
  connectorMcp: ConnectorMcpService;
  observability: ObservabilityBus;
  llmClient?: OpenAiCompatibleClient;
  maxTurns?: number;
  now?: () => number;
}

/**
 * 连接器测试台网页对话服务
 * 复用共享 OpenAI 兼容模型配置与 20 轮工具调用循环，使用当前连接器用户身份令牌调用轻推 MCP Server，
 * 维护独立于 IM 会话的内存对话历史（最多 20 轮），并将全链路模型与 MCP 调用写入实时观测面板。
 */
export class ConnectorChatService {
  private readonly connectorOAuth: ConnectorOAuthService;
  private readonly connectorMcp: ConnectorMcpService;
  private readonly observability: ObservabilityBus;
  private readonly llmClient: OpenAiCompatibleClient;
  private readonly maxTurns: number;
  private readonly now: () => number;
  private readonly turnsByProfile = new Map<string, StoredChatTurn[]>();
  private readonly queuesByProfile = new Map<string, Promise<unknown>>();

  constructor(options: ConnectorChatServiceOptions) {
    this.connectorOAuth = options.connectorOAuth;
    this.connectorMcp = options.connectorMcp;
    this.observability = options.observability;
    this.now = options.now ?? (() => Date.now());
    this.llmClient = options.llmClient ?? new OpenAiCompatibleClient({ now: this.now });
    this.maxTurns = options.maxTurns ?? DEFAULT_MAX_CONNECTOR_CHAT_TURNS;
  }

  getHistory(profileId?: string): ConnectorChatHistorySnapshot {
    const profile = this.connectorOAuth.getProfile(profileId);
    return this.buildHistorySnapshot(profile.id);
  }

  clearHistory(profileId?: string): ConnectorChatClearResult {
    const profile = this.connectorOAuth.getProfile(profileId);
    const existing = this.turnsByProfile.get(profile.id) ?? [];
    const clearedTurns = countLlmTurns(existing);
    const clearedTotal = existing.length;
    this.turnsByProfile.delete(profile.id);

    this.observability.record({
      type: 'system',
      summary: `已清空连接器网页对话历史（方案 ${profile.name}，共 ${clearedTotal} 轮记录）`,
      correlationId: profile.id,
      payload: {
        source: CONNECTOR_CHAT_SOURCE,
        sourceLabel: CONNECTOR_CHAT_SOURCE_LABEL,
        action: 'clear_chat_history',
        profileId: profile.id,
        clearedTurns,
        clearedTotal,
      },
    });

    return {
      profileId: profile.id,
      clearedTurns,
      history: this.buildHistorySnapshot(profile.id),
    };
  }

  async sendMessage(rawMessage: string, profileId?: string): Promise<ConnectorChatSendResult> {
    const userText = rawMessage.trim();
    if (!userText) {
      throw new HttpError(400, 'Chat message must not be empty', 'EMPTY_MESSAGE', '对话消息不能为空');
    }

    const profile = this.connectorOAuth.getProfile(profileId);
    if (!profile.llm.baseUrl.trim() || !profile.llm.model.trim()) {
      throw new HttpError(
        400,
        'OpenAI-compatible LLM baseUrl and model are required',
        'MISSING_LLM_CONFIG',
        '请先在「全局配置与环境预设」中填写 OpenAI 兼容模型的 baseUrl 与 model',
      );
    }

    return this.enqueueForProfile(profile.id, () => this.executeTurn(profile.id, userText));
  }

  private enqueueForProfile<T>(profileId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queuesByProfile.get(profileId) ?? Promise.resolve();
    const run = previous.then(task, task);
    // 队列尾节点吞掉 rejection，避免返回给调用方之外产生未捕获的 unhandledRejection
    const tail = run
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.queuesByProfile.get(profileId) === tail) {
          this.queuesByProfile.delete(profileId);
        }
      });
    this.queuesByProfile.set(profileId, tail);
    return run;
  }

  private async executeTurn(
    profileId: string,
    userText: string,
  ): Promise<ConnectorChatSendResult> {
    const profile = this.connectorOAuth.getProfile(profileId);
    const turnId = `cchat_${crypto.randomUUID().slice(0, 12)}`;
    const userCreatedAt = new Date(this.now()).toISOString();
    const userMessage: ConnectorChatMessage = {
      id: `${turnId}_user`,
      turnId,
      role: 'user',
      content: userText,
      createdAt: userCreatedAt,
    };

    const obsCtx = {
      channel: CONNECTOR_CHAT_SOURCE,
      correlationId: turnId,
    } as const;

    // 1. 拉取当前连接器用户身份令牌对应的 MCP 工具列表（自动遵循「临近过期自动刷新」开关）
    let listResult;
    try {
      listResult = await this.connectorMcp.listTools(profile.id, obsCtx);
    } catch (error) {
      if (error instanceof HttpError) {
        if (
          error.code === 'MISSING_CONNECTOR_TOKEN' ||
          error.code === 'MISSING_MCP_ENDPOINT'
        ) {
          throw error;
        }
        // 自动刷新令牌失败等上游异常：优雅返回引导，不抛出未捕获错误
        const hint =
          '自动刷新连接器用户身份令牌失败，请手动点击「刷新令牌（Refresh）」或重新发起连接器授权。';
        const replyText = `无法使用当前连接器用户身份令牌连接轻推 MCP Server：${error.message}。${hint}`;
        return this.finalizeTurn({
          profileId: profile.id,
          turnId,
          ok: false,
          status: 'token_expired',
          replyText,
          model: profile.llm.model,
          roundsUsed: 0,
          tokenRefreshed: false,
          toolCount: 0,
          toolCalls: [],
          authLinks: [],
          isUnauthorized: true,
          errorCode: error.code || 'TOKEN_REFRESH_FAILED',
          wwwAuthenticate: null,
          hint,
          userMessage,
          excludeFromLlm: true,
        });
      }
      throw error;
    }

    let anyTokenRefreshed = listResult.tokenRefreshed;

    if (listResult.isUnauthorized) {
      const hint =
        listResult.hint ||
        '连接器用户身份令牌无效或已过期（HTTP 401）。请点击「刷新令牌（Refresh）」续期，或重新发起连接器授权后再继续对话。';
      const replyText =
        '连接器用户身份令牌无效或已过期（HTTP 401），无法拉取轻推 MCP 工具列表。请刷新令牌或重新发起连接器授权后再继续对话。';
      return this.finalizeTurn({
        profileId: profile.id,
        turnId,
        ok: false,
        status: 'token_expired',
        replyText,
        model: profile.llm.model,
        roundsUsed: 0,
        tokenRefreshed: anyTokenRefreshed,
        toolCount: 0,
        toolCalls: [],
        authLinks: [],
        isUnauthorized: true,
        errorCode: 'HTTP_401',
        wwwAuthenticate: listResult.wwwAuthenticate,
        hint,
        userMessage,
        excludeFromLlm: true,
      });
    }

    if (!listResult.ok) {
      const replyText = `拉取轻推 MCP 工具列表失败（HTTP ${listResult.httpStatus ?? 'N/A'}）：${listResult.errorMessage || '未知错误'}`;
      return this.finalizeTurn({
        profileId: profile.id,
        turnId,
        ok: false,
        status: 'error',
        replyText,
        model: profile.llm.model,
        roundsUsed: 0,
        tokenRefreshed: anyTokenRefreshed,
        toolCount: 0,
        toolCalls: [],
        authLinks: [],
        isUnauthorized: false,
        errorCode: listResult.errorCode || 'MCP_LIST_TOOLS_FAILED',
        wwwAuthenticate: listResult.wwwAuthenticate,
        hint: '请确认轻推 MCP Server 地址配置正确且服务可达后重试。',
        userMessage,
        excludeFromLlm: true,
      });
    }

    const openAiTools = mcpToolsToOpenAiTools(listResult.tools);
    const historyMessages = this.buildLlmHistoryMessages(profile.id);
    const initialMessages: ChatMessage[] = [];
    if (profile.llm.systemPrompt.trim()) {
      initialMessages.push({
        role: 'system',
        content: profile.llm.systemPrompt.trim(),
      });
    }
    initialMessages.push(...historyMessages, {
      role: 'user',
      content: userText,
    });

    const turnToolCalls: ConnectorChatToolCallDetail[] = [];
    const turnAuthLinks: ConnectorChatAuthLink[] = [];
    const seenAuthLinkKeys = new Set<string>();
    let abortWwwAuthenticate: string | null = null;
    let abortHint: string | null = null;

    try {
      const loopResult = await runToolCallingLoop({
        llmClient: this.llmClient,
        llmConfig: profile.llm,
        initialMessages,
        tools: openAiTools,
        maxRounds: DEFAULT_MAX_TOOL_ROUNDS,
        onLlmRequest: ({ round, messages: reqMessages, tools }) => {
          this.observability.record({
            type: 'llm',
            summary: `请求大模型 ${profile.llm.model}（${CONNECTOR_CHAT_SOURCE_LABEL}，第 ${round} 轮，消息数 ${reqMessages.length}${tools.length > 0 ? `，工具数 ${tools.length}` : ''}）`,
            correlationId: turnId,
            payload: {
              source: CONNECTOR_CHAT_SOURCE,
              sourceLabel: CONNECTOR_CHAT_SOURCE_LABEL,
              phase: 'request',
              round,
              profileId: profile.id,
              baseUrl: profile.llm.baseUrl,
              model: profile.llm.model,
              messageCount: reqMessages.length,
              historyMessageCount: historyMessages.length,
              toolCount: tools.length,
              toolNames: tools.map((t) => t.function.name),
              userTextPreview: truncatePreview(userText, 120, { trim: true }),
            },
          });
        },
        onLlmResponse: ({ round, completion }) => {
          this.observability.record({
            type: 'llm',
            summary:
              completion.toolCalls.length > 0
                ? `${CONNECTOR_CHAT_SOURCE_LABEL}大模型第 ${round} 轮发起 ${completion.toolCalls.length} 个工具调用（${completion.toolCalls.map((c) => c.function.name).join(', ')}）`
                : `${CONNECTOR_CHAT_SOURCE_LABEL}大模型第 ${round} 轮响应成功（${completion.model}，耗时 ${completion.durationMs}ms）`,
            correlationId: turnId,
            payload: {
              source: CONNECTOR_CHAT_SOURCE,
              sourceLabel: CONNECTOR_CHAT_SOURCE_LABEL,
              phase: 'response',
              round,
              profileId: profile.id,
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
              replyPreview: truncatePreview(completion.content, 120, { trim: true }),
            },
          });
        },
        onMaxRoundsExceeded: ({ maxRounds, toolTraces }) => {
          this.observability.record({
            type: 'llm',
            summary: `${CONNECTOR_CHAT_SOURCE_LABEL}工具调用循环达到最大上限（${maxRounds} 轮），已中止继续调用`,
            correlationId: turnId,
            payload: {
              source: CONNECTOR_CHAT_SOURCE,
              sourceLabel: CONNECTOR_CHAT_SOURCE_LABEL,
              phase: 'max_rounds_exceeded',
              profileId: profile.id,
              maxRounds,
              maxRoundsExceeded: true,
              toolCallCount: toolTraces.length,
            },
          });
        },
        executeTool: async ({ round, toolCall, toolName, parsedArgs, rawArguments }) => {
          let callResult;
          try {
            callResult = await this.connectorMcp.callTool(
              { name: toolName, arguments: parsedArgs },
              profile.id,
              obsCtx,
            );
          } catch (error) {
            const errMsg = error instanceof Error ? error.message : String(error);
            const errCode = error instanceof HttpError ? error.code : 'MCP_CALL_FAILED';
            const isTokenErr =
              errCode === 'MISSING_CONNECTOR_TOKEN' ||
              errCode === 'OAUTH_REQUEST_FAILED' ||
              errCode === 'INVALID_TOKEN_RESPONSE';
            turnToolCalls.push({
              round,
              toolCallId: toolCall.id,
              toolName,
              arguments: parsedArgs,
              rawArguments,
              ok: false,
              isError: true,
              isUnauthorized: isTokenErr,
              httpStatus: isTokenErr ? 401 : null,
              errorCode: errCode,
              errorMessage: errMsg,
              contentText: errMsg,
              durationMs: 0,
              tokenRefreshed: false,
              authRequired: null,
            });
            if (isTokenErr) {
              abortHint =
                '连接器用户身份令牌失效或自动刷新失败，请手动刷新令牌或重新发起连接器授权后再继续对话。';
              return {
                kind: 'abort',
                abortCode: 'MCP_HTTP_401',
                abortReason: errMsg,
                replyText: `${abortHint}（${errMsg}）`,
              };
            }
            return {
              kind: 'result',
              isError: true,
              content: JSON.stringify({ error_code: errCode, message: errMsg }),
            };
          }

          if (callResult.tokenRefreshed) {
            anyTokenRefreshed = true;
          }

          turnToolCalls.push({
            round,
            toolCallId: toolCall.id,
            toolName,
            arguments: parsedArgs,
            rawArguments,
            ok: callResult.ok,
            isError: callResult.isError,
            isUnauthorized: callResult.isUnauthorized,
            httpStatus: callResult.httpStatus,
            errorCode: callResult.errorCode,
            errorMessage: callResult.errorMessage,
            contentText: callResult.contentText,
            durationMs: callResult.durationMs,
            tokenRefreshed: callResult.tokenRefreshed,
            authRequired: callResult.authRequired,
          });

          if (callResult.isUnauthorized) {
            abortWwwAuthenticate = callResult.wwwAuthenticate;
            abortHint =
              callResult.hint ||
              '连接器用户身份令牌无效或已过期（HTTP 401）。请点击「刷新令牌（Refresh）」续期，或重新发起连接器授权后再继续对话。';
            return {
              kind: 'abort',
              abortCode: 'MCP_HTTP_401',
              abortReason: callResult.wwwAuthenticate || 'MCP returned HTTP 401 Unauthorized',
              replyText:
                '连接器用户身份令牌无效或已过期（HTTP 401），工具调用已中止。请刷新令牌或重新发起连接器授权后再继续对话。',
            };
          }

          // 外部连接器场景：记录结构化授权链接并回传工具错误 JSON 给模型自然收尾，供用户在网页完成补授权后继续对话重试
          if (callResult.authRequired) {
            const dedupKey = `${toolName}|${callResult.authRequired.authUrl}`;
            if (!seenAuthLinkKeys.has(dedupKey)) {
              seenAuthLinkKeys.add(dedupKey);
              turnAuthLinks.push({
                toolName,
                authUrl: callResult.authRequired.authUrl,
                authMessage: callResult.authRequired.authMessage,
                missingPermissions: [...callResult.authRequired.missingPermissions],
                firstAuth: callResult.authRequired.firstAuth,
              });
            }
          }

          return {
            kind: 'result',
            isError: callResult.isError,
            content: callResult.contentText || JSON.stringify(callResult.raw),
          };
        },
      });

      if (loopResult.status === 'aborted' && loopResult.abortCode === 'MCP_HTTP_401') {
        return this.finalizeTurn({
          profileId: profile.id,
          turnId,
          ok: false,
          status: 'token_expired',
          replyText: loopResult.replyText,
          model: loopResult.lastCompletion?.model ?? profile.llm.model,
          roundsUsed: loopResult.roundsUsed,
          tokenRefreshed: anyTokenRefreshed,
          toolCount: openAiTools.length,
          toolCalls: turnToolCalls,
          authLinks: turnAuthLinks,
          isUnauthorized: true,
          errorCode: 'HTTP_401',
          wwwAuthenticate: abortWwwAuthenticate,
          hint: abortHint,
          userMessage,
          excludeFromLlm: true,
        });
      }

      if (loopResult.status === 'max_rounds_exceeded') {
        return this.finalizeTurn({
          profileId: profile.id,
          turnId,
          ok: true,
          status: 'max_rounds_exceeded',
          replyText: loopResult.replyText,
          model: loopResult.lastCompletion?.model ?? profile.llm.model,
          roundsUsed: loopResult.roundsUsed,
          tokenRefreshed: anyTokenRefreshed,
          toolCount: openAiTools.length,
          toolCalls: turnToolCalls,
          authLinks: turnAuthLinks,
          isUnauthorized: false,
          errorCode: 'MAX_TOOL_ROUNDS_EXCEEDED',
          wwwAuthenticate: null,
          hint: '模型连续调用工具已达到最大 20 轮上限，请尝试缩小问题范围或更换提示词。',
          userMessage,
          excludeFromLlm: true,
        });
      }

      return this.finalizeTurn({
        profileId: profile.id,
        turnId,
        ok: true,
        status: 'completed',
        replyText: loopResult.replyText,
        model: loopResult.lastCompletion?.model ?? profile.llm.model,
        roundsUsed: loopResult.roundsUsed,
        tokenRefreshed: anyTokenRefreshed,
        toolCount: openAiTools.length,
        toolCalls: turnToolCalls,
        authLinks: turnAuthLinks,
        isUnauthorized: false,
        errorCode: null,
        wwwAuthenticate: null,
        hint: null,
        userMessage,
        excludeFromLlm: false,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.observability.record({
        type: 'llm',
        summary: `${CONNECTOR_CHAT_SOURCE_LABEL}大模型调用失败：${message}`,
        correlationId: turnId,
        payload: {
          source: CONNECTOR_CHAT_SOURCE,
          sourceLabel: CONNECTOR_CHAT_SOURCE_LABEL,
          phase: 'error',
          profileId: profile.id,
          baseUrl: profile.llm.baseUrl,
          model: profile.llm.model,
          error: message,
        },
      });

      return this.finalizeTurn({
        profileId: profile.id,
        turnId,
        ok: false,
        status: 'error',
        replyText: `调用大模型失败：${message}`,
        model: profile.llm.model,
        roundsUsed: 0,
        tokenRefreshed: anyTokenRefreshed,
        toolCount: openAiTools.length,
        toolCalls: turnToolCalls,
        authLinks: turnAuthLinks,
        isUnauthorized: false,
        errorCode: 'LLM_ERROR',
        wwwAuthenticate: null,
        hint: '请检查「全局配置与环境预设」中的 OpenAI 兼容模型地址、API Key 与模型名称是否正确。',
        userMessage,
        excludeFromLlm: true,
      });
    }
  }

  private finalizeTurn(params: {
    profileId: string;
    turnId: string;
    ok: boolean;
    status: ConnectorChatTurnStatus;
    replyText: string;
    model: string;
    roundsUsed: number;
    tokenRefreshed: boolean;
    toolCount: number;
    toolCalls: ConnectorChatToolCallDetail[];
    authLinks: ConnectorChatAuthLink[];
    isUnauthorized: boolean;
    errorCode: string | null;
    wwwAuthenticate: string | null;
    hint: string | null;
    userMessage: ConnectorChatMessage;
    excludeFromLlm: boolean;
  }): ConnectorChatSendResult {
    const assistantMessage: ConnectorChatMessage = {
      id: `${params.turnId}_assistant`,
      turnId: params.turnId,
      role: 'assistant',
      content: params.replyText,
      createdAt: new Date(this.now()).toISOString(),
      status: params.status,
      model: params.model,
      roundsUsed: params.roundsUsed,
      tokenRefreshed: params.tokenRefreshed,
      toolCalls: params.toolCalls,
      authLinks: params.authLinks,
      errorCode: params.errorCode,
      isUnauthorized: params.isUnauthorized,
      wwwAuthenticate: params.wwwAuthenticate,
      hint: params.hint,
      excludeFromLlm: params.excludeFromLlm,
    };

    const list = this.turnsByProfile.get(params.profileId) ?? [];
    list.push({
      turnId: params.turnId,
      userMessage: params.userMessage,
      assistantMessage,
    });
    const trimmed = trimStoredTurns(list, this.maxTurns);
    this.turnsByProfile.set(params.profileId, trimmed);

    return {
      ok: params.ok,
      profileId: params.profileId,
      turnId: params.turnId,
      status: params.status,
      replyText: params.replyText,
      model: params.model,
      roundsUsed: params.roundsUsed,
      tokenRefreshed: params.tokenRefreshed,
      toolCount: params.toolCount,
      toolCalls: params.toolCalls,
      authLinks: params.authLinks,
      isUnauthorized: params.isUnauthorized,
      errorCode: params.errorCode,
      wwwAuthenticate: params.wwwAuthenticate,
      hint: params.hint,
      userMessage: params.userMessage,
      assistantMessage,
      history: this.buildHistorySnapshot(params.profileId),
    };
  }

  private buildLlmHistoryMessages(profileId: string): ChatMessage[] {
    const turns = this.turnsByProfile.get(profileId) ?? [];
    const messages: ChatMessage[] = [];
    for (const turn of turns) {
      if (turn.assistantMessage.excludeFromLlm) continue;
      messages.push({ role: 'user', content: turn.userMessage.content });
      messages.push({ role: 'assistant', content: turn.assistantMessage.content });
    }
    return messages;
  }

  private buildHistorySnapshot(profileId: string): ConnectorChatHistorySnapshot {
    const turns = this.turnsByProfile.get(profileId) ?? [];
    const messages: ConnectorChatMessage[] = [];
    for (const turn of turns) {
      messages.push(structuredClone(turn.userMessage), structuredClone(turn.assistantMessage));
    }
    return {
      profileId,
      maxTurns: this.maxTurns,
      turnCount: countLlmTurns(turns),
      messages,
    };
  }
}

function countLlmTurns(turns: StoredChatTurn[]): number {
  let count = 0;
  for (const turn of turns) {
    if (!turn.assistantMessage.excludeFromLlm) {
      count += 1;
    }
  }
  return count;
}

function trimStoredTurns(turns: StoredChatTurn[], maxTurns: number): StoredChatTurn[] {
  if (maxTurns <= 0) return [];
  const result = [...turns];
  // 保持参与模型上下文的有效对话不超过 maxTurns 轮，同时限制总体展示记录数量
  while (countLlmTurns(result) > maxTurns) {
    result.shift();
  }
  const maxDisplayTurns = maxTurns * 2;
  if (result.length > maxDisplayTurns) {
    return result.slice(result.length - maxDisplayTurns);
  }
  return result;
}
