import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { z } from 'zod';
import type { ObservabilityEvent } from '../src/observability/types.js';
import { createApp, type AppInstance } from '../src/server/app.js';
import {
  FakeQingtuiSocketAdapter,
  startStubHttpServer,
  waitForCondition,
  type StubHttpServer,
} from './helpers/agent-fakes.js';
import {
  startStubMcpServer,
  type StubMcpServer,
  type StubMcpToolDefinition,
} from './helpers/mcp-stub.js';
import { createUnsignedJwt } from './helpers/oauth-stub.js';

describe('测试智能体：IM 补授权挂起与 mcp_auth_result 自动续答', () => {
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
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-agent-pending-auth-'));
    tempDirs.push(dir);
    return path.join(dir, 'state.json');
  }

  async function setupConnectedApp(options: {
    mcpEndpoint: string;
    llmBaseUrl: string;
    now?: () => number;
  }) {
    const socketAdapter = new FakeQingtuiSocketAdapter();
    const stateFilePath = await makeStatePath();
    const app = createApp({
      port: 0,
      stateFilePath,
      socketAdapter,
      now: options.now,
    });
    apps.push(app);
    const { baseUrl } = await app.start();
    const activeProfile = app.configStore.getActiveProfile();

    await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: { appid: 'assistant_auth_01', appsecret: 'secret_auth_01' },
        endpoints: {
          socketUrl: 'https://proxy.qa.example.com',
          openApiBaseUrl: 'https://open.qa.example.com',
          mcpEndpoint: options.mcpEndpoint,
        },
        llm: {
          baseUrl: options.llmBaseUrl,
          apiKey: 'sk-auth-test',
          model: 'gpt-4o-mini',
        },
      }),
    });

    await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });
    return { app, baseUrl, socketAdapter, activeProfile };
  }

  it('群聊触发 USER_NOT_AUTHORIZED 时立即引用回复 auth_message 并挂起；收到 APPROVED 回调后用重签令牌重试续答，且去重重复外层 event_id', async () => {
    let currentTime = Date.UTC(2026, 4, 2, 10, 0, 0);
    const initialToken = createUnsignedJwt({
      sub: 'open_user_alice',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_auth_01',
      domain_id: 'domain_01',
      iat: Math.floor(currentTime / 1000),
      exp: Math.floor(currentTime / 1000) + 600,
    });
    const reissuedToken = createUnsignedJwt({
      sub: 'open_user_alice',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_auth_01',
      domain_id: 'domain_01',
      scope: 'mcp calendar:read',
      iat: Math.floor(currentTime / 1000) + 10,
      exp: Math.floor(currentTime / 1000) + 610,
    });

    const authMessage =
      '调用「查询日程」需要您的授权，请点击授权链接完成确认：https://qaqtopen.qingtui.com/auth/req_001';

    const mcpStub: StubMcpServer = await startStubMcpServer({
      tools: [
        {
          name: 'calendar_list_events',
          description: '查询日程列表',
          inputSchema: {
            date: z.string(),
          },
          handler: async (args, ctx) => {
            if (ctx.authorization !== `Bearer ${reissuedToken}`) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error_code: 'USER_NOT_AUTHORIZED',
                      message: 'User has not authorized required permissions',
                      missing_permissions: ['calendar:read'],
                      auth_url: 'https://qaqtopen.qingtui.com/auth/req_001',
                      auth_message: authMessage,
                      first_auth: true,
                    }),
                  },
                ],
              };
            }
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    date: args.date,
                    events: [{ title: '架构评审会', time: '15:30' }],
                  }),
                },
              ],
            };
          },
        },
      ],
    });
    stubServers.push(mcpStub);

    const llmRequests: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const openaiStub: StubHttpServer = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<Record<string, unknown>>;
        };
        llmRequests.push({ messages: parsed.messages });

        const toolMsg = [...parsed.messages].reverse().find((m) => m.role === 'tool');
        if (!toolMsg) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `chatcmpl-call-${llmRequests.length}`,
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_cal_auth_1',
                        type: 'function',
                        function: {
                          name: 'calendar_list_events',
                          arguments: JSON.stringify({ date: '2026-05-02' }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-final-${llmRequests.length}`,
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: `授权已完成，查到日程：${String(toolMsg.content)}`,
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

    const { baseUrl, socketAdapter } = await setupConnectedApp({
      mcpEndpoint: mcpStub.endpoint,
      llmBaseUrl: `${openaiStub.baseUrl}/v1`,
      now: () => currentTime,
    });

    // 1. 群聊 @助理 提问 -> 触发 USER_NOT_AUTHORIZED
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_question_group_01',
      event: {
        type: 'app_mention',
        chat_type: 'group',
        channel_id: 'ch_proj_01',
        open_id: 'open_user_alice',
        msg_id: 'msg_q_group_01',
        text: '帮我查今天群里提到的日程',
        user_token: initialToken,
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 1);

    // 1a. 验证立即将 auth_message 以群聊引用回复发回原会话
    const authReply = socketAdapter.sentMessages[0];
    assert.equal(authReply.type, 'ref');
    assert.equal(authReply.sendType, 'channel');
    assert.equal(authReply.message.channel_id, 'ch_proj_01');
    assert.equal((authReply.message.message as { ref_msg_id?: string }).ref_msg_id, 'msg_q_group_01');
    assert.equal((authReply.message.message as { content: string }).content, authMessage);

    // 1b. 验证控制台状态接口展示挂起中的授权请求（含原 event_id、工具名与 2 小时 TTL）
    const statusBefore = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
      pendingAuthRequests: Array<{
        originalEventId: string;
        toolNames: string[];
        remainingSeconds: number;
        expiresAtMs: number;
      }>;
    };
    assert.equal(statusBefore.pendingAuthRequests.length, 1);
    assert.equal(statusBefore.pendingAuthRequests[0].originalEventId, 'evt_question_group_01');
    assert.deepEqual(statusBefore.pendingAuthRequests[0].toolNames, ['calendar_list_events']);
    assert.equal(statusBefore.pendingAuthRequests[0].remainingSeconds, 7200);
    assert.equal(statusBefore.pendingAuthRequests[0].expiresAtMs, currentTime + 2 * 60 * 60 * 1000);

    // 2. 推进 10 秒，轻推推送 APPROVED 的 mcp_auth_result（带重签 user_token）
    currentTime += 10_000;
    const approvedCallback = {
      type: 'event_callback',
      event_id: 'evt_auth_cb_01',
      event: {
        type: 'mcp_auth_result',
        event_id: 'evt_question_group_01',
        request_id: 'req_001',
        status: 'APPROVED',
        account_id: 'acc_alice',
        domain_id: 'domain_01',
        granted_permissions: ['calendar:read'],
        granted_tool_codes: ['calendar_list_events'],
        user_token: reissuedToken,
      },
    };
    socketAdapter.pushInbound(approvedCallback);

    await waitForCondition(() => socketAdapter.sentMessages.length === 2);

    // 2a. 验证自动使用重签的 user_token 重试 MCP 工具，且群聊用户身份不传 _meta
    assert.equal(mcpStub.toolCalls.length, 2);
    assert.equal(mcpStub.toolCalls[0].authorization, `Bearer ${initialToken}`);
    assert.equal(mcpStub.toolCalls[1].authorization, `Bearer ${reissuedToken}`);
    assert.equal(mcpStub.toolCalls[1].toolName, 'calendar_list_events');
    assert.deepEqual(mcpStub.toolCalls[1].arguments, { date: '2026-05-02' });
    assert.equal(mcpStub.toolCalls[1].meta?.['qingtui/channel_id'], undefined);

    // 2b. 验证最终续答发回原群聊并保持引用原提问消息
    const finalReply = socketAdapter.sentMessages[1];
    assert.equal(finalReply.type, 'ref');
    assert.equal(finalReply.sendType, 'channel');
    assert.equal(finalReply.message.channel_id, 'ch_proj_01');
    assert.equal((finalReply.message.message as { ref_msg_id?: string }).ref_msg_id, 'msg_q_group_01');
    assert.ok(String((finalReply.message.message as { content: string }).content).includes('架构评审会'));

    // 2c. 验证挂起项已清理且会话历史已记录完成轮次
    const statusAfter = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
      pendingAuthRequests: unknown[];
      sessions: Array<{ sessionKey: string; turnCount: number }>;
    };
    assert.equal(statusAfter.pendingAuthRequests.length, 0);
    assert.equal(statusAfter.sessions.length, 1);
    assert.equal(statusAfter.sessions[0].sessionKey, 'group:ch_proj_01:open_user_alice');
    assert.equal(statusAfter.sessions[0].turnCount, 1);

    // 3. 重复推送相同外层 event_id 的 mcp_auth_result：应走 5 分钟去重机制不重复触发
    socketAdapter.pushInbound(approvedCallback);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(mcpStub.toolCalls.length, 2);
    assert.equal(socketAdapter.sentMessages.length, 2);

    // 4. 验证观测面板完整记录挂起、mcp_auth_result 到达与续答全过程
    const eventsBody = (await (await fetch(`${baseUrl}/api/events/history`)).json()) as {
      events: ObservabilityEvent[];
    };
    assert.ok(
      eventsBody.events.some(
        (e) =>
          (e.payload as { pendingAuthSuspended?: boolean })?.pendingAuthSuspended === true,
      ),
      '观测面板应记录挂起授权请求事件',
    );
    assert.ok(
      eventsBody.events.some(
        (e) =>
          e.type === 'inbound' &&
          (e.payload as { parsed?: { originalEventId?: string; status?: string } })?.parsed
            ?.originalEventId === 'evt_question_group_01' &&
          (e.payload as { parsed?: { status?: string } })?.parsed?.status === 'APPROVED',
      ),
      '观测面板应记录 mcp_auth_result 到达事件',
    );
    assert.ok(
      eventsBody.events.some(
        (e) =>
          e.type === 'mcp' &&
          (e.payload as { resumedFromPendingAuth?: boolean })?.resumedFromPendingAuth === true,
      ),
      '观测面板应记录补授权重试 MCP 工具调用事件',
    );
    assert.ok(
      eventsBody.events.some(
        (e) =>
          e.type === 'inbound' &&
          (e.payload as { deduplicated?: boolean; event_id?: string })?.deduplicated === true &&
          (e.payload as { event_id?: string })?.event_id === 'evt_auth_cb_01',
      ),
      '观测面板应记录重复外层 event_id 去重事件',
    );
  });

  it('支持单轮多个工具同时触发缺授权与后续轮次相继触发缺授权，按序拼装结果后自动续答', async () => {
    let currentTime = Date.UTC(2026, 4, 2, 11, 0, 0);
    const makeToken = (scope: string) =>
      createUnsignedJwt({
        sub: 'open_user_multi',
        identity: 'user',
        entry: 'im',
        app_id: 'assistant_auth_01',
        domain_id: 'domain_01',
        scope,
        iat: Math.floor(currentTime / 1000),
        exp: Math.floor(currentTime / 1000) + 600,
      });

    const token0 = makeToken('mcp');
    const tokenA = makeToken('mcp tool_a:read');
    const tokenAB = makeToken('mcp tool_a:read tool_b:read');
    const tokenABC = makeToken('mcp tool_a:read tool_b:read tool_c:read');

    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'tool_a',
          description: '工具 A',
          inputSchema: { key: z.string() },
          handler: async (args, ctx) => {
            if (ctx.authorization !== `Bearer ${tokenA}` && ctx.authorization !== `Bearer ${tokenAB}`) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error_code: 'USER_NOT_AUTHORIZED',
                      message: 'Need tool_a auth',
                      missing_permissions: ['tool_a:read'],
                      auth_url: 'https://qaqtopen.qingtui.com/auth/req_a',
                      auth_message: '请授权工具 A：https://qaqtopen.qingtui.com/auth/req_a',
                    }),
                  },
                ],
              };
            }
            return {
              content: [{ type: 'text', text: JSON.stringify({ tool: 'A', key: args.key }) }],
            };
          },
        },
        {
          name: 'tool_b',
          description: '工具 B',
          inputSchema: { key: z.string() },
          handler: async (args, ctx) => {
            if (ctx.authorization !== `Bearer ${tokenAB}`) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error_code: 'USER_NOT_AUTHORIZED',
                      message: 'Need tool_b auth',
                      missing_permissions: ['tool_b:read'],
                      auth_url: 'https://qaqtopen.qingtui.com/auth/req_b',
                      auth_message: '请授权工具 B：https://qaqtopen.qingtui.com/auth/req_b',
                    }),
                  },
                ],
              };
            }
            return {
              content: [{ type: 'text', text: JSON.stringify({ tool: 'B', key: args.key }) }],
            };
          },
        },
        {
          name: 'tool_c',
          description: '工具 C（第二轮相继触发）',
          inputSchema: { from: z.string() },
          handler: async (args, ctx) => {
            if (ctx.authorization !== `Bearer ${tokenABC}`) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error_code: 'USER_NOT_AUTHORIZED',
                      message: 'Need tool_c auth',
                      missing_permissions: ['tool_c:read'],
                      auth_url: 'https://qaqtopen.qingtui.com/auth/req_c',
                      auth_message: '请授权工具 C：https://qaqtopen.qingtui.com/auth/req_c',
                    }),
                  },
                ],
              };
            }
            return {
              content: [{ type: 'text', text: JSON.stringify({ tool: 'C', from: args.from }) }],
            };
          },
        },
      ],
    });
    stubServers.push(mcpStub);

    const llmRequests: Array<Array<{ role: string; tool_call_id?: string; name?: string; content?: string | null }>> = [];
    const openaiStub = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; tool_call_id?: string; name?: string; content?: string | null }>;
        };
        llmRequests.push(parsed.messages);
        const toolMsgs = parsed.messages.filter((m) => m.role === 'tool');

        // 第 1 轮：同时请求 tool_a 和 tool_b
        if (toolMsgs.length === 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-multi-1',
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_a',
                        type: 'function',
                        function: { name: 'tool_a', arguments: JSON.stringify({ key: 'alpha' }) },
                      },
                      {
                        id: 'call_b',
                        type: 'function',
                        function: { name: 'tool_b', arguments: JSON.stringify({ key: 'beta' }) },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }

        // 第 2 轮：拿到 A 和 B 后再请求 tool_c
        if (toolMsgs.length === 2) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-multi-2',
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_c',
                        type: 'function',
                        function: { name: 'tool_c', arguments: JSON.stringify({ from: 'AB' }) },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }

        // 第 3 轮：输出综合结果
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-multi-3',
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: `三工具全部完成：${toolMsgs.map((m) => m.content).join(' | ')}`,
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

    const { baseUrl, socketAdapter } = await setupConnectedApp({
      mcpEndpoint: mcpStub.endpoint,
      llmBaseUrl: `${openaiStub.baseUrl}/v1`,
      now: () => currentTime,
    });

    // 1. 发起提问：第 1 轮同时触发 tool_a 和 tool_b 缺授权，两条授权提示均应发出
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_multi_q_01',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_user_multi',
        msg_id: 'msg_multi_01',
        text: '同时查 A 和 B 再汇总 C',
        user_token: token0,
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 2);
    assert.equal(
      (socketAdapter.sentMessages[0].message.message as { content: string }).content,
      '请授权工具 A：https://qaqtopen.qingtui.com/auth/req_a',
    );
    assert.equal(
      (socketAdapter.sentMessages[1].message.message as { content: string }).content,
      '请授权工具 B：https://qaqtopen.qingtui.com/auth/req_b',
    );

    const pendingAfterR1 = (await (await fetch(`${baseUrl}/api/agent/pending-auth`)).json()) as {
      pendingAuthRequests: Array<{ originalEventId: string; toolNames: string[] }>;
    };
    assert.equal(pendingAfterR1.pendingAuthRequests.length, 1);
    assert.deepEqual(pendingAfterR1.pendingAuthRequests[0].toolNames, ['tool_a', 'tool_b']);

    // 2. 先同意 tool_a -> 重试 tool_a，但 tool_b 仍挂起，此时还不触发第 2 轮大模型
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_cb_a',
      event: {
        type: 'mcp_auth_result',
        event_id: 'evt_multi_q_01',
        request_id: 'req_a',
        status: 'APPROVED',
        granted_permissions: ['tool_a:read'],
        granted_tool_codes: ['tool_a'],
        user_token: tokenA,
      },
    });

    await waitForCondition(async () => {
      const res = (await (await fetch(`${baseUrl}/api/agent/pending-auth`)).json()) as {
        pendingAuthRequests: Array<{ toolNames: string[] }>;
      };
      return (
        res.pendingAuthRequests.length === 1 &&
        res.pendingAuthRequests[0].toolNames.length === 1 &&
        res.pendingAuthRequests[0].toolNames[0] === 'tool_b'
      );
    });
    assert.equal(llmRequests.length, 1, '仍有待授权工具时不应提前进入下一轮大模型');

    // 3. 再同意 tool_b -> 重试 tool_b -> 拼装 [call_a, call_b] 续答 -> 第 2 轮调用 tool_c 又触发缺授权
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_cb_b',
      event: {
        type: 'mcp_auth_result',
        event_id: 'evt_multi_q_01',
        request_id: 'req_b',
        status: 'APPROVED',
        granted_permissions: ['tool_b:read'],
        granted_tool_codes: ['tool_b'],
        user_token: tokenAB,
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 3);
    assert.equal(
      (socketAdapter.sentMessages[2].message.message as { content: string }).content,
      '请授权工具 C：https://qaqtopen.qingtui.com/auth/req_c',
    );

    // 验证第 2 轮 LLM 收到的 tool 消息严格按 [call_a, call_b] 顺序排列
    assert.equal(llmRequests.length, 2);
    const r2Tools = llmRequests[1].filter((m) => m.role === 'tool');
    assert.deepEqual(
      r2Tools.map((m) => m.tool_call_id),
      ['call_a', 'call_b'],
    );

    const pendingAfterR2 = (await (await fetch(`${baseUrl}/api/agent/pending-auth`)).json()) as {
      pendingAuthRequests: Array<{ originalEventId: string; toolNames: string[] }>;
    };
    assert.equal(pendingAfterR2.pendingAuthRequests.length, 1);
    assert.equal(pendingAfterR2.pendingAuthRequests[0].originalEventId, 'evt_multi_q_01');
    assert.deepEqual(pendingAfterR2.pendingAuthRequests[0].toolNames, ['tool_c']);

    // 4. 同意 tool_c -> 自动重试并发送最终续答，挂起列表清零
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_cb_c',
      event: {
        type: 'mcp_auth_result',
        event_id: 'evt_multi_q_01',
        request_id: 'req_c',
        status: 'APPROVED',
        granted_permissions: ['tool_c:read'],
        granted_tool_codes: ['tool_c'],
        user_token: tokenABC,
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 4);
    const finalText = String((socketAdapter.sentMessages[3].message.message as { content: string }).content);
    assert.ok(finalText.includes('"tool":"A"'));
    assert.ok(finalText.includes('"tool":"B"'));
    assert.ok(finalText.includes('"tool":"C"'));

    const pendingFinal = (await (await fetch(`${baseUrl}/api/agent/pending-auth`)).json()) as {
      pendingAuthRequests: unknown[];
    };
    assert.equal(pendingFinal.pendingAuthRequests.length, 0);
  });

  it('收到 DENIED 回调时将拒绝结果反馈 OpenAI 生成礼貌说明发回原会话，不重试 MCP 工具并清理挂起项', async () => {
    const currentTime = Date.UTC(2026, 4, 2, 12, 0, 0);
    const initialToken = createUnsignedJwt({
      sub: 'open_user_deny',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_auth_01',
      domain_id: 'domain_01',
      iat: Math.floor(currentTime / 1000),
      exp: Math.floor(currentTime / 1000) + 600,
    });

    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'mail_read_inbox',
          description: '读取收件箱',
          inputSchema: { limit: z.number() },
          handler: async () => ({
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error_code: 'USER_NOT_AUTHORIZED',
                  message: 'Missing mail:read',
                  missing_permissions: ['mail:read'],
                  auth_url: 'https://qaqtopen.qingtui.com/auth/req_mail_01',
                  auth_message: '读取收件箱需要授权：https://qaqtopen.qingtui.com/auth/req_mail_01',
                }),
              },
            ],
          }),
        },
      ],
    });
    stubServers.push(mcpStub);

    const llmToolContents: string[] = [];
    const openaiStub = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; content?: string | null }>;
        };
        const toolMsg = [...parsed.messages].reverse().find((m) => m.role === 'tool');
        if (!toolMsg) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-deny-1',
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_mail_1',
                        type: 'function',
                        function: {
                          name: 'mail_read_inbox',
                          arguments: JSON.stringify({ limit: 5 }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }

        llmToolContents.push(String(toolMsg.content ?? ''));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-deny-2',
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: '好的，已收到您拒绝授权收件箱读取权限，本次将不再查询您的邮件。',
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

    const { baseUrl, socketAdapter } = await setupConnectedApp({
      mcpEndpoint: mcpStub.endpoint,
      llmBaseUrl: `${openaiStub.baseUrl}/v1`,
      now: () => currentTime,
    });

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_deny_q_01',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_user_deny',
        msg_id: 'msg_deny_01',
        text: '看看我最新的 5 封邮件',
        user_token: initialToken,
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 1);
    assert.equal(mcpStub.toolCalls.length, 1);

    // 用户点击拒绝 -> 推送 DENIED
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_deny_cb_01',
      event: {
        type: 'mcp_auth_result',
        event_id: 'evt_deny_q_01',
        request_id: 'req_mail_01',
        status: 'DENIED',
        account_id: 'acc_deny',
        domain_id: 'domain_01',
        granted_permissions: [],
        granted_tool_codes: [],
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 2);

    // 不重试 MCP 工具
    assert.equal(mcpStub.toolCalls.length, 1);

    // 模型收到了包含 DENIED 的结构化拒绝结果
    assert.equal(llmToolContents.length, 1);
    assert.ok(llmToolContents[0].includes('USER_AUTH_DENIED'));
    assert.ok(llmToolContents[0].includes('DENIED'));

    // 礼貌说明已发回原会话
    const reply = String((socketAdapter.sentMessages[1].message.message as { content: string }).content);
    assert.ok(reply.includes('拒绝授权'));

    // 挂起项已清理
    const pendingRes = (await (await fetch(`${baseUrl}/api/agent/pending-auth`)).json()) as {
      pendingAuthRequests: unknown[];
    };
    assert.equal(pendingRes.pendingAuthRequests.length, 0);
  });

  it('挂起上下文超过 2 小时 TTL 过期或不存在时在观测面板记录日志并优雅忽略，不崩溃且不发消息', async () => {
    let currentTime = Date.UTC(2026, 4, 2, 13, 0, 0);
    const initialToken = createUnsignedJwt({
      sub: 'open_user_ttl',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_auth_01',
      domain_id: 'domain_01',
      iat: Math.floor(currentTime / 1000),
      exp: Math.floor(currentTime / 1000) + 600,
    });
    const reissuedToken = createUnsignedJwt({
      sub: 'open_user_ttl',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_auth_01',
      domain_id: 'domain_01',
      iat: Math.floor(currentTime / 1000) + 7300,
      exp: Math.floor(currentTime / 1000) + 7900,
    });

    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'drive_list_files',
          description: '列出云盘文件',
          inputSchema: { folder: z.string() },
          handler: async () => ({
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error_code: 'USER_NOT_AUTHORIZED',
                  message: 'Missing drive:read',
                  missing_permissions: ['drive:read'],
                  auth_url: 'https://qaqtopen.qingtui.com/auth/req_ttl_01',
                  auth_message: '请授权访问云盘：https://qaqtopen.qingtui.com/auth/req_ttl_01',
                }),
              },
            ],
          }),
        },
      ],
    });
    stubServers.push(mcpStub);

    const openaiStub = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as { model: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-ttl-1',
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_drive_1',
                      type: 'function',
                      function: {
                        name: 'drive_list_files',
                        arguments: JSON.stringify({ folder: 'root' }),
                      },
                    },
                  ],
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

    const { baseUrl, socketAdapter } = await setupConnectedApp({
      mcpEndpoint: mcpStub.endpoint,
      llmBaseUrl: `${openaiStub.baseUrl}/v1`,
      now: () => currentTime,
    });

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_ttl_q_01',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_user_ttl',
        msg_id: 'msg_ttl_01',
        text: '列出我的云盘文件',
        user_token: initialToken,
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 1);

    // 推进 1 小时 59 分 59 秒：仍在有效期内（剩余 1 秒）
    currentTime += 2 * 60 * 60 * 1000 - 1000;
    const stillValid = (await (await fetch(`${baseUrl}/api/agent/pending-auth`)).json()) as {
      pendingAuthRequests: Array<{ originalEventId: string; remainingSeconds: number }>;
    };
    assert.equal(stillValid.pendingAuthRequests.length, 1);
    assert.equal(stillValid.pendingAuthRequests[0].remainingSeconds, 1);

    // 再推进 2 秒（已超 2 小时 TTL）
    currentTime += 2000;
    const afterExpiry = (await (await fetch(`${baseUrl}/api/agent/pending-auth`)).json()) as {
      pendingAuthRequests: unknown[];
    };
    assert.equal(afterExpiry.pendingAuthRequests.length, 0);

    // 推送超期回调
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_ttl_cb_expired',
      event: {
        type: 'mcp_auth_result',
        event_id: 'evt_ttl_q_01',
        request_id: 'req_ttl_01',
        status: 'APPROVED',
        granted_permissions: ['drive:read'],
        granted_tool_codes: ['drive_list_files'],
        user_token: reissuedToken,
      },
    });

    // 推送完全不存在的 event_id 回调
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_ttl_cb_missing',
      event: {
        type: 'mcp_auth_result',
        event_id: 'evt_never_existed_999',
        request_id: 'req_missing_999',
        status: 'APPROVED',
        granted_permissions: ['drive:read'],
        granted_tool_codes: ['drive_list_files'],
        user_token: reissuedToken,
      },
    });

    await waitForCondition(async () => {
      const res = (await (await fetch(`${baseUrl}/api/events/history?type=system`)).json()) as {
        events: ObservabilityEvent[];
      };
      const hasExpired = res.events.some(
        (e) =>
          (e.payload as { reason?: string; originalEventId?: string })?.reason === 'pending_expired' &&
          (e.payload as { originalEventId?: string })?.originalEventId === 'evt_ttl_q_01',
      );
      const hasMissing = res.events.some(
        (e) =>
          (e.payload as { reason?: string; originalEventId?: string })?.reason === 'pending_not_found' &&
          (e.payload as { originalEventId?: string })?.originalEventId === 'evt_never_existed_999',
      );
      return hasExpired && hasMissing;
    });

    // 不应重试 MCP，也不应发送额外出站消息
    assert.equal(mcpStub.toolCalls.length, 1);
    assert.equal(socketAdapter.sentMessages.length, 1);
  });

  it('APPROVED 回调省略重签 user_token 时记录告警并告知原会话无法续答；支持控制台手动清理挂起授权请求', async () => {
    const currentTime = Date.UTC(2026, 4, 2, 14, 0, 0);
    const initialToken = createUnsignedJwt({
      sub: 'open_user_notok',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_auth_01',
      domain_id: 'domain_01',
      iat: Math.floor(currentTime / 1000),
      exp: Math.floor(currentTime / 1000) + 600,
    });

    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'task_create',
          description: '创建待办',
          inputSchema: { title: z.string() },
          handler: async () => ({
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error_code: 'USER_NOT_AUTHORIZED',
                  message: 'Missing task:write',
                  missing_permissions: ['task:write'],
                  auth_url: 'https://qaqtopen.qingtui.com/auth/req_task_01',
                  auth_message: '创建待办需要授权：https://qaqtopen.qingtui.com/auth/req_task_01',
                }),
              },
            ],
          }),
        },
      ],
    });
    stubServers.push(mcpStub);

    const openaiStub = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as { model: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-notok-1',
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_task_1',
                      type: 'function',
                      function: {
                        name: 'task_create',
                        arguments: JSON.stringify({ title: '整理发布清单' }),
                      },
                    },
                  ],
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

    const { baseUrl, socketAdapter } = await setupConnectedApp({
      mcpEndpoint: mcpStub.endpoint,
      llmBaseUrl: `${openaiStub.baseUrl}/v1`,
      now: () => currentTime,
    });

    // Part A: APPROVED 但省略 user_token
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_notok_q_01',
      event: {
        type: 'app_mention',
        chat_type: 'group',
        channel_id: 'ch_ops_01',
        open_id: 'open_user_notok',
        msg_id: 'msg_notok_01',
        text: '帮我建个待办',
        user_token: initialToken,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 1);

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_notok_cb_01',
      event: {
        type: 'mcp_auth_result',
        event_id: 'evt_notok_q_01',
        request_id: 'req_task_01',
        status: 'APPROVED',
        granted_permissions: ['task:write'],
        granted_tool_codes: ['task_create'],
        // 故意省略 user_token
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 2);

    // 原会话收到无法续答提示（群聊保持引用回复），且未重试 MCP
    assert.equal(mcpStub.toolCalls.length, 1);
    const warnReply = socketAdapter.sentMessages[1];
    assert.equal(warnReply.type, 'ref');
    assert.equal((warnReply.message.message as { ref_msg_id?: string }).ref_msg_id, 'msg_notok_01');
    const warnReplyText = String((warnReply.message.message as { content: string }).content);
    assert.ok(warnReplyText.includes('user_token'));
    assert.ok(warnReplyText.includes('无法'));

    // 观测面板记录了告警
    const tokenEvents = (await (await fetch(`${baseUrl}/api/events/history?type=token`)).json()) as {
      events: ObservabilityEvent[];
    };
    assert.ok(
      tokenEvents.events.some(
        (e) =>
          (e.payload as { warning?: boolean; reason?: string })?.warning === true &&
          (e.payload as { reason?: string })?.reason === 'missing_reissued_user_token',
      ),
      '应在观测面板记录缺失重签 user_token 的告警事件',
    );

    // 挂起项已清理
    const pendingAfterWarn = (await (await fetch(`${baseUrl}/api/agent/pending-auth`)).json()) as {
      pendingAuthRequests: unknown[];
    };
    assert.equal(pendingAfterWarn.pendingAuthRequests.length, 0);

    // Part B: 控制台手动清理单条与全部挂起授权请求
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_manual_clear_1',
      event: {
        type: 'message',
        open_id: 'open_user_notok',
        msg_id: 'msg_manual_1',
        text: '待办 1',
        user_token: initialToken,
      },
    });
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_manual_clear_2',
      event: {
        type: 'message',
        open_id: 'open_user_notok_2',
        msg_id: 'msg_manual_2',
        text: '待办 2',
        user_token: initialToken,
      },
    });

    await waitForCondition(async () => {
      const res = (await (await fetch(`${baseUrl}/api/agent/pending-auth`)).json()) as {
        pendingAuthRequests: unknown[];
      };
      return res.pendingAuthRequests.length === 2;
    });

    const delOne = await fetch(`${baseUrl}/api/agent/pending-auth/evt_manual_clear_1`, {
      method: 'DELETE',
    });
    assert.equal(delOne.status, 200);
    const delOneBody = (await delOne.json()) as {
      cleared: boolean;
      pendingAuthRequests: Array<{ originalEventId: string }>;
    };
    assert.equal(delOneBody.cleared, true);
    assert.equal(delOneBody.pendingAuthRequests.length, 1);
    assert.equal(delOneBody.pendingAuthRequests[0].originalEventId, 'evt_manual_clear_2');

    const delAll = await fetch(`${baseUrl}/api/agent/pending-auth`, {
      method: 'DELETE',
    });
    assert.equal(delAll.status, 200);
    const delAllBody = (await delAll.json()) as {
      clearedCount: number;
      pendingAuthRequests: unknown[];
    };
    assert.equal(delAllBody.clearedCount, 1);
    assert.equal(delAllBody.pendingAuthRequests.length, 0);

    // 验证控制台「测试智能体」面板前端模块包含挂起授权请求列表与手动清理交互，并遵循术语规范
    const agentJsRes = await fetch(`${baseUrl}/js/tabs/agent.js`);
    assert.equal(agentJsRes.status, 200);
    const agentJsText = await agentJsRes.text();
    assert.ok(agentJsText.includes('pendingAuthRequests'));
    assert.ok(agentJsText.includes('授权请求'));
    assert.ok(agentJsText.includes('data-clear-pending-auth'));
    assert.ok(agentJsText.includes('data-pending-auth-expires'));
    assert.ok(agentJsText.includes('agent-clear-all-pending-auth-btn'));
    assert.equal(agentJsText.includes('授权卡片'), false);
    assert.equal(agentJsText.includes('授权申请单'), false);

    const apiJsRes = await fetch(`${baseUrl}/js/api.js`);
    assert.equal(apiJsRes.status, 200);
    const apiJsText = await apiJsRes.text();
    assert.ok(apiJsText.includes('/api/agent/pending-auth'));
  });

  it('回归测试：单轮多工具挂起时部分 APPROVED 缺 user_token 须补写失败 tool 消息，确保其余工具续答满足 OpenAI assistant.tool_calls -> tool 完整序列', async () => {
    const currentTime = Date.UTC(2026, 4, 2, 15, 0, 0);
    const initialToken = createUnsignedJwt({
      sub: 'open_user_multi_notok',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_auth_01',
      domain_id: 'domain_01',
      iat: Math.floor(currentTime / 1000),
      exp: Math.floor(currentTime / 1000) + 600,
    });
    const tokenB = createUnsignedJwt({
      sub: 'open_user_multi_notok',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_auth_01',
      domain_id: 'domain_01',
      scope: 'tool_b:read',
      iat: Math.floor(currentTime / 1000) + 20,
      exp: Math.floor(currentTime / 1000) + 620,
    });

    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'tool_a',
          description: '工具 A',
          inputSchema: { q: z.string() },
          handler: async () => ({
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error_code: 'USER_NOT_AUTHORIZED',
                  message: 'Missing tool_a:read',
                  request_id: 'req_multi_a',
                  missing_permissions: ['tool_a:read'],
                  auth_url: 'https://qaqtopen.qingtui.com/auth/req_multi_a',
                  auth_message: '请授权工具 A：https://qaqtopen.qingtui.com/auth/req_multi_a',
                }),
              },
            ],
          }),
        },
        {
          name: 'tool_b',
          description: '工具 B',
          inputSchema: { q: z.string() },
          handler: async (_args, ctx) => {
            if (ctx.authorization === `Bearer ${tokenB}`) {
              return {
                content: [{ type: 'text', text: JSON.stringify({ tool: 'B', result: 'ok-b' }) }],
              };
            }
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    error_code: 'USER_NOT_AUTHORIZED',
                    message: 'Missing tool_b:read',
                    request_id: 'req_multi_b',
                    missing_permissions: ['tool_b:read'],
                    auth_url: 'https://qaqtopen.qingtui.com/auth/req_multi_b',
                    auth_message: '请授权工具 B：https://qaqtopen.qingtui.com/auth/req_multi_b',
                  }),
                },
              ],
            };
          },
        },
      ],
    });
    stubServers.push(mcpStub);

    const llmRequests: Array<
      Array<{ role: string; tool_call_id?: string; content?: string | null }>
    > = [];
    const openaiStub = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{
            role: string;
            tool_call_id?: string;
            content?: string | null;
            tool_calls?: Array<{ id: string }>;
          }>;
        };
        llmRequests.push(parsed.messages);

        if (llmRequests.length === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-multi-notok-1',
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_multi_a',
                        type: 'function',
                        function: { name: 'tool_a', arguments: '{"q":"a"}' },
                      },
                      {
                        id: 'call_multi_b',
                        type: 'function',
                        function: { name: 'tool_b', arguments: '{"q":"b"}' },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }

        // 校验 OpenAI 协议约束：assistant.tool_calls 中每个 id 都必须有紧随其后的对应 tool 消息
        const toolIds = parsed.messages
          .filter((m) => m.role === 'tool')
          .map((m) => m.tool_call_id);
        if (toolIds.length !== 2 || toolIds[0] !== 'call_multi_a' || toolIds[1] !== 'call_multi_b') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                message: `Missing tool_call_ids in messages: got [${toolIds.join(', ')}]`,
              },
            }),
          );
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-multi-notok-2',
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: '工具 B 查询成功（ok-b），工具 A 因授权事件缺少 user_token 未能获取结果。',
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

    const { baseUrl, socketAdapter } = await setupConnectedApp({
      mcpEndpoint: mcpStub.endpoint,
      llmBaseUrl: `${openaiStub.baseUrl}/v1`,
      now: () => currentTime,
    });

    // 1. 触发单轮双工具同时挂起
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_multi_notok_q1',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_user_multi_notok',
        msg_id: 'msg_multi_notok_1',
        text: '同时查询 A 和 B',
        user_token: initialToken,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 2);

    // 2. tool_a 收到 APPROVED 但省略 user_token
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_multi_notok_cb_a',
      event: {
        type: 'mcp_auth_result',
        event_id: 'evt_multi_notok_q1',
        request_id: 'req_multi_a',
        status: 'APPROVED',
        granted_permissions: ['tool_a:read'],
        granted_tool_codes: ['tool_a'],
        // 故意省略 user_token
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 3);

    // 3. tool_b 收到 APPROVED 且携带重签 user_token -> 应完整拼装 [call_multi_a, call_multi_b] 续答
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_multi_notok_cb_b',
      event: {
        type: 'mcp_auth_result',
        event_id: 'evt_multi_notok_q1',
        request_id: 'req_multi_b',
        status: 'APPROVED',
        granted_permissions: ['tool_b:read'],
        granted_tool_codes: ['tool_b'],
        user_token: tokenB,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 4);

    assert.equal(llmRequests.length, 2);
    const secondRoundTools = llmRequests[1].filter((m) => m.role === 'tool');
    assert.deepEqual(
      secondRoundTools.map((m) => m.tool_call_id),
      ['call_multi_a', 'call_multi_b'],
    );
    assert.match(String(secondRoundTools[0].content ?? ''), /MISSING_REISSUED_USER_TOKEN|user_token/);
    assert.match(String(secondRoundTools[1].content ?? ''), /ok-b/);

    const finalReply = String(
      (socketAdapter.sentMessages[3].message.message as { content: string }).content,
    );
    assert.ok(finalReply.includes('ok-b'));

    const pendingFinal = (await (await fetch(`${baseUrl}/api/agent/pending-auth`)).json()) as {
      pendingAuthRequests: unknown[];
    };
    assert.equal(pendingFinal.pendingAuthRequests.length, 0);
  });

  it('回归测试：同轮并行调用的多个工具缺同一权限时只发一条授权提示，同意后一并重试续答', async () => {
    const currentTime = Date.UTC(2026, 11, 1, 0, 50, 41);
    const initialToken = createUnsignedJwt({
      sub: 'open_user_dup',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_auth_01',
      domain_id: 'domain_01',
      iat: Math.floor(currentTime / 1000),
      exp: Math.floor(currentTime / 1000) + 600,
    });
    const reissuedToken = createUnsignedJwt({
      sub: 'open_user_dup',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_auth_01',
      domain_id: 'domain_01',
      scope: 'qt.im.chat.list',
      iat: Math.floor(currentTime / 1000) + 10,
      exp: Math.floor(currentTime / 1000) + 610,
    });

    // 服务端对每次被拒的调用各建一个授权请求，链接和文案各不相同，但缺的是同一个权限
    const makeTool = (name: string, requestId: string): StubMcpToolDefinition => ({
      name,
      description: name,
      inputSchema: { limit: z.number() },
      handler: async (_args, ctx) => {
        if (ctx.authorization === `Bearer ${reissuedToken}`) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ tool: name, result: `ok-${name}` }) }],
          };
        }
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error_code: 'USER_NOT_AUTHORIZED',
                message: 'Missing qt.im.chat.list',
                missing_permissions: ['qt.im.chat.list'],
                auth_url: `https://qaqtweb.qingtui.com/ai-assistant/#/permission/${requestId}`,
                auth_message: `【需要额外授权】查看你加入了哪些群和会话。https://qaqtweb.qingtui.com/ai-assistant/#/permission/${requestId}`,
                first_auth: false,
              }),
            },
          ],
        };
      },
    });
    const mcpStub = await startStubMcpServer({
      tools: [makeTool('im_chat_list', 'req_dup_chat'), makeTool('im_group_list', 'req_dup_group')],
    });
    stubServers.push(mcpStub);

    const llmRequests: Array<Array<{ role: string; tool_call_id?: string; content?: string | null }>> = [];
    const openaiStub = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; tool_call_id?: string; content?: string | null }>;
        };
        llmRequests.push(parsed.messages);
        const toolMessages = parsed.messages.filter((m) => m.role === 'tool');
        if (toolMessages.length === 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-dup-1',
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      { id: 'call_dup_chat', type: 'function', function: { name: 'im_chat_list', arguments: '{"limit":10}' } },
                      { id: 'call_dup_group', type: 'function', function: { name: 'im_group_list', arguments: '{"limit":10}' } },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-dup-2',
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: { role: 'assistant', content: toolMessages.map((m) => String(m.content)).join(' | ') },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    const { baseUrl, socketAdapter } = await setupConnectedApp({
      mcpEndpoint: mcpStub.endpoint,
      llmBaseUrl: `${openaiStub.baseUrl}/v1`,
      now: () => currentTime,
    });

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_dup_q1',
      event: {
        type: 'app_mention',
        chat_type: 'group',
        channel_id: 'ch_dup_01',
        open_id: 'open_user_dup',
        msg_id: 'msg_dup_1',
        text: '列出我最近活跃的群？',
        user_token: initialToken,
      },
    });

    // 等两个工具都挂起并保存挂起上下文后，再检查授权提示条数
    let pending: Array<{ pendingTools: Array<{ toolName: string; authUrl: string | null }> }> = [];
    await waitForCondition(async () => {
      const body = (await (await fetch(`${baseUrl}/api/agent/pending-auth`)).json()) as {
        pendingAuthRequests: typeof pending;
      };
      pending = body.pendingAuthRequests;
      return pending.length === 1;
    });
    assert.equal(socketAdapter.sentMessages.length, 1);
    assert.match(
      String((socketAdapter.sentMessages[0].message.message as { content: string }).content),
      /req_dup_chat/,
    );
    assert.deepEqual(
      pending[0].pendingTools.map((t) => [t.toolName, t.authUrl]),
      [
        ['im_chat_list', 'https://qaqtweb.qingtui.com/ai-assistant/#/permission/req_dup_chat'],
        ['im_group_list', 'https://qaqtweb.qingtui.com/ai-assistant/#/permission/req_dup_chat'],
      ],
    );

    // 用户打开唯一的授权链接并同意：两个工具都应用重签令牌重试，然后续答
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt_dup_cb',
      event: {
        type: 'mcp_auth_result',
        event_id: 'evt_dup_q1',
        request_id: 'req_dup_chat',
        status: 'APPROVED',
        granted_permissions: ['qt.im.chat.list'],
        granted_tool_codes: ['im_chat_list'],
        user_token: reissuedToken,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 2);

    assert.equal(llmRequests.length, 2);
    const resumedTools = llmRequests[1].filter((m) => m.role === 'tool');
    assert.deepEqual(resumedTools.map((m) => m.tool_call_id), ['call_dup_chat', 'call_dup_group']);
    assert.match(String(resumedTools[0].content), /ok-im_chat_list/);
    assert.match(String(resumedTools[1].content), /ok-im_group_list/);

    const pendingFinal = (await (await fetch(`${baseUrl}/api/agent/pending-auth`)).json()) as {
      pendingAuthRequests: unknown[];
    };
    assert.equal(pendingFinal.pendingAuthRequests.length, 0);
  });
});
