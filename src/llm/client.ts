import {
  executeStreamingChatCompletion,
  type ChatCompletionStreamCallbacks,
} from './stream.js';
import type {
  ChatCompletionRequest,
  ChatCompletionResult,
  OpenAiToolCall,
} from './types.js';

export class LlmClientError extends Error {
  readonly statusCode: number | null;
  readonly responseBody: string | null;

  constructor(message: string, statusCode: number | null = null, responseBody: string | null = null) {
    super(message);
    this.name = 'LlmClientError';
    this.statusCode = statusCode;
    this.responseBody = responseBody;
  }
}

export function formatFetchErrorDetail(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const cause = (error as Error & { cause?: unknown }).cause;
  if (!cause) {
    return error.message;
  }
  if (cause instanceof Error) {
    const code = (cause as Error & { code?: unknown }).code;
    const causeText =
      typeof code === 'string' && code && !cause.message.includes(code)
        ? `${code}: ${cause.message}`
        : cause.message;
    return causeText ? `${error.message} (${causeText})` : error.message;
  }
  return `${error.message} (${String(cause)})`;
}

export function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new LlmClientError('LLM baseUrl is not configured');
  }
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

/**
 * 共享 OpenAI 兼容协议客户端（供测试智能体与连接器测试台复用）
 */
export class OpenAiCompatibleClient {
  private readonly now: () => number;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now());
  }

  async createChatCompletion(request: ChatCompletionRequest): Promise<ChatCompletionResult> {
    const { config, messages, tools, signal } = request;
    const endpoint = resolveChatCompletionsUrl(config.baseUrl);
    if (!config.model.trim()) {
      throw new LlmClientError('LLM model is not configured');
    }

    const startedAt = this.now();
    const timeoutController = new AbortController();
    const timeoutMs = config.timeoutMs > 0 ? config.timeoutMs : 60_000;
    const timer = setTimeout(() => {
      timeoutController.abort(new Error(`LLM request timed out after ${timeoutMs}ms`));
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
    };
    if (config.apiKey.trim()) {
      headers.Authorization = `Bearer ${config.apiKey.trim()}`;
    }

    const payload: Record<string, unknown> = {
      model: config.model.trim(),
      messages,
      stream: false,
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

      const responseText = await response.text();
      if (!response.ok) {
        const snippet = responseText.slice(0, 400);
        throw new LlmClientError(
          `OpenAI API returned HTTP ${response.status}: ${snippet || response.statusText}`,
          response.status,
          responseText,
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(responseText);
      } catch {
        throw new LlmClientError(
          'OpenAI API returned invalid JSON response',
          response.status,
          responseText,
        );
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
          response.status,
          responseText,
        );
      }

      const content = extractMessageContent(firstChoice.message.content);
      const toolCalls = normalizeToolCalls(firstChoice.message.tool_calls);

      return {
        id: typeof data.id === 'string' ? data.id : null,
        model: typeof data.model === 'string' ? data.model : config.model.trim(),
        content,
        toolCalls,
        finishReason:
          typeof firstChoice.finish_reason === 'string' ? firstChoice.finish_reason : null,
        usage:
          data.usage && typeof data.usage === 'object'
            ? (data.usage as Record<string, unknown>)
            : null,
        durationMs: Math.max(0, this.now() - startedAt),
        raw: parsed,
      };
    } catch (error) {
      if (error instanceof LlmClientError) {
        throw error;
      }
      throw new LlmClientError(`OpenAI API request failed: ${formatFetchErrorDetail(error)}`);
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  async createChatCompletionStream(
    request: ChatCompletionRequest,
    callbacks?: ChatCompletionStreamCallbacks,
  ): Promise<ChatCompletionResult> {
    return executeStreamingChatCompletion(request, callbacks, this.now);
  }
}

function extractMessageContent(rawContent: unknown): string {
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

function normalizeToolCalls(rawToolCalls: unknown): OpenAiToolCall[] {
  if (!Array.isArray(rawToolCalls)) {
    return [];
  }
  const normalized: OpenAiToolCall[] = [];
  for (const item of rawToolCalls) {
    if (!item || typeof item !== 'object') continue;
    const record = item as {
      id?: unknown;
      type?: unknown;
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
