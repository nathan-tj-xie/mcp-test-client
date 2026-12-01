import type { LlmConfig } from '../config/types.js';

export interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAiToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

/** OpenAI 多模态内容块：文本或图片（图片使用 URL 或 data URL） */
export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ChatContentPart[] | null;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ChatCompletionRequest {
  config: LlmConfig;
  messages: ChatMessage[];
  tools?: OpenAiToolDefinition[];
  signal?: AbortSignal;
}

export interface ChatCompletionResult {
  id: string | null;
  model: string;
  content: string;
  toolCalls: OpenAiToolCall[];
  finishReason: string | null;
  usage: Record<string, unknown> | null;
  durationMs: number;
  raw: unknown;
}
