import crypto from 'node:crypto';
import type {
  ObservabilityEvent,
  ObservabilityEventInput,
  ObservabilityQuery,
} from './types.js';

export const DEFAULT_MAX_OBSERVABILITY_EVENTS = 500;

export type ObservabilityStreamMessage =
  | { kind: 'event'; event: ObservabilityEvent }
  | { kind: 'cleared'; timestamp: string };

export type ObservabilityListener = (message: ObservabilityStreamMessage) => void;

/**
 * 内存环形观测事件缓冲区与实时订阅总线
 */
export class ObservabilityBus {
  private readonly maxEvents: number;
  private readonly now: () => number;
  private readonly events: ObservabilityEvent[] = [];
  private readonly listeners = new Set<ObservabilityListener>();
  private nextSeq = 1;

  constructor(options?: { maxEvents?: number; now?: () => number }) {
    this.maxEvents = options?.maxEvents ?? DEFAULT_MAX_OBSERVABILITY_EVENTS;
    this.now = options?.now ?? (() => Date.now());
  }

  record(input: ObservabilityEventInput): ObservabilityEvent {
    const event: ObservabilityEvent = {
      id: crypto.randomUUID(),
      seq: this.nextSeq++,
      timestamp: new Date(this.now()).toISOString(),
      type: input.type,
      summary: input.summary,
      correlationId: input.correlationId ?? null,
      payload: input.payload ?? null,
    };

    if (this.events.length >= this.maxEvents) {
      this.events.shift();
    }
    this.events.push(event);

    const msg: ObservabilityStreamMessage = { kind: 'event', event };
    for (const listener of this.listeners) {
      listener(msg);
    }

    return event;
  }

  list(query?: ObservabilityQuery): ObservabilityEvent[] {
    let items = this.events;

    if (query?.types && query.types.length > 0) {
      const allowed = new Set(query.types);
      items = items.filter((item) => allowed.has(item.type));
    }

    if (query?.correlationId) {
      items = items.filter((item) => item.correlationId === query.correlationId);
    }

    if (query?.limit && query.limit > 0 && items.length > query.limit) {
      return items.slice(items.length - query.limit);
    }

    return items.slice();
  }

  clear(): void {
    this.events.length = 0;
    const msg: ObservabilityStreamMessage = {
      kind: 'cleared',
      timestamp: new Date(this.now()).toISOString(),
    };
    for (const listener of this.listeners) {
      listener(msg);
    }
  }

  subscribe(listener: ObservabilityListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  size(): number {
    return this.events.length;
  }

  getMaxEvents(): number {
    return this.maxEvents;
  }
}
