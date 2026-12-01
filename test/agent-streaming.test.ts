import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { z } from 'zod';
import type { ObservabilityEvent } from '../src/observability/types.js';
import { createApp, type AppInstance } from '../src/server/app.js';
import {
  FakeClock,
  FakeQingtuiSocketAdapter,
  startStubHttpServer,
  waitForCondition,
  type StubHttpServer,
} from './helpers/agent-fakes.js';
import { startStubMcpServer, type StubMcpServer } from './helpers/mcp-stub.js';
import { createUnsignedJwt } from './helpers/oauth-stub.js';

describe('测试智能体：单聊流式回复支持', () => {
  const tempDirs: string[] = [];
  const apps: AppInstance[] = [];
  const stubServers: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app) {
        await app.close();
      }
    }
    while (stubServers.length > 0) {
      const server = stubServers.pop();
      if (server) {
        await server.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeStatePath(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-agent-stream-test-'));
    tempDirs.push(dir);
    return path.join(dir, 'state.json');
  }

  async function setupConnectedAgent(options: {
    openaiBaseUrl: string;
    mcpEndpoint?: string;
    streamingEnabled?: boolean;
    clock?: FakeClock;
    socketAdapter?: FakeQingtuiSocketAdapter;
  }) {
    const socketAdapter = options.socketAdapter ?? new FakeQingtuiSocketAdapter();
    const clock = options.clock ?? new FakeClock(Date.UTC(2026, 4, 1, 12, 0, 0));
    const stateFilePath = await makeStatePath();

    const app = createApp({
      port: 0,
      stateFilePath,
      socketAdapter,
      now: clock.now,
      timers: clock.timers,
    });
    apps.push(app);

    const { baseUrl } = await app.start();
    const activeProfile = app.configStore.getActiveProfile();

    const updateRes = await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: { appid: 'assistant-stream-01', appsecret: 'secret-stream-01' },
        endpoints: {
          socketUrl: 'https://proxy.qa.example.com',
          openApiBaseUrl: 'https://open.qa.example.com',
          mcpEndpoint: options.mcpEndpoint ?? '',
        },
        llm: {
          baseUrl: options.openaiBaseUrl,
          apiKey: 'sk-stream-test',
          model: 'gpt-stream-test',
          systemPrompt: '你是轻推测试智能体。',
          timeoutMs: 30_000,
        },
      }),
    });
    assert.equal(updateRes.status, 200);

    if (options.streamingEnabled !== undefined) {
      const settingsRes = await fetch(`${baseUrl}/api/agent/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ streamingEnabled: options.streamingEnabled }),
      });
      assert.equal(settingsRes.status, 200);
    }

    const connectRes = await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });
    assert.equal(connectRes.status, 200);

    return { app, baseUrl, socketAdapter, clock, activeProfile };
  }

  it('默认关闭单聊流式回复；开启后仅在单聊且同时具备 msgId 与 senderAccountId 时启用，群聊和缺字段单聊仍走普通回复', async () => {
    const llmRequests: Array<{ stream?: boolean; userText: string }> = [];

    const openaiStub: StubHttpServer = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          stream?: boolean;
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...parsed.messages].reverse().find((m) => m.role === 'user');
        llmRequests.push({ stream: parsed.stream, userText: lastUser?.content ?? '' });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-${llmRequests.length}`,
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: `普通回复:${lastUser?.content ?? ''}`,
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    const { baseUrl, socketAdapter } = await setupConnectedAgent({
      openaiBaseUrl: `${openaiStub.baseUrl}/v1`,
    });

    // 1. 默认 streamingEnabled 为 false
    const initialStatus = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
      settings: { streamingEnabled: boolean };
    };
    assert.equal(initialStatus.settings.streamingEnabled, false);

    // 2. 开关关闭时，即使具备 msg_id 与 account_id，单聊仍走普通文本回复（stream: false）
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-off-1',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_u1',
        account_id: 'acc_u1',
        msg_id: 'msg-off-1',
        text: '关闭时单聊',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 1);
    assert.equal(llmRequests[0].stream, false);
    assert.equal(socketAdapter.streamPlaceholderCalls.length, 0);
    assert.equal(socketAdapter.streamChunkCalls.length, 0);
    assert.equal(socketAdapter.sentMessages[0].type, 'text');
    assert.equal(socketAdapter.sentMessages[0].sendType, 'single');

    // 3. 开启单聊流式回复开关
    const toggleRes = await fetch(`${baseUrl}/api/agent/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ streamingEnabled: true }),
    });
    assert.equal(toggleRes.status, 200);
    const toggleBody = (await toggleRes.json()) as { settings: { streamingEnabled: boolean } };
    assert.equal(toggleBody.settings.streamingEnabled, true);

    // 4. 群聊即使开启开关且具备 msg_id 与 account_id，仍走群引用回复
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-group-1',
      event: {
        type: 'app_mention',
        chat_type: 'group',
        channel_id: 'ch_stream_01',
        open_id: 'open_u1',
        account_id: 'acc_u1',
        msg_id: 'msg-group-1',
        text: '群里提问',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 2);
    assert.equal(llmRequests[1].stream, false);
    assert.equal(socketAdapter.streamPlaceholderCalls.length, 0);
    assert.equal(socketAdapter.sentMessages[1].type, 'ref');
    assert.equal(socketAdapter.sentMessages[1].sendType, 'channel');

    // 5. 单聊缺少 account_id（仅有 open_id），不启用流式，走普通文本回复
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-no-acc-1',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_only_user',
        msg_id: 'msg-no-acc-1',
        text: '缺少account_id',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 3);
    assert.equal(llmRequests[2].stream, false);
    assert.equal(socketAdapter.streamPlaceholderCalls.length, 0);
    assert.equal(socketAdapter.sentMessages[2].type, 'text');

    // 6. 单聊缺少 msgId（既无 event.msg_id 也无外层 event_id），不启用流式，走普通文本回复
    socketAdapter.pushInbound({
      type: 'event_callback',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_u2',
        account_id: 'acc_u2',
        text: '缺少msgId',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 4);
    assert.equal(llmRequests[3].stream, false);
    assert.equal(socketAdapter.streamPlaceholderCalls.length, 0);
    assert.equal(socketAdapter.sentMessages[3].type, 'text');
  });

  it('单聊开启流式回复后，先创建 chatType="5" 占位符，按 700ms 节流合并增量分片（status=1），结束补发尾部并发送 status=2 收尾', async () => {
    let activeSseRes: ServerResponse | null = null;
    const receivedStreamFlags: Array<boolean | undefined> = [];

    const openaiStub: StubHttpServer = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as { stream?: boolean };
        receivedStreamFlags.push(parsed.stream);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        activeSseRes = res;
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    const { baseUrl, socketAdapter, clock } = await setupConnectedAgent({
      openaiBaseUrl: `${openaiStub.baseUrl}/v1`,
      streamingEnabled: true,
    });

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-stream-700',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_stream_1',
        account_id: 'acc_stream_1',
        msg_id: 'msg-stream-700',
        text: '请流式回复',
      },
    });

    await waitForCondition(() => activeSseRes !== null);
    assert.deepEqual(receivedStreamFlags, [true]);

    // 占位消息已创建（chatType: "5"，含提问 msgId 与 senderAccountId）
    await waitForCondition(() => socketAdapter.streamPlaceholderCalls.length === 1);
    assert.deepEqual(socketAdapter.streamPlaceholderCalls[0], {
      chatType: '5',
      questionMsgId: 'msg-stream-700',
      senderAccountId: 'acc_stream_1',
      toUser: 'open_stream_1',
    });

    const writeSseDelta = (delta: string) => {
      activeSseRes!.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-sse-1',
          model: 'gpt-stream-test',
          choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
        })}\n\n`,
      );
    };

    // 在 700ms 节流窗口内连续推送 3 段增量
    writeSseDelta('你');
    await waitForCondition(() => clock.pendingDelays().includes(700));
    await clock.advanceBy(200);
    writeSseDelta('好，');
    await clock.advanceBy(499);
    writeSseDelta('轻推');
    // 给本地 HTTP SSE 读取微任务一点结算时间
    await new Promise((r) => setTimeout(r, 20));

    // 699ms 时不应提前发出分片
    assert.equal(socketAdapter.streamChunkCalls.length, 0);

    // 推进最后 1ms（合计 700ms），3 段增量应合并为 1 个 status=1 分片发出
    await clock.advanceBy(1);
    await waitForCondition(() => socketAdapter.streamChunkCalls.length === 1);
    assert.deepEqual(socketAdapter.streamChunkCalls[0], {
      chatType: '5',
      streamMsgId: 'stream-msg-1',
      questionMsgId: 'msg-stream-700',
      senderAccountId: 'acc_stream_1',
      toUser: 'open_stream_1',
      delta: '你好，轻推',
      status: 1,
      seq: 1,
    });

    // 推送尾部增量并正常结束流
    writeSseDelta('！');
    activeSseRes!.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-sse-1',
        model: 'gpt-stream-test',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      })}\n\n`,
    );
    activeSseRes!.write('data: [DONE]\n\n');
    activeSseRes!.end();

    // 应补发尾部增量分片（status=1）再发送收尾帧（status=2）
    await waitForCondition(() => socketAdapter.streamChunkCalls.length === 3);
    assert.equal(socketAdapter.streamChunkCalls[1].status, 1);
    assert.equal(socketAdapter.streamChunkCalls[1].delta, '！');
    assert.equal(socketAdapter.streamChunkCalls[1].seq, 2);

    assert.equal(socketAdapter.streamChunkCalls[2].status, 2);
    assert.equal(socketAdapter.streamChunkCalls[2].delta, '');
    assert.equal(socketAdapter.streamChunkCalls[2].seq, 3);

    // 不应再发送重复的普通文本消息，且所有定时器已清理
    assert.equal(socketAdapter.sentMessages.length, 0);
    assert.equal(clock.pendingTimerCount(), 0);

    // 会话记忆已写入完整流式回复
    const sessionsRes = (await (await fetch(`${baseUrl}/api/agent/sessions`)).json()) as {
      sessions: Array<{ sessionKey: string; turnCount: number }>;
    };
    assert.equal(sessionsRes.sessions.length, 1);
    assert.equal(sessionsRes.sessions[0].sessionKey, 'direct:open_stream_1');
    assert.equal(sessionsRes.sessions[0].turnCount, 1);

    // 实时观测面板记录了占位创建、分片发送与收尾
    const historyRes = (await (
      await fetch(`${baseUrl}/api/events/history?type=outbound`)
    ).json()) as { events: ObservabilityEvent[] };
    const phases = historyRes.events
      .map((e) => (e.payload as { phase?: string } | undefined)?.phase)
      .filter(Boolean);
    assert.ok(phases.includes('placeholder_created'), `Expected placeholder_created in ${phases}`);
    assert.ok(phases.includes('chunk_sent'), `Expected chunk_sent in ${phases}`);
    assert.ok(phases.includes('finished'), `Expected finished in ${phases}`);
  });

  it('流式生成空闲满 15 秒自动发送空分片保活（status=1, delta=""），恢复输出后继续正常节流并以 status=2 结束', async () => {
    let activeSseRes: ServerResponse | null = null;

    const openaiStub: StubHttpServer = await startStubHttpServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        activeSseRes = res;
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    const { baseUrl, socketAdapter, clock } = await setupConnectedAgent({
      openaiBaseUrl: `${openaiStub.baseUrl}/v1`,
      streamingEnabled: true,
    });

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-keepalive-1',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_ka_1',
        account_id: 'acc_ka_1',
        msg_id: 'msg-ka-1',
        text: '慢思考测试',
      },
    });

    await waitForCondition(() => activeSseRes !== null);
    await waitForCondition(() => socketAdapter.streamPlaceholderCalls.length === 1);

    // 1. 首字前空闲 14,999ms 不应发送保活分片
    await clock.advanceBy(14_999);
    assert.equal(socketAdapter.streamChunkCalls.length, 0);

    // 2. 满 15,000ms 时应发出第 1 次空分片保活（status: 1, delta: ''）
    await clock.advanceBy(1);
    await waitForCondition(() => socketAdapter.streamChunkCalls.length === 1);
    assert.equal(socketAdapter.streamChunkCalls[0].status, 1);
    assert.equal(socketAdapter.streamChunkCalls[0].delta, '');
    assert.equal(socketAdapter.streamChunkCalls[0].seq, 1);

    // 3. 继续空闲 15,000ms 应发出第 2 次保活分片
    await clock.advanceBy(15_000);
    await waitForCondition(() => socketAdapter.streamChunkCalls.length === 2);
    assert.equal(socketAdapter.streamChunkCalls[1].status, 1);
    assert.equal(socketAdapter.streamChunkCalls[1].delta, '');
    assert.equal(socketAdapter.streamChunkCalls[1].seq, 2);

    // 4. 恢复输出一段内容并在 700ms 后发送
    activeSseRes!.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-ka-1',
        model: 'gpt-stream-test',
        choices: [{ index: 0, delta: { content: '慢思考完成' }, finish_reason: null }],
      })}\n\n`,
    );
    await waitForCondition(() => clock.pendingDelays().includes(700));
    await clock.advanceBy(700);
    await waitForCondition(() => socketAdapter.streamChunkCalls.length === 3);
    assert.equal(socketAdapter.streamChunkCalls[2].status, 1);
    assert.equal(socketAdapter.streamChunkCalls[2].delta, '慢思考完成');
    assert.equal(socketAdapter.streamChunkCalls[2].seq, 3);

    // 5. 发送内容后保活计时重置：再空闲 14,999ms 不发保活，满 15,000ms 再发第 3 次保活
    await clock.advanceBy(14_999);
    assert.equal(socketAdapter.streamChunkCalls.length, 3);
    await clock.advanceBy(1);
    await waitForCondition(() => socketAdapter.streamChunkCalls.length === 4);
    assert.equal(socketAdapter.streamChunkCalls[3].status, 1);
    assert.equal(socketAdapter.streamChunkCalls[3].delta, '');
    assert.equal(socketAdapter.streamChunkCalls[3].seq, 4);

    // 6. 结束流后应发 status=2 且后续推进 60s 不再产生任何保活分片
    activeSseRes!.write('data: [DONE]\n\n');
    activeSseRes!.end();
    await waitForCondition(() => socketAdapter.streamChunkCalls.length === 5);
    assert.equal(socketAdapter.streamChunkCalls[4].status, 2);
    assert.equal(socketAdapter.streamChunkCalls[4].delta, '');
    assert.equal(socketAdapter.streamChunkCalls[4].seq, 5);
    assert.equal(clock.pendingTimerCount(), 0);

    await clock.advanceBy(60_000);
    assert.equal(socketAdapter.streamChunkCalls.length, 5);

    // 观测事件包含保活记录
    const historyRes = (await (
      await fetch(`${baseUrl}/api/events/history?type=outbound`)
    ).json()) as { events: ObservabilityEvent[] };
    assert.ok(
      historyRes.events.some(
        (e) => (e.payload as { phase?: string } | undefined)?.phase === 'keep_alive_sent',
      ),
    );
  });

  it('不影响前序 MCP 工具调用轮次：工具调用轮不创建空占位，最终答复轮流式输出并按 700ms 节流与 status=2 收尾', async () => {
    const baseTime = Date.UTC(2026, 4, 1, 12, 0, 0);
    const userToken = createUnsignedJwt({
      sub: 'open_mcp_stream',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant-stream-01',
      domain_id: 'dom_01',
      iat: Math.floor(baseTime / 1000),
      exp: Math.floor(baseTime / 1000) + 600,
    });

    const mcpToolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const mcpStub: StubMcpServer = await startStubMcpServer({
      tools: [
        {
          name: 'weather_query',
          description: '查询城市天气',
          inputSchema: { city: z.string() },
          handler: async (args) => {
            mcpToolCalls.push({ name: 'weather_query', args });
            return {
              content: [{ type: 'text', text: JSON.stringify({ city: args.city, weather: '晴 24°C' }) }],
            };
          },
        },
      ],
    });
    stubServers.push(mcpStub);

    let roundCount = 0;
    let finalSseRes: ServerResponse | null = null;
    const openaiStub: StubHttpServer = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        roundCount += 1;
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; content: string | null }>;
        };
        const hasToolResult = parsed.messages.some((m) => m.role === 'tool');

        if (!hasToolResult) {
          // 第 1 轮：SSE delta.tool_calls 分片返回工具调用，不含文本内容
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-tool-sse-1',
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_weather_1',
                        type: 'function',
                        function: { name: 'weather_query', arguments: '{"city":' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-tool-sse-1',
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        function: { arguments: '"北京"}' },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // 第 2 轮：最终答复以 SSE 增量文本流式返回
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        finalSseRes = res;
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    const { socketAdapter, clock } = await setupConnectedAgent({
      openaiBaseUrl: `${openaiStub.baseUrl}/v1`,
      mcpEndpoint: mcpStub.endpoint,
      streamingEnabled: true,
    });

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-mcp-stream-1',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_mcp_stream',
        account_id: 'acc_mcp_stream',
        msg_id: 'msg-mcp-stream-1',
        user_token: userToken,
        text: '北京今天天气怎么样？',
      },
    });

    // 等到 MCP 工具执行完毕并进入第 2 轮最终答复前，尚未创建流式占位
    await waitForCondition(() => finalSseRes !== null);
    assert.equal(roundCount, 2);
    assert.equal(mcpToolCalls.length, 1);
    assert.deepEqual(mcpToolCalls[0], { name: 'weather_query', args: { city: '北京' } });
    assert.equal(socketAdapter.streamPlaceholderCalls.length, 0);

    // 第 2 轮输出增量文本：首个 delta 触发创建占位，700ms 后发送分片，结束后发送 status=2
    finalSseRes!.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-final-2',
        model: 'gpt-stream-test',
        choices: [{ index: 0, delta: { content: '北京今天' }, finish_reason: null }],
      })}\n\n`,
    );
    await waitForCondition(() => socketAdapter.streamPlaceholderCalls.length === 1);
    await waitForCondition(() => clock.pendingDelays().includes(700));
    finalSseRes!.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-final-2',
        model: 'gpt-stream-test',
        choices: [{ index: 0, delta: { content: '晴 24°C' }, finish_reason: null }],
      })}\n\n`,
    );
    await new Promise((r) => setTimeout(r, 20));
    await clock.advanceBy(700);
    await waitForCondition(() => socketAdapter.streamChunkCalls.length === 1);
    assert.equal(socketAdapter.streamChunkCalls[0].delta, '北京今天晴 24°C');
    assert.equal(socketAdapter.streamChunkCalls[0].status, 1);

    finalSseRes!.write('data: [DONE]\n\n');
    finalSseRes!.end();
    await waitForCondition(() => socketAdapter.streamChunkCalls.length === 2);
    assert.equal(socketAdapter.streamChunkCalls[1].status, 2);
    assert.equal(socketAdapter.sentMessages.length, 0);
    assert.equal(clock.pendingTimerCount(), 0);
  });

  it('异常容错：创建占位符失败或未推送任何内容前流失败时自动回退普通文本回复；已推送部分内容后中断发 status=5 并停止全部定时器', async () => {
    let scenario: 'placeholder_fail' | 'fail_before_content' | 'fail_after_content' =
      'placeholder_fail';
    let activeSseRes: ServerResponse | null = null;

    const openaiStub: StubHttpServer = await startStubHttpServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        if (scenario === 'placeholder_fail') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-fb-1',
              model: 'gpt-stream-test',
              choices: [{ index: 0, delta: { content: '占位失败时的' }, finish_reason: null }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-fb-1',
              model: 'gpt-stream-test',
              choices: [{ index: 0, delta: { content: '完整回退文本' }, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        if (scenario === 'fail_before_content') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          // 尚未推送任何分片前，上游直接返回流错误帧
          res.write(
            `data: ${JSON.stringify({
              error: { message: 'upstream model overloaded' },
            })}\n\n`,
          );
          res.end();
          return;
        }

        // fail_after_content：先送出第一段内容，待 700ms 发出分片后再强制断流
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        activeSseRes = res;
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    const socketAdapter = new FakeQingtuiSocketAdapter();
    const { baseUrl, clock } = await setupConnectedAgent({
      openaiBaseUrl: `${openaiStub.baseUrl}/v1`,
      streamingEnabled: true,
      socketAdapter,
    });

    // === 场景 1：创建占位符失败 -> 自动回退普通文本回复 ===
    scenario = 'placeholder_fail';
    socketAdapter.streamPlaceholderHandler = async () => ({
      ok: false,
      streamMsgId: null,
      rawResponse: { success: false, error: { errcode: 5001, errmsg: 'placeholder unavailable' } },
      errorMessage: 'placeholder unavailable (errcode: 5001)',
    });

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-err-ph-1',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_err_1',
        account_id: 'acc_err_1',
        msg_id: 'msg-err-ph-1',
        text: '测试占位失败回退',
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 1);
    assert.equal(socketAdapter.streamPlaceholderCalls.length, 1);
    assert.equal(socketAdapter.streamChunkCalls.length, 0);
    assert.equal(socketAdapter.sentMessages[0].type, 'text');
    assert.equal(socketAdapter.sentMessages[0].sendType, 'single');
    assert.deepEqual(socketAdapter.sentMessages[0].message, {
      to_user: 'open_err_1',
      message: { content: '占位失败时的完整回退文本' },
    });
    assert.equal(clock.pendingTimerCount(), 0);

    // === 场景 2：占位成功，但在未推送任何内容分片前流失败 -> 关闭占位并回退普通文本回复 ===
    scenario = 'fail_before_content';
    socketAdapter.streamPlaceholderHandler = null;

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-err-pre-2',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_err_2',
        account_id: 'acc_err_2',
        msg_id: 'msg-err-pre-2',
        text: '测试首片前失败回退',
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 2);
    assert.equal(socketAdapter.streamPlaceholderCalls.length, 2);
    // 已创建的空占位被 status=5 及时关闭，避免悬空
    assert.equal(socketAdapter.streamChunkCalls.length, 1);
    assert.equal(socketAdapter.streamChunkCalls[0].status, 5);
    assert.equal(socketAdapter.streamChunkCalls[0].delta, '');
    // 同时自动回退为普通文本回复告知失败
    assert.equal(socketAdapter.sentMessages[1].type, 'text');
    assert.match(
      String((socketAdapter.sentMessages[1].message.message as { content?: string })?.content ?? ''),
      /upstream model overloaded/,
    );
    assert.equal(clock.pendingTimerCount(), 0);

    // === 场景 3：已推送部分内容后流中断 -> 发送 status=5、停止全部定时器、不发重复普通文本 ===
    scenario = 'fail_after_content';
    activeSseRes = null;

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-err-mid-3',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_err_3',
        account_id: 'acc_err_3',
        msg_id: 'msg-err-mid-3',
        text: '测试中途断流',
      },
    });

    await waitForCondition(() => activeSseRes !== null);
    await waitForCondition(() => socketAdapter.streamPlaceholderCalls.length === 3);

    activeSseRes!.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-mid-3',
        model: 'gpt-stream-test',
        choices: [{ index: 0, delta: { content: '已输出前半段内容' }, finish_reason: null }],
      })}\n\n`,
    );
    await waitForCondition(() => clock.pendingDelays().includes(700));
    await clock.advanceBy(700);

    // 确认首片内容已送达（streamChunkCalls[1] 是本轮第 1 片）
    await waitForCondition(() => socketAdapter.streamChunkCalls.length === 2);
    assert.equal(socketAdapter.streamChunkCalls[1].status, 1);
    assert.equal(socketAdapter.streamChunkCalls[1].delta, '已输出前半段内容');

    // 模拟流中途异常中断（强制断开 SSE 连接）
    activeSseRes!.destroy();

    await waitForCondition(() => socketAdapter.streamChunkCalls.length === 3);
    assert.equal(socketAdapter.streamChunkCalls[2].status, 5);
    assert.equal(socketAdapter.streamChunkCalls[2].delta, '');
    assert.equal(socketAdapter.streamChunkCalls[2].streamMsgId, 'stream-msg-3');

    // 定时器全部停止，且不发送重复普通文本消息
    assert.equal(clock.pendingTimerCount(), 0);
    assert.equal(socketAdapter.sentMessages.length, 2);
    await clock.advanceBy(60_000);
    assert.equal(socketAdapter.streamChunkCalls.length, 3);

    // 校验实时观测事件记录了占位失败回退、未推内容前失败回退与异常态 status=5
    const historyRes = (await (
      await fetch(`${baseUrl}/api/events/history?type=outbound`)
    ).json()) as { events: ObservabilityEvent[] };
    const phases = historyRes.events
      .map((e) => (e.payload as { phase?: string } | undefined)?.phase)
      .filter(Boolean);
    assert.ok(phases.includes('placeholder_failed'), `Expected placeholder_failed in ${phases}`);
    assert.ok(
      phases.includes('fallback_before_content'),
      `Expected fallback_before_content in ${phases}`,
    );
    assert.ok(phases.includes('error_status_sent'), `Expected error_status_sent in ${phases}`);
  });

  it('控制台测试智能体面板提供单聊流式回复开关，且开关状态通过配置持久化在重启后保持', async () => {
    const stateFilePath = await makeStatePath();
    const socketAdapter1 = new FakeQingtuiSocketAdapter();
    const app1 = createApp({
      port: 0,
      stateFilePath,
      socketAdapter: socketAdapter1,
    });
    apps.push(app1);
    const { baseUrl: baseUrl1 } = await app1.start();

    // 校验控制台前端脚本包含「单聊流式回复」开关控件与交互逻辑
    const agentTabJsRes = await fetch(`${baseUrl1}/js/tabs/agent.js`);
    assert.equal(agentTabJsRes.status, 200);
    const agentTabJs = await agentTabJsRes.text();
    assert.match(agentTabJs, /agent-streaming-toggle/);
    assert.match(agentTabJs, /单聊流式回复/);
    assert.match(agentTabJs, /streamingEnabled/);

    // 默认关闭 -> 开启并持久化
    const before = (await (await fetch(`${baseUrl1}/api/agent/status`)).json()) as {
      settings: { streamingEnabled: boolean };
    };
    assert.equal(before.settings.streamingEnabled, false);

    const enableRes = await fetch(`${baseUrl1}/api/agent/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ streamingEnabled: true }),
    });
    assert.equal(enableRes.status, 200);
    await app1.close();
    apps.pop();

    // 重启后恢复 streamingEnabled: true
    const socketAdapter2 = new FakeQingtuiSocketAdapter();
    const app2 = createApp({
      port: 0,
      stateFilePath,
      socketAdapter: socketAdapter2,
    });
    apps.push(app2);
    const { baseUrl: baseUrl2 } = await app2.start();

    const afterRestart = (await (await fetch(`${baseUrl2}/api/agent/status`)).json()) as {
      settings: { streamingEnabled: boolean };
    };
    assert.equal(afterRestart.settings.streamingEnabled, true);
  });

  it('回归测试：工具调用轮输出前导文本后进入 suspended / aborted / max_rounds_exceeded 时，提示文案经同一占位以 status=2 收尾，不发失败态与额外文本，并停止全部定时器', async () => {
    const baseTime = Date.UTC(2026, 4, 1, 12, 0, 0);
    const userToken = createUnsignedJwt({
      sub: 'open_dangling_stream',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant-stream-01',
      domain_id: 'dom_01',
      iat: Math.floor(baseTime / 1000),
      exp: Math.floor(baseTime / 1000) + 600,
    });

    let mcpMode: 'unauthorized_tool' | 'http_401' | 'ok' = 'unauthorized_tool';
    const mcpStub: StubMcpServer = await startStubMcpServer({
      authorize: ({ rpcMethod }) => {
        if (mcpMode === 'http_401' && rpcMethod === 'tools/call') {
          return {
            status: 401,
            wwwAuthenticate: 'Bearer error="invalid_token", error_description="expired"',
            body: { error: 'invalid_token' },
          };
        }
        return null;
      },
      tools: [
        {
          name: 'calendar_read',
          description: '读取日程',
          inputSchema: { date: z.string() },
          handler: async () => {
            if (mcpMode === 'unauthorized_tool') {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error_code: 'USER_NOT_AUTHORIZED',
                      message: '缺少日程权限',
                      missing_permissions: ['calendar:read'],
                      auth_url: 'https://auth.qa.example.com/approve?req=req-stream-1',
                      auth_message:
                        '请点击授权链接完成授权：https://auth.qa.example.com/approve?req=req-stream-1',
                    }),
                  },
                ],
              };
            }
            return {
              content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
            };
          },
        },
      ],
    });
    stubServers.push(mcpStub);

    let llmCallSeq = 0;
    const openaiStub: StubHttpServer = await startStubHttpServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        llmCallSeq += 1;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        // 每轮均先输出前导文本 delta（触发创建流式占位），再返回 tool_calls
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-lead-${llmCallSeq}`,
            model: 'gpt-stream-test',
            choices: [{ index: 0, delta: { content: '我先帮您查询一下...' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-lead-${llmCallSeq}`,
            model: 'gpt-stream-test',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_cal_${llmCallSeq}`,
                      type: 'function',
                      function: { name: 'calendar_read', arguments: '{"date":"2026-05-01"}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    const { socketAdapter, clock } = await setupConnectedAgent({
      openaiBaseUrl: `${openaiStub.baseUrl}/v1`,
      mcpEndpoint: mcpStub.endpoint,
      streamingEnabled: true,
    });

    // 断言某个占位以 status=2 正常收尾、内容包含提示文案，且全程未发送失败态与普通文本
    const assertSinglePlaceholderMessage = (placeholderId: string, pattern: RegExp): void => {
      const chunks = socketAdapter.streamChunkCalls.filter((c) => c.streamMsgId === placeholderId);
      assert.ok(!chunks.some((c) => c.status === 5), `${placeholderId} 不应发送 status=5 失败态`);
      assert.equal(chunks[chunks.length - 1].status, 2);
      assert.match(chunks.map((c) => c.delta).join(''), pattern);
      assert.equal(socketAdapter.sentMessages.length, 0);
      assert.equal(clock.pendingTimerCount(), 0);
    };

    // === 场景 1：前导文本 + tool_calls -> USER_NOT_AUTHORIZED (suspended) ===
    mcpMode = 'unauthorized_tool';
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-dangling-suspend',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_dangling_1',
        account_id: 'acc_dangling_1',
        msg_id: 'msg-dangling-suspend',
        user_token: userToken,
        text: '查一下日程',
      },
    });

    const suspendPlaceholderId = 'stream-msg-1';
    await waitForCondition(() =>
      socketAdapter.streamChunkCalls.some(
        (c) => c.streamMsgId === suspendPlaceholderId && c.status === 2,
      ),
    );
    assert.equal(socketAdapter.streamPlaceholderCalls.length, 1);
    assert.equal(socketAdapter.sentMessages.length, 0);
    assert.ok(
      !socketAdapter.streamChunkCalls.some(
        (c) => c.streamMsgId === suspendPlaceholderId && c.status === 5,
      ),
    );
    assert.match(
      socketAdapter.streamChunkCalls
        .filter((c) => c.streamMsgId === suspendPlaceholderId)
        .map((c) => c.delta)
        .join(''),
      /授权链接/,
    );
    assert.equal(clock.pendingTimerCount(), 0);

    // === 场景 2：前导文本 + tool_calls -> max_rounds_exceeded ===
    mcpMode = 'ok';
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-dangling-maxrounds',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_dangling_2',
        account_id: 'acc_dangling_2',
        msg_id: 'msg-dangling-maxrounds',
        user_token: userToken,
        text: '一直查日程',
      },
    });

    const maxRoundsPlaceholderId = 'stream-msg-2';
    await waitForCondition(() =>
      socketAdapter.streamChunkCalls.some(
        (c) => c.streamMsgId === maxRoundsPlaceholderId && c.status === 2,
      ),
    );
    assert.equal(socketAdapter.streamPlaceholderCalls.length, 2);
    assertSinglePlaceholderMessage(maxRoundsPlaceholderId, /最大.*上限|8/);

    // === 场景 3：前导文本 + tool_calls -> HTTP 401 (aborted) ===
    mcpMode = 'http_401';

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-dangling-401',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_dangling_3',
        account_id: 'acc_dangling_3',
        msg_id: 'msg-dangling-401',
        user_token: userToken,
        text: '查一下过期日程',
      },
    });

    const abortPlaceholderId = 'stream-msg-3';
    await waitForCondition(() =>
      socketAdapter.streamChunkCalls.some(
        (c) => c.streamMsgId === abortPlaceholderId && c.status === 2,
      ),
    );
    assert.equal(socketAdapter.streamPlaceholderCalls.length, 3);
    assertSinglePlaceholderMessage(abortPlaceholderId, /401|过期/);
  });

  it('回归测试：单聊流式占位已创建后触发 USER_NOT_AUTHORIZED，授权提示经同一条流式消息送达并以 status=2 收尾，不再额外发送失败消息与文本消息', async () => {
    const baseTime = Date.UTC(2026, 4, 1, 12, 0, 0);
    const userToken = createUnsignedJwt({
      sub: 'open_single_auth',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant-stream-01',
      domain_id: 'dom_01',
      iat: Math.floor(baseTime / 1000),
      exp: Math.floor(baseTime / 1000) + 600,
    });
    const authMessage = '【需要你的授权】点击链接完成授权：https://auth.qa.example.com/approve?req=req-single-1';

    const mcpStub: StubMcpServer = await startStubMcpServer({
      tools: [
        {
          name: 'calendar_read',
          description: '读取日程',
          inputSchema: { date: z.string() },
          handler: async () => ({
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error_code: 'USER_NOT_AUTHORIZED',
                  message: '缺少日程权限',
                  missing_permissions: ['calendar:read'],
                  auth_url: 'https://auth.qa.example.com/approve?req=req-single-1',
                  auth_message: authMessage,
                }),
              },
            ],
          }),
        },
      ],
    });
    stubServers.push(mcpStub);

    const openaiStub: StubHttpServer = await startStubHttpServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-single-auth',
            model: 'gpt-stream-test',
            choices: [{ index: 0, delta: { content: '我先帮您查询一下...' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-single-auth',
            model: 'gpt-stream-test',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_single_auth_1',
                      type: 'function',
                      function: { name: 'calendar_read', arguments: '{"date":"2026-05-01"}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    const { baseUrl, socketAdapter, clock } = await setupConnectedAgent({
      openaiBaseUrl: `${openaiStub.baseUrl}/v1`,
      mcpEndpoint: mcpStub.endpoint,
      streamingEnabled: true,
    });

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-single-auth',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_single_auth',
        account_id: 'acc_single_auth',
        msg_id: 'msg-single-auth',
        user_token: userToken,
        text: '查一下日程',
      },
    });

    await waitForCondition(() => socketAdapter.streamChunkCalls.some((c) => c.status === 2 || c.status === 5));
    await waitForCondition(async () => {
      const status = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
        pendingAuthRequests: unknown[];
      };
      return status.pendingAuthRequests.length === 1;
    });

    // 只产生一条消息：流式占位，不额外发送普通文本
    assert.equal(socketAdapter.streamPlaceholderCalls.length, 1);
    assert.equal(socketAdapter.sentMessages.length, 0);
    assert.ok(!socketAdapter.streamChunkCalls.some((c) => c.status === 5), '不应发送 status=5 失败态');
    const statuses = socketAdapter.streamChunkCalls.map((c) => c.status);
    assert.equal(statuses[statuses.length - 1], 2);
    const delivered = socketAdapter.streamChunkCalls.map((c) => c.delta).join('');
    assert.ok(delivered.includes(authMessage), `流式内容应包含授权提示，实际：${delivered}`);
    assert.equal(clock.pendingTimerCount(), 0);
  });
});
