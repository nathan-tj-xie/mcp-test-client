export const DEFAULT_DEDUP_TTL_MS = 5 * 60 * 1000;

/**
 * 基于外层 event_id 的内存滑动窗口去重器（默认 5 分钟 TTL）
 */
export class SlidingEventDeduper {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly seen = new Map<string, number>();

  constructor(options?: { ttlMs?: number; now?: () => number }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_DEDUP_TTL_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  /**
   * 检查事件 ID 是否在窗口内已出现过；若未出现则立即登记并返回 false。
   */
  isDuplicate(eventId: string | null | undefined): boolean {
    if (!eventId) {
      return false;
    }
    const current = this.now();
    this.prune(current);

    const existing = this.seen.get(eventId);
    if (existing !== undefined && current - existing < this.ttlMs) {
      return true;
    }

    this.seen.set(eventId, current);
    return false;
  }

  clear(): void {
    this.seen.clear();
  }

  size(): number {
    this.prune(this.now());
    return this.seen.size;
  }

  private prune(current: number): void {
    for (const [key, recordedAt] of this.seen) {
      if (current - recordedAt >= this.ttlMs) {
        this.seen.delete(key);
      }
    }
  }
}
