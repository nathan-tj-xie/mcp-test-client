export type ObservabilityEventType =
  | 'socket'
  | 'inbound'
  | 'token'
  | 'mcp'
  | 'llm'
  | 'outbound'
  | 'oauth'
  | 'system';

export const OBSERVABILITY_EVENT_TYPES: readonly ObservabilityEventType[] = [
  'socket',
  'inbound',
  'token',
  'mcp',
  'llm',
  'outbound',
  'oauth',
  'system',
] as const;

export interface ObservabilityEventInput {
  type: ObservabilityEventType;
  summary: string;
  correlationId?: string;
  payload?: unknown;
}

export interface ObservabilityEvent {
  id: string;
  seq: number;
  timestamp: string;
  type: ObservabilityEventType;
  summary: string;
  correlationId: string | null;
  payload: unknown;
}

export interface ObservabilityQuery {
  types?: ObservabilityEventType[];
  correlationId?: string;
  limit?: number;
}
