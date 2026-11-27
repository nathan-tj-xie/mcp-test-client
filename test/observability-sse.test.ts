import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createApp } from '../src/server/app.js';
import type { ObservabilityEvent } from '../src/observability/types.js';

interface SseFrame {
  event: string;
  id?: string;
  data: unknown;
}

class SseReader {
  private readonly controller = new AbortController();
  private readonly queue: SseFrame[] = [];
  private readonly waiters: Array<(frame: SseFrame) => void> = [];
  private done = false;

  static async connect(url: string): Promise<SseReader> {
    const reader = new SseReader();
    const res = await fetch(url, {
      headers: { Accept: 'text/event-stream' },
      signal: reader.controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.ok(res.body, 'SSE response must have a readable body');
    void reader.pump(res.body.getReader());
    return reader;
  }

  async nextFrame(timeoutMs = 3000): Promise<SseFrame> {
    if (this.queue.length > 0) {
      return this.queue.shift()!;
    }
    if (this.done) {
      throw new Error('SSE stream already ended');
    }
    return new Promise<SseFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for SSE frame after ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  close(): void {
    this.done = true;
    this.controller.abort();
  }

  private async pump(streamReader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await streamReader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let splitIndex = buffer.indexOf('\n\n');
        while (splitIndex !== -1) {
          const rawBlock = buffer.slice(0, splitIndex);
          buffer = buffer.slice(splitIndex + 2);
          this.parseAndEnqueue(rawBlock);
          splitIndex = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // 主动 abort 关闭连接时忽略中止异常
    } finally {
      this.done = true;
    }
  }

  private parseAndEnqueue(block: string): void {
    const lines = block.split('\n');
    let eventName = 'message';
    let id: string | undefined;
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
      } else if (line.startsWith('id:')) {
        id = line.slice('id:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }

    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n');
    let data: unknown = rawData;
    try {
      data = JSON.parse(rawData);
    } catch {
      // 非 JSON 载荷保持原始字符串
    }

    const frame: SseFrame = { event: eventName, id, data };
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(frame);
    } else {
      this.queue.push(frame);
    }
  }
}

describe('全链路实时观测缓冲区与 SSE 事件流', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempStatePath(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-obs-test-'));
    tempDirs.push(dir);
    return path.join(dir, 'state.json');
  }

  it('内存环形缓冲区仅保留最近 500 条事件，并支持按类型筛选与时钟注入', async () => {
    let currentTime = Date.UTC(2026, 4, 1, 12, 0, 0);
    const stateFilePath = await makeTempStatePath();
    const app = createApp({
      port: 0,
      stateFilePath,
      now: () => currentTime,
    });
    const { baseUrl } = await app.start();

    try {
      // 初始启动已记录 1 条 system 事件；再写入 520 条事件验证环形淘汰
      for (let i = 1; i <= 520; i += 1) {
        currentTime += 1000;
        app.observability.record({
          type: i % 2 === 0 ? 'mcp' : 'socket',
          summary: `事件 #${i}`,
          correlationId: `corr-${i}`,
          payload: { index: i },
        });
      }

      const historyRes = await fetch(`${baseUrl}/api/events/history`);
      assert.equal(historyRes.status, 200);
      const historyBody = (await historyRes.json()) as {
        events: ObservabilityEvent[];
        total: number;
        maxEvents: number;
      };
      assert.equal(historyBody.maxEvents, 500);
      assert.equal(historyBody.total, 500);
      assert.equal(historyBody.events.length, 500);
      // 最早 21 条（含启动事件与 #1..#20）已被淘汰，首条应为 #21，末条应为 #520
      assert.equal(historyBody.events[0].summary, '事件 #21');
      assert.equal(historyBody.events[499].summary, '事件 #520');
      assert.equal(historyBody.events[499].timestamp, new Date(currentTime).toISOString());

      // 按类型筛选
      const mcpOnlyRes = await fetch(`${baseUrl}/api/events/history?type=mcp`);
      assert.equal(mcpOnlyRes.status, 200);
      const mcpOnlyBody = (await mcpOnlyRes.json()) as { events: ObservabilityEvent[] };
      assert.equal(mcpOnlyBody.events.length, 250);
      assert.ok(mcpOnlyBody.events.every((e) => e.type === 'mcp'));
    } finally {
      await app.close();
    }
  });

  it('通过 GET /api/events 实时推送历史快照、增量事件与 DELETE /api/events 清空通知', async () => {
    const stateFilePath = await makeTempStatePath();
    const app = createApp({ port: 0, stateFilePath });
    const { baseUrl } = await app.start();

    let sse: SseReader | null = null;
    try {
      sse = await SseReader.connect(`${baseUrl}/api/events`);
      // 1. 建连后立刻收到历史快照
      const snapshotFrame = await sse.nextFrame();
      assert.equal(snapshotFrame.event, 'snapshot');
      const snapshotData = snapshotFrame.data as { events: ObservabilityEvent[] };
      assert.ok(snapshotData.events.length >= 1);
      assert.equal(snapshotData.events[0].type, 'system');

      // 2. 通过真实 HTTP 操作触发系统事件并验证实时推送
      const createRes = await fetch(`${baseUrl}/api/config/profiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'SSE 观测测试方案', preset: 'qa' }),
      });
      assert.equal(createRes.status, 201);

      const liveConfigFrame = await sse.nextFrame();
      assert.equal(liveConfigFrame.event, 'observability');
      const liveConfigEvent = liveConfigFrame.data as ObservabilityEvent;
      assert.equal(liveConfigEvent.type, 'system');
      assert.ok(liveConfigEvent.summary.includes('SSE 观测测试方案'));

      // 3. 记录业务链路事件（如 MCP）并验证原始 JSON 载荷完整透传
      app.observability.record({
        type: 'mcp',
        summary: 'tools/call qingtui_im_search',
        correlationId: 'evt-abc-123',
        payload: {
          tool: 'qingtui_im_search',
          httpStatus: 200,
          args: { keyword: '会议纪要' },
        },
      });

      const mcpFrame = await sse.nextFrame();
      assert.equal(mcpFrame.event, 'observability');
      const mcpEvent = mcpFrame.data as ObservabilityEvent;
      assert.equal(mcpEvent.type, 'mcp');
      assert.equal(mcpEvent.correlationId, 'evt-abc-123');
      assert.deepEqual(mcpEvent.payload, {
        tool: 'qingtui_im_search',
        httpStatus: 200,
        args: { keyword: '会议纪要' },
      });

      // 4. 清空缓冲区应通过 SSE 广播 cleared 事件且历史查询变为空
      const clearRes = await fetch(`${baseUrl}/api/events`, { method: 'DELETE' });
      assert.equal(clearRes.status, 200);

      const clearedFrame = await sse.nextFrame();
      assert.equal(clearedFrame.event, 'cleared');

      const afterClear = (await (await fetch(`${baseUrl}/api/events/history`)).json()) as {
        events: ObservabilityEvent[];
        total: number;
      };
      assert.equal(afterClear.total, 0);
      assert.deepEqual(afterClear.events, []);
    } finally {
      sse?.close();
      await app.close();
    }
  });
});
