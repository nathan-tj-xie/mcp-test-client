import { LlmClientError, resolveChatCompletionsUrl } from './client.js';
import type {
  ChatCompletionRequest,
  ChatCompletionResult,
  OpenAiToolCall,
} from './types.js';

export interface ChatCompletionStreamCallbacks {
  onDelta?: (deltaText: string) => void | Promise<void>;
}

interface ToolCallAccumulator {
  id: string;
  name: string;
  arguments: string;
}

/**
 * 调用 OpenAI 兼容 /chat/completions 流式接口（stream: true），解析 SSE delta 事件。
 * 同时兼容服务端返回 application/json 非流式响应与 SSE delta.tool_calls 增量工具调用。
 */
export async function executeStreamingChatCompletion(
  request: ChatCompletionRequest,
  callbacks: ChatCompletionStreamCallbacks | undefined,
  now: () => number,
): Promise<ChatCompletionResult> {
  const { config, messages, tools, signal } = request;
  const endpoint = resolveChatCompletionsUrl(config.baseUrl);
  if (!config.model.trim()) {
    throw new LlmClientError('LLM model is not configured');
  }

  const startedAt = now();
  const timeoutController = new AbortController();
  const timeoutMs = config.timeoutMs > 0 ? config.timeoutMs : 60_000;
  const timer = setTimeout(() => {
    timeoutController.abort(new Error(`LLM stream request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onExternalAbort = () => {
    timeoutController.abort(signal?.reason);
  };
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new LlmClientError('LLM request aborted');
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
  };
  if (config.apiKey.trim()) {
    headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  }

  const payload: Record<string, unknown> = {
    model: config.model.trim(),
    messages,
    stream: true,
  };
  if (tools && tools.length > 0) {
    payload.tools = tools;
  }

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: timeoutController.signal,
    });

    if (!response.ok) {
      const responseText = await response.text().catch(() => '');
      const snippet = responseText.slice(0, 400);
      throw new LlmClientError(
        `OpenAI API returned HTTP ${response.status}: ${snippet || response.statusText}`,
        response.status,
        responseText,
      );
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    // 兼容部分服务端或测试桩在工具调用轮直接返回非流式 JSON
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      const responseText = await response.text();
      return parseNonStreamingJsonResponse(
        responseText,
        response.status,
        config.model.trim(),
        startedAt,
        now,
        callbacks,
      );
    }

    if (!response.body) {
      throw new LlmClientError('OpenAI streaming response body is empty', response.status);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let id: string | null = null;
    let model = config.model.trim();
    let finishReason: string | null = null;
    let usage: Record<string, unknown> | null = null;
    let content = '';
    let chunkCount = 0;
    let sawDone = false;
    const toolCallMap = new Map<number, ToolCallAccumulator>();

    const processEventBlock = async (block: string): Promise<boolean> => {
      const lines = block.split(/\r?\n/);
      const dataLines: string[] = [];
      for (const line of lines) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('data:')) {
          const rawVal = line.slice(5);
          dataLines.push(rawVal.startsWith(' ') ? rawVal.slice(1) : rawVal);
        }
      }
      if (dataLines.length === 0) {
        return false;
      }

      const dataStr = dataLines.join('\n').trim();
      if (!dataStr) {
        return false;
      }
      if (dataStr === '[DONE]') {
        sawDone = true;
        return true;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(dataStr);
      } catch {
        throw new LlmClientError(`OpenAI SSE chunk contained invalid JSON: ${dataStr.slice(0, 200)}`);
      }

      const record = parsed as {
        id?: unknown;
        model?: unknown;
        usage?: unknown;
        error?: { message?: unknown; code?: unknown };
        choices?: Array<{
          finish_reason?: unknown;
          delta?: {
            content?: unknown;
            tool_calls?: unknown;
          };
        }>;
      };

      if (record.error && typeof record.error === 'object') {
        const errMsg =
          typeof record.error.message === 'string' && record.error.message
            ? record.error.message
            : JSON.stringify(record.error);
        throw new LlmClientError(`OpenAI stream error: ${errMsg}`);
      }

      chunkCount += 1;
      if (typeof record.id === 'string' && record.id) {
        id = record.id;
      }
      if (typeof record.model === 'string' && record.model) {
        model = record.model;
      }
      if (record.usage && typeof record.usage === 'object') {
        usage = record.usage as Record<string, unknown>;
      }

      const choice = Array.isArray(record.choices) ? record.choices[0] : undefined;
      if (!choice) {
        return false;
      }

      if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
        finishReason = choice.finish_reason;
      }

      const delta = choice.delta;
      if (delta && typeof delta === 'object') {
        const deltaText = extractDeltaContent(delta.content);
        if (deltaText) {
          content += deltaText;
          if (callbacks?.onDelta) {
            await callbacks.onDelta(deltaText);
          }
        }
        if (Array.isArray(delta.tool_calls)) {
          mergeToolCallDeltas(toolCallMap, delta.tool_calls);
        }
      }

      return false;
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          break;
        }
        buffer += decoder.decode(value, { stream: true });

        let boundaryMatch: RegExpExecArray | null;
        while ((boundaryMatch = /\r?\n\r?\n/.exec(buffer)) !== null) {
          const block = buffer.slice(0, boundaryMatch.index);
          buffer = buffer.slice(boundaryMatch.index + boundaryMatch[0].length);
          const finished = await processEventBlock(block);
          if (finished) {
            break;
          }
        }

        if (sawDone) {
          break;
        }
      }

      // 处理流末尾不带空行分隔符的残留事件块
      if (!sawDone && buffer.trim()) {
        await processEventBlock(buffer);
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // 流已关闭或异常断开时忽略 cancel 异常
      }
    }

    const toolCalls = finalizeToolCallAccumulators(toolCallMap);

    return {
      id,
      model,
      content,
      toolCalls,
      finishReason,
      usage,
      durationMs: Math.max(0, now() - startedAt),
      raw: {
        stream: true,
        chunkCount,
        sawDone,
      },
    };
  } catch (error) {
    if (error instanceof LlmClientError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new LlmClientError(`OpenAI streaming API request failed: ${message}`);
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function parseNonStreamingJsonResponse(
  responseText: string,
  statusCode: number,
  fallbackModel: string,
  startedAt: number,
  now: () => number,
  callbacks?: ChatCompletionStreamCallbacks,
): Promise<ChatCompletionResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    throw new LlmClientError('OpenAI API returned invalid JSON response', statusCode, responseText);
  }

  const data = parsed as {
    id?: unknown;
    model?: unknown;
    usage?: unknown;
    choices?: Array<{
      finish_reason?: unknown;
      message?: {
        content?: unknown;
        tool_calls?: unknown;
      };
    }>;
  };

  const firstChoice = Array.isArray(data.choices) ? data.choices[0] : undefined;
  if (!firstChoice || !firstChoice.message) {
    throw new LlmClientError(
      'OpenAI API response missing choices[0].message',
      statusCode,
      responseText,
    );
  }

  const content = extractDeltaContent(firstChoice.message.content);
  const toolCalls = normalizeStaticToolCalls(firstChoice.message.tool_calls);

  if (toolCalls.length === 0 && content && callbacks?.onDelta) {
    await callbacks.onDelta(content);
  }

  return {
    id: typeof data.id === 'string' ? data.id : null,
    model: typeof data.model === 'string' ? data.model : fallbackModel,
    content,
    toolCalls,
    finishReason:
      typeof firstChoice.finish_reason === 'string' ? firstChoice.finish_reason : null,
    usage:
      data.usage && typeof data.usage === 'object'
        ? (data.usage as Record<string, unknown>)
        : null,
    durationMs: Math.max(0, now() - startedAt),
    raw: parsed,
  };
}

function extractDeltaContent(rawContent: unknown): string {
  if (typeof rawContent === 'string') {
    return rawContent;
  }
  if (Array.isArray(rawContent)) {
    return rawContent
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part) {
          const textVal = (part as { text?: unknown }).text;
          return typeof textVal === 'string' ? textVal : '';
        }
        return '';
      })
      .join('');
  }
  return '';
}

function mergeToolCallDeltas(
  acc: Map<number, ToolCallAccumulator>,
  rawToolCalls: unknown[],
): void {
  for (let i = 0; i < rawToolCalls.length; i += 1) {
    const item = rawToolCalls[i];
    if (!item || typeof item !== 'object') continue;
    const record = item as {
      index?: unknown;
      id?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    const index = typeof record.index === 'number' && Number.isInteger(record.index) ? record.index : i;
    const existing = acc.get(index) ?? {
      id: '',
      name: '',
      arguments: '',
    };
    if (typeof record.id === 'string' && record.id) {
      existing.id = record.id;
    }
    if (typeof record.function?.name === 'string' && record.function.name) {
      existing.name += record.function.name;
    }
    if (typeof record.function?.arguments === 'string' && record.function.arguments) {
      existing.arguments += record.function.arguments;
    }
    acc.set(index, existing);
  }
}

function finalizeToolCallAccumulators(acc: Map<number, ToolCallAccumulator>): OpenAiToolCall[] {
  const entries = [...acc.entries()].sort((a, b) => a[0] - b[0]);
  const calls: OpenAiToolCall[] = [];
  for (const [, entry] of entries) {
    if (!entry.name) continue;
    calls.push({
      id: entry.id || `call_${calls.length + 1}`,
      type: 'function',
      function: {
        name: entry.name,
        arguments: entry.arguments || '{}',
      },
    });
  }
  return calls;
}

function normalizeStaticToolCalls(rawToolCalls: unknown): OpenAiToolCall[] {
  if (!Array.isArray(rawToolCalls)) return [];
  const normalized: OpenAiToolCall[] = [];
  for (const item of rawToolCalls) {
    if (!item || typeof item !== 'object') continue;
    const record = item as {
      id?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    const name = record.function?.name;
    if (typeof name !== 'string' || !name) continue;
    normalized.push({
      id: typeof record.id === 'string' && record.id ? record.id : `call_${normalized.length + 1}`,
      type: 'function',
      function: {
        name,
        arguments:
          typeof record.function?.arguments === 'string'
            ? record.function.arguments
            : JSON.stringify(record.function?.arguments ?? {}),
      },
    });
  }
  return normalized;
}
