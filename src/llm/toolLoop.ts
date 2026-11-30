import type { LlmConfig } from '../config/types.js';
import type { OpenAiCompatibleClient } from './client.js';
import type {
  ChatCompletionRequest,
  ChatCompletionResult,
  ChatMessage,
  OpenAiToolCall,
  OpenAiToolDefinition,
} from './types.js';

export const DEFAULT_MAX_TOOL_ROUNDS = 8;

export interface ToolCallTraceEntry {
  round: number;
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  rawArguments: string;
  isError: boolean;
  outputPreview: string;
  meta?: Record<string, unknown>;
}

export interface ToolExecutionRequest {
  round: number;
  toolCall: OpenAiToolCall;
  toolName: string;
  parsedArgs: Record<string, unknown>;
  rawArguments: string;
  /** 截至当前工具调用前（已含本轮 assistant tool_calls 消息）的完整消息快照，供挂起续答场景保存 */
  messagesSnapshot: ChatMessage[];
}

export type ToolExecutionOutcome =
  | {
      kind: 'result';
      content: string;
      isError?: boolean;
      meta?: Record<string, unknown>;
    }
  | {
      kind: 'suspend';
      suspendCode: string;
      suspendReason: string;
      meta?: Record<string, unknown>;
    }
  | {
      kind: 'abort';
      abortCode: string;
      abortReason: string;
      replyText: string;
      meta?: Record<string, unknown>;
    };

export interface RunToolCallingLoopOptions {
  llmClient: OpenAiCompatibleClient;
  llmConfig: LlmConfig;
  initialMessages: ChatMessage[];
  tools?: OpenAiToolDefinition[];
  maxRounds?: number;
  signal?: AbortSignal;
  executeTool?: (request: ToolExecutionRequest) => Promise<ToolExecutionOutcome>;
  /** 可选覆盖每轮模型调用（例如供单聊流式回复或自定义适配复用同一循环骨架） */
  customCompletion?: (
    request: ChatCompletionRequest & { round: number },
  ) => Promise<ChatCompletionResult>;
  onLlmRequest?: (ctx: {
    round: number;
    messages: ChatMessage[];
    tools: OpenAiToolDefinition[];
  }) => void | Promise<void>;
  onLlmResponse?: (ctx: {
    round: number;
    completion: ChatCompletionResult;
  }) => void | Promise<void>;
  onMaxRoundsExceeded?: (ctx: {
    maxRounds: number;
    messages: ChatMessage[];
    toolTraces: ToolCallTraceEntry[];
  }) => void | Promise<void>;
}

export interface ToolCallingLoopResult {
  status: 'completed' | 'aborted' | 'suspended' | 'max_rounds_exceeded';
  replyText: string;
  messages: ChatMessage[];
  roundsUsed: number;
  toolTraces: ToolCallTraceEntry[];
  lastCompletion: ChatCompletionResult | null;
  abortCode?: string;
  abortReason?: string;
}

/**
 * 共享 OpenAI 多轮工具调用循环引擎（默认上限 8 轮）
 * 供测试智能体、IM 补授权续答、单聊流式回复与连接器测试台网页对话共同复用。
 */
export async function runToolCallingLoop(
  options: RunToolCallingLoopOptions,
): Promise<ToolCallingLoopResult> {
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
  const tools = options.tools ?? [];
  const workingMessages: ChatMessage[] = structuredClone(options.initialMessages);
  const toolTraces: ToolCallTraceEntry[] = [];
  let lastCompletion: ChatCompletionResult | null = null;

  for (let round = 1; round <= maxRounds; round += 1) {
    if (options.onLlmRequest) {
      await options.onLlmRequest({
        round,
        messages: workingMessages,
        tools,
      });
    }

    const request: ChatCompletionRequest = {
      config: options.llmConfig,
      messages: workingMessages,
      tools: tools.length > 0 ? tools : undefined,
      signal: options.signal,
    };

    const completion = options.customCompletion
      ? await options.customCompletion({ ...request, round })
      : await options.llmClient.createChatCompletion(request);
    lastCompletion = completion;

    if (options.onLlmResponse) {
      await options.onLlmResponse({ round, completion });
    }

    if (completion.toolCalls.length === 0) {
      const replyText = completion.content.trim() || '（模型未返回文本内容）';
      workingMessages.push({
        role: 'assistant',
        content: replyText,
      });
      return {
        status: 'completed',
        replyText,
        messages: workingMessages,
        roundsUsed: round,
        toolTraces,
        lastCompletion,
      };
    }

    // 模型返回了 tool_calls：先将本轮 assistant 消息写入上下文
    workingMessages.push({
      role: 'assistant',
      content: completion.content || null,
      tool_calls: completion.toolCalls,
    });

    if (!options.executeTool) {
      const fallbackReply =
        completion.content.trim() || '当前未配置可用的工具执行器，无法处理模型发起的工具调用。';
      return {
        status: 'aborted',
        abortCode: 'NO_TOOL_EXECUTOR',
        abortReason: 'Model requested tool calls but no executeTool handler was provided',
        replyText: fallbackReply,
        messages: workingMessages,
        roundsUsed: round,
        toolTraces,
        lastCompletion,
      };
    }

    let suspendedInRound = false;
    let suspendCode: string | undefined;
    let suspendReason: string | undefined;

    for (const toolCall of completion.toolCalls) {
      const parsedResult = parseToolArguments(toolCall.function.arguments);
      let outcome: ToolExecutionOutcome;

      if (!parsedResult.ok) {
        outcome = {
          kind: 'result',
          isError: true,
          content: JSON.stringify({
            error_code: 'INVALID_TOOL_ARGUMENTS',
            message: `Invalid JSON arguments for tool ${toolCall.function.name}: ${parsedResult.error}`,
          }),
        };
      } else {
        outcome = await options.executeTool({
          round,
          toolCall,
          toolName: toolCall.function.name,
          parsedArgs: parsedResult.value,
          rawArguments: toolCall.function.arguments,
          messagesSnapshot: structuredClone(workingMessages),
        });
      }

      if (outcome.kind === 'abort') {
        toolTraces.push({
          round,
          toolCallId: toolCall.id,
          toolName: toolCall.function.name,
          arguments: parsedResult.ok ? parsedResult.value : {},
          rawArguments: toolCall.function.arguments,
          isError: true,
          outputPreview: truncatePreview(outcome.replyText),
          meta: outcome.meta,
        });
        return {
          status: 'aborted',
          abortCode: outcome.abortCode,
          abortReason: outcome.abortReason,
          replyText: outcome.replyText,
          messages: workingMessages,
          roundsUsed: round,
          toolTraces,
          lastCompletion,
        };
      }

      if (outcome.kind === 'suspend') {
        toolTraces.push({
          round,
          toolCallId: toolCall.id,
          toolName: toolCall.function.name,
          arguments: parsedResult.ok ? parsedResult.value : {},
          rawArguments: toolCall.function.arguments,
          isError: true,
          outputPreview: truncatePreview(outcome.suspendReason),
          meta: outcome.meta,
        });
        if (!suspendedInRound) {
          suspendedInRound = true;
          suspendCode = outcome.suspendCode;
          suspendReason = outcome.suspendReason;
        }
        continue;
      }

      toolTraces.push({
        round,
        toolCallId: toolCall.id,
        toolName: toolCall.function.name,
        arguments: parsedResult.ok ? parsedResult.value : {},
        rawArguments: toolCall.function.arguments,
        isError: Boolean(outcome.isError),
        outputPreview: truncatePreview(outcome.content),
        meta: outcome.meta,
      });

      workingMessages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        name: toolCall.function.name,
        content: outcome.content,
      });
    }

    if (suspendedInRound) {
      return {
        status: 'suspended',
        replyText: '',
        messages: workingMessages,
        roundsUsed: round,
        toolTraces,
        lastCompletion,
        abortCode: suspendCode,
        abortReason: suspendReason,
      };
    }
  }

  if (options.onMaxRoundsExceeded) {
    await options.onMaxRoundsExceeded({
      maxRounds,
      messages: workingMessages,
      toolTraces,
    });
  }

  const limitReply = `已达到单次提问最大工具调用轮数上限（${maxRounds} 轮），已中止继续调用，请尝试缩小问题范围或分步提问。`;
  return {
    status: 'max_rounds_exceeded',
    replyText: limitReply,
    messages: workingMessages,
    roundsUsed: maxRounds,
    toolTraces,
    lastCompletion,
  };
}

function parseToolArguments(
  raw: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { ok: true, value: {} };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, value: parsed as Record<string, unknown> };
    }
    return { ok: false, error: 'Tool arguments must be a JSON object' };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Malformed JSON',
    };
  }
}

function truncatePreview(text: string, maxLen = 160): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}...`;
}
