import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { z } from 'zod';
import { createApp, type AppInstance } from '../src/server/app.js';
import type { ObservabilityEvent } from '../src/observability/types.js';
import {
  FakeQingtuiSocketAdapter,
  startStubHttpServer,
  waitForCondition,
  type StubHttpServer,
} from './helpers/agent-fakes.js';
import { startStubMcpServer, type StubMcpServer } from './helpers/mcp-stub.js';
import { createUnsignedJwt, startStubOAuthServer, type StubOAuthServer } from './helpers/oauth-stub.js';

describe('测试智能体：轻推 MCP 工具调用与身份模式切换', () => {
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
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-agent-mcp-test-'));
    tempDirs.push(dir);
    return path.join(dir, 'state.json');
  }

  async function setupApp(options?: { now?: () => number }) {
    const socketAdapter = new FakeQingtuiSocketAdapter();
    const stateFilePath = await makeStatePath();
    const app = createApp({
      port: 0,
      stateFilePath,
      socketAdapter,
      now: options?.now,
    });
    apps.push(app);
    const { baseUrl } = await app.start();
    const activeProfile = app.configStore.getActiveProfile();
    return { app, baseUrl, socketAdapter, activeProfile };
  }

  it('默认 im_user_only 模式下提取并解码 event.user_token、调用无状态 Streamable HTTP MCP、映射 OpenAI tools，且群聊用户身份不传 _meta', async () => {
    const baseTime = Date.UTC(2026, 4, 1, 10, 0, 0);
    const userToken = createUnsignedJwt({
      sub: 'open_user_alice',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_mcp_01',
      domain_id: 'domain_ent_01',
      iat: Math.floor(baseTime / 1000),
      exp: Math.floor(baseTime / 1000) + 600,
    });

    const mcpStub: StubMcpServer = await startStubMcpServer({
      tools: [
        {
          name: 'calendar_list_events',
          description: '查询用户日程列表',
          inputSchema: {
            date: z.string().describe('日期 YYYY-MM-DD'),
          },
          handler: async (args) => ({
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  date: args.date,
                  events: [{ title: '需求评审', time: '14:00' }],
                }),
              },
            ],
          }),
        },
      ],
    });
    stubServers.push(mcpStub);

    const llmRequests: Array<{
      messages: Array<Record<string, unknown>>;
      tools?: Array<{ type: string; function: { name: string; description?: string } }>;
    }> = [];

    const openaiStub: StubHttpServer = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<Record<string, unknown>>;
          tools?: Array<{ type: string; function: { name: string; description?: string } }>;
        };
        llmRequests.push({ messages: parsed.messages, tools: parsed.tools });

        const hasToolResult = parsed.messages.some((m) => m.role === 'tool');
        if (!hasToolResult) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `chatcmpl-tool-${llmRequests.length}`,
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
                        id: 'call_cal_1',
                        type: 'function',
                        function: {
                          name: 'calendar_list_events',
                          arguments: JSON.stringify({ date: '2026-05-01' }),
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

        const toolMsg = [...parsed.messages].reverse().find((m) => m.role === 'tool');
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
                  content: `已查到日程：${String(toolMsg?.content ?? '')}`,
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

    const { baseUrl, socketAdapter, activeProfile } = await setupApp({ now: () => baseTime });

    await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: { appid: 'assistant_mcp_01', appsecret: 'secret_mcp_01' },
        endpoints: {
          socketUrl: 'https://proxy.qa.example.com',
          openApiBaseUrl: 'https://open.qa.example.com',
          mcpEndpoint: mcpStub.endpoint,
        },
        llm: {
          baseUrl: `${openaiStub.baseUrl}/v1`,
          apiKey: 'sk-mcp-test',
          model: 'gpt-4o-mini',
        },
      }),
    });
    await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });

    // 1. 单聊消息携带 event.user_token
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-mcp-direct-1',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_user_alice',
        msg_id: 'msg-mcp-d1',
        text: '帮我查今天日程',
        user_token: userToken,
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 1);

    // 确认模型收到了从 MCP tools/list 转换的 OpenAI tools 定义
    assert.equal(llmRequests.length, 2);
    assert.equal(llmRequests[0].tools?.length, 1);
    assert.equal(llmRequests[0].tools?.[0].function.name, 'calendar_list_events');

    // 确认 MCP 桩收到的是 Bearer userToken 且无群 _meta
    assert.equal(mcpStub.toolCalls.length, 1);
    assert.equal(mcpStub.toolCalls[0].toolName, 'calendar_list_events');
    assert.deepEqual(mcpStub.toolCalls[0].arguments, { date: '2026-05-01' });
    assert.equal(mcpStub.toolCalls[0].authorization, `Bearer ${userToken}`);
    assert.equal(mcpStub.toolCalls[0].meta?.['qingtui/channel_id'], undefined);

    // 确认回复送回单聊
    const directReply = socketAdapter.sentMessages[0];
    assert.equal(directReply.sendType, 'single');
    assert.ok(String((directReply.message.message as { content: string }).content).includes('需求评审'));

    // 2. 群聊 @助理 携带 event.user_token：在用户身份下绝不透传 _meta["qingtui/channel_id"]
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-mcp-group-user-1',
      event: {
        type: 'app_mention',
        chat_type: 'group',
        channel_id: 'ch_group_888',
        open_id: 'open_user_alice',
        msg_id: 'msg-mcp-g1',
        text: '群里查日程',
        user_token: userToken,
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 2);

    assert.equal(mcpStub.toolCalls.length, 2);
    assert.equal(mcpStub.toolCalls[1].authorization, `Bearer ${userToken}`);
    assert.equal(mcpStub.toolCalls[1].meta?.['qingtui/channel_id'], undefined);

    // 3. 验证 /api/agent/status 暴露最近入站 IM 用户身份令牌解码后的 claims 与过期倒计时
    const statusRes = await fetch(`${baseUrl}/api/agent/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      settings: { identityMode: string };
      lastInboundUserToken: {
        eventId: string | null;
        sessionKey: string;
        decoded: {
          valid: boolean;
          remainingSeconds: number | null;
          claims: {
            sub: string | null;
            identity: string | null;
            entry: string | null;
            app_id: string | null;
            domain_id: string | null;
          } | null;
        };
      } | null;
    };
    assert.equal(statusBody.settings.identityMode, 'im_user_only');
    assert.ok(statusBody.lastInboundUserToken);
    assert.equal(statusBody.lastInboundUserToken.decoded.valid, true);
    assert.equal(statusBody.lastInboundUserToken.decoded.claims?.sub, 'open_user_alice');
    assert.equal(statusBody.lastInboundUserToken.decoded.claims?.identity, 'user');
    assert.equal(statusBody.lastInboundUserToken.decoded.claims?.entry, 'im');
    assert.equal(statusBody.lastInboundUserToken.decoded.claims?.app_id, 'assistant_mcp_01');
    assert.equal(statusBody.lastInboundUserToken.decoded.claims?.domain_id, 'domain_ent_01');
    assert.equal(statusBody.lastInboundUserToken.decoded.remainingSeconds, 600);

    // 4. 验证观测面板完整记录 token、mcp 与 llm tool calls 轨迹
    const eventsBody = (await (await fetch(`${baseUrl}/api/events/history`)).json()) as {
      events: ObservabilityEvent[];
    };
    const tokenEvent = eventsBody.events.find(
      (e) =>
        e.type === 'token' &&
        (e.payload as { source?: string })?.source === 'im_user_token',
    );
    assert.ok(tokenEvent, '应记录入站用户身份令牌解码观测事件');

    const mcpCallEvent = eventsBody.events.find(
      (e) =>
        e.type === 'mcp' &&
        (e.payload as { operation?: string; toolName?: string })?.operation === 'tools/call' &&
        (e.payload as { toolName?: string })?.toolName === 'calendar_list_events',
    );
    assert.ok(mcpCallEvent, '应记录 MCP tools/call 观测事件');
    const mcpPayload = mcpCallEvent.payload as {
      identityMode: string;
      tokenSource: string;
      toolName: string;
      arguments: Record<string, unknown>;
      _meta: Record<string, unknown> | null;
      httpStatus: number;
      errorCode: string | null;
      raw: unknown;
    };
    assert.equal(mcpPayload.identityMode, 'im_user_only');
    assert.equal(mcpPayload.tokenSource, 'im_user_token');
    assert.equal(mcpPayload.toolName, 'calendar_list_events');
    assert.deepEqual(mcpPayload.arguments, { date: '2026-05-01' });
    assert.equal(mcpPayload._meta, null);
    assert.equal(mcpPayload.httpStatus, 200);
    assert.equal(mcpPayload.errorCode, null);
    assert.ok(mcpPayload.raw);

    const llmToolCallEvent = eventsBody.events.find(
      (e) =>
        e.type === 'llm' &&
        Array.isArray((e.payload as { toolCalls?: unknown[] })?.toolCalls) &&
        ((e.payload as { toolCalls?: unknown[] }).toolCalls?.length ?? 0) > 0,
    );
    assert.ok(llmToolCallEvent, '应记录大模型 tool calls 轨迹');
  });

  it('支持切换三种 MCP 身份模式、client_credentials 应用身份令牌缓存与提前 60 秒续取，以及仅群聊应用身份透传 _meta["qingtui/channel_id"]', async () => {
    let currentTime = Date.UTC(2026, 4, 1, 11, 0, 0);

    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'im_message_send',
          description: '以助理应用身份发送群公告',
          inputSchema: {
            content: z.string(),
          },
          handler: async (args, ctx) => ({
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  sent: true,
                  content: args.content,
                  channelMeta: ctx.meta?.['qingtui/channel_id'] ?? null,
                }),
              },
            ],
          }),
        },
      ],
    });
    stubServers.push(mcpStub);

    const oauthStub: StubOAuthServer = await startStubOAuthServer({
      assistantAppId: 'assistant_app_mode',
      assistantAppSecret: 'super-secret-app-credential',
      expectedResource: mcpStub.endpoint,
      appTokenTtlSeconds: 7200,
      now: () => currentTime,
    });
    stubServers.push(oauthStub);

    const openaiStub = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<Record<string, unknown>>;
          tools?: Array<{ function: { name: string } }>;
        };
        const hasToolResult = parsed.messages.some((m) => m.role === 'tool');
        if (!hasToolResult && parsed.tools && parsed.tools.length > 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-mode-call',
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
                        id: 'call_send_1',
                        type: 'function',
                        function: {
                          name: 'im_message_send',
                          arguments: JSON.stringify({ content: '测试通知' }),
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
        const toolMsg = [...parsed.messages].reverse().find((m) => m.role === 'tool');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-mode-done',
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: toolMsg ? `工具已执行：${String(toolMsg.content)}` : '无工具直接回复',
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

    const { baseUrl, socketAdapter, activeProfile } = await setupApp({
      now: () => currentTime,
    });

    await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: {
          appid: 'assistant_app_mode',
          appsecret: 'super-secret-app-credential',
        },
        endpoints: {
          socketUrl: 'https://proxy.qa.example.com',
          openApiBaseUrl: 'https://open.qa.example.com',
          oauthIssuer: oauthStub.issuer,
          mcpEndpoint: mcpStub.endpoint,
        },
        llm: {
          baseUrl: `${openaiStub.baseUrl}/v1`,
          apiKey: 'sk-mode-test',
          model: 'gpt-4o-mini',
        },
      }),
    });
    await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });

    const userToken = createUnsignedJwt({
      sub: 'open_user_bob',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_app_mode',
      domain_id: 'domain_ent_888',
      iat: Math.floor(currentTime / 1000),
      exp: Math.floor(currentTime / 1000) + 900,
    });

    // 1. 默认 im_user_only 模式下缺失 user_token：不回退应用身份，不请求 OAuth，不调用 MCP
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-mode-1',
      event: {
        type: 'message',
        open_id: 'open_user_bob',
        msg_id: 'msg-mode-1',
        text: '没有用户令牌的提问',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 1);
    assert.equal(oauthStub.tokenCalls.length, 0);
    assert.equal(mcpStub.toolCalls.length, 0);

    // 2. 切换至 im_user_with_app_fallback：
    const fallbackRes = await fetch(`${baseUrl}/api/agent/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identityMode: 'im_user_with_app_fallback' }),
    });
    assert.equal(fallbackRes.status, 200);

    // 2a. 群聊带 user_token：优先使用用户身份令牌，且不透传 _meta["qingtui/channel_id"]
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-mode-2a',
      event: {
        type: 'app_mention',
        chat_type: 'group',
        channel_id: 'ch_group_fallback',
        open_id: 'open_user_bob',
        msg_id: 'msg-mode-2a',
        text: '群聊带用户令牌',
        user_token: userToken,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 2);
    assert.equal(oauthStub.tokenCalls.length, 0);
    assert.equal(mcpStub.toolCalls.length, 1);
    assert.equal(mcpStub.toolCalls[0].authorization, `Bearer ${userToken}`);
    assert.equal(mcpStub.toolCalls[0].meta?.['qingtui/channel_id'], undefined);

    // 2b. 群聊缺失 user_token：自动回退应用身份令牌（client_credentials + resource），且必须透传 _meta["qingtui/channel_id"]
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-mode-2b',
      event: {
        type: 'app_mention',
        chat_type: 'group',
        channel_id: 'ch_group_fallback',
        open_id: 'open_user_bob',
        msg_id: 'msg-mode-2b',
        text: '群聊无用户令牌回退应用身份',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 3);
    assert.equal(oauthStub.tokenCalls.length, 1);
    assert.equal(oauthStub.tokenCalls[0].body.grant_type, 'client_credentials');
    assert.equal(oauthStub.tokenCalls[0].body.resource, mcpStub.endpoint);
    assert.equal(oauthStub.tokenCalls[0].clientAuth.clientId, 'assistant_app_mode');
    assert.equal(oauthStub.tokenCalls[0].clientAuth.clientSecret, 'super-secret-app-credential');

    assert.equal(mcpStub.toolCalls.length, 2);
    const firstAppAuthHeader = mcpStub.toolCalls[1].authorization;
    assert.ok(firstAppAuthHeader && firstAppAuthHeader !== `Bearer ${userToken}`);
    assert.equal(mcpStub.toolCalls[1].meta?.['qingtui/channel_id'], 'ch_group_fallback');

    // 3. 切换至 app_only：即使事件携带 user_token 也强制使用缓存中的应用身份令牌（单聊不透传 _meta）
    const appOnlyRes = await fetch(`${baseUrl}/api/agent/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identityMode: 'app_only' }),
    });
    assert.equal(appOnlyRes.status, 200);

    // 推进 1 小时（仍大于提前 60 秒阈值）：应命中缓存，不重新请求 OAuth
    currentTime += 3600 * 1000;
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-mode-3a',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_user_bob',
        msg_id: 'msg-mode-3a',
        text: '单聊强制应用身份',
        user_token: userToken,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 4);
    assert.equal(oauthStub.tokenCalls.length, 1, '应用身份令牌应命中缓存');
    assert.equal(mcpStub.toolCalls.length, 3);
    assert.equal(mcpStub.toolCalls[2].authorization, firstAppAuthHeader);
    assert.equal(mcpStub.toolCalls[2].meta?.['qingtui/channel_id'], undefined);

    // 4. 推进时钟至距离 7200s 过期剩余 59 秒（已进入提前 60 秒续取窗口）：应自动续取新应用身份令牌
    currentTime += 3541 * 1000;
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-mode-3b',
      event: {
        type: 'app_mention',
        chat_type: 'group',
        channel_id: 'ch_group_renew',
        open_id: 'open_user_bob',
        msg_id: 'msg-mode-3b',
        text: '续取应用身份令牌并群聊调用',
        user_token: userToken,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 5);
    assert.equal(oauthStub.tokenCalls.length, 2, '临近 60 秒内应自动续取新应用身份令牌');
    assert.equal(mcpStub.toolCalls.length, 4);
    assert.notEqual(mcpStub.toolCalls[3].authorization, firstAppAuthHeader);
    assert.equal(mcpStub.toolCalls[3].meta?.['qingtui/channel_id'], 'ch_group_renew');

    // 验证 /api/agent/status 展示应用身份令牌缓存快照，且观测事件不泄露 appsecret
    const statusBody = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
      appTokenCache: {
        cached: boolean;
        resource: string | null;
        remainingSeconds: number | null;
      };
    };
    assert.equal(statusBody.appTokenCache.cached, true);
    assert.equal(statusBody.appTokenCache.resource, mcpStub.endpoint);
    assert.equal(statusBody.appTokenCache.remainingSeconds, 7200);

    const historyBody = (await (await fetch(`${baseUrl}/api/events/history`)).json()) as {
      events: ObservabilityEvent[];
    };
    assert.equal(JSON.stringify(historyBody.events).includes('super-secret-app-credential'), false);
    const groupAppMcpEvent = historyBody.events.find(
      (e) =>
        e.type === 'mcp' &&
        (e.payload as { operation?: string; _meta?: Record<string, unknown> | null })?.operation ===
          'tools/call' &&
        (e.payload as { _meta?: Record<string, unknown> | null })?._meta?.['qingtui/channel_id'] ===
          'ch_group_renew',
    );
    assert.ok(groupAppMcpEvent, '观测面板应记录群聊应用身份透传的 _meta["qingtui/channel_id"]');
  });

  it('支持多轮 OpenAI 组合工具调用并在异常模型连续返回 tool_calls 时严格于第 20 轮中止', async () => {
    const baseTime = Date.UTC(2026, 4, 1, 12, 0, 0);
    const userToken = createUnsignedJwt({
      sub: 'open_user_loop',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_loop',
      domain_id: 'domain_loop',
      iat: Math.floor(baseTime / 1000),
      exp: Math.floor(baseTime / 1000) + 600,
    });

    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'lookup_user',
          description: '查询用户工号',
          inputSchema: { keyword: z.string() },
          handler: async (args) => ({
            content: [{ type: 'text', text: JSON.stringify({ empId: `E-${String(args.keyword)}` }) }],
          }),
        },
        {
          name: 'lookup_tasks',
          description: '按工号查询待办任务',
          inputSchema: { empId: z.string() },
          handler: async (args) => ({
            content: [
              {
                type: 'text',
                text: JSON.stringify({ empId: args.empId, tasks: ['完成联调', '提交周报'] }),
              },
            ],
          }),
        },
      ],
    });
    stubServers.push(mcpStub);

    let mode: 'multi_step' | 'infinite_loop' = 'multi_step';
    let loopLlmCalls = 0;

    const openaiStub = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; name?: string; content?: string | null }>;
        };

        if (mode === 'infinite_loop') {
          loopLlmCalls += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `chatcmpl-inf-${loopLlmCalls}`,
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
                        id: `call_inf_${loopLlmCalls}`,
                        type: 'function',
                        function: {
                          name: 'lookup_user',
                          arguments: JSON.stringify({ keyword: `step${loopLlmCalls}` }),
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

        const toolMsgs = parsed.messages.filter((m) => m.role === 'tool');
        if (toolMsgs.length === 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-step-1',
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
                        id: 'call_u1',
                        type: 'function',
                        function: {
                          name: 'lookup_user',
                          arguments: JSON.stringify({ keyword: 'alice' }),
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

        if (toolMsgs.length === 1) {
          const userInfo = JSON.parse(toolMsgs[0].content || '{}') as { empId: string };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-step-2',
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
                        id: 'call_t1',
                        type: 'function',
                        function: {
                          name: 'lookup_tasks',
                          arguments: JSON.stringify({ empId: userInfo.empId }),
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
            id: 'chatcmpl-step-3',
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: `组合查询完成：${toolMsgs[1].content}`,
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

    const { baseUrl, socketAdapter, activeProfile } = await setupApp({ now: () => baseTime });
    await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: { appid: 'assistant_loop', appsecret: 'secret_loop' },
        endpoints: {
          socketUrl: 'https://proxy.qa.example.com',
          openApiBaseUrl: 'https://open.qa.example.com',
          mcpEndpoint: mcpStub.endpoint,
        },
        llm: {
          baseUrl: `${openaiStub.baseUrl}/v1`,
          apiKey: 'sk-loop-test',
          model: 'gpt-4o-mini',
        },
      }),
    });
    await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });

    // 1. 两轮组合工具调用 -> 第 3 轮模型输出最终答案
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-multi-step',
      event: {
        type: 'message',
        open_id: 'open_user_loop',
        msg_id: 'msg-multi-step',
        text: '查一下 alice 的待办任务',
        user_token: userToken,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 1);
    assert.deepEqual(
      mcpStub.toolCalls.map((c) => c.toolName),
      ['lookup_user', 'lookup_tasks'],
    );
    assert.deepEqual(mcpStub.toolCalls[1].arguments, { empId: 'E-alice' });
    assert.ok(
      String((socketAdapter.sentMessages[0].message.message as { content: string }).content).includes(
        '提交周报',
      ),
    );

    // 2. 死循环模型每轮都返回 tool_calls -> 严格上限 20 轮中止并记录观测事件
    mode = 'infinite_loop';
    const toolCountBeforeInf = mcpStub.toolCalls.length;
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-infinite-loop',
      event: {
        type: 'message',
        open_id: 'open_user_loop',
        msg_id: 'msg-infinite-loop',
        text: '触发死循环上限测试',
        user_token: userToken,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 2);

    assert.equal(loopLlmCalls, 20);
    assert.equal(mcpStub.toolCalls.length - toolCountBeforeInf, 20);
    const limitReply = String(
      (socketAdapter.sentMessages[1].message.message as { content: string }).content,
    );
    assert.ok(limitReply.includes('20'));

    const llmEventsBody = (await (
      await fetch(`${baseUrl}/api/events/history?type=llm`)
    ).json()) as { events: ObservabilityEvent[] };
    assert.ok(
      llmEventsBody.events.some(
        (e) =>
          e.correlationId === 'evt-infinite-loop' &&
          (e.payload as { maxRoundsExceeded?: boolean })?.maxRoundsExceeded === true,
      ),
      '观测面板应记录达到最大工具调用轮数上限事件',
    );
  });

  it('统一解析 MCP 业务错误码（isError JSON）回传模型，并在遇到 HTTP 401（含 WWW-Authenticate）时记录错误并向用户明确提示令牌已过期', async () => {
    const baseTime = Date.UTC(2026, 4, 1, 13, 0, 0);
    const userToken = createUnsignedJwt({
      sub: 'open_user_err',
      identity: 'user',
      entry: 'im',
      app_id: 'assistant_err',
      domain_id: 'domain_err',
      iat: Math.floor(baseTime / 1000),
      exp: Math.floor(baseTime / 1000) + 60,
    });

    let mcpErrorMode: 'rate_limited' | 'user_not_authorized' | 'ok' = 'rate_limited';
    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'doc_search',
          description: '搜索文档',
          inputSchema: { q: z.string() },
          handler: async () => {
            if (mcpErrorMode === 'rate_limited') {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error_code: 'RATE_LIMITED',
                      message: '调用过于频繁，请 10 秒后再试',
                    }),
                  },
                ],
              };
            }
            if (mcpErrorMode === 'user_not_authorized') {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error_code: 'USER_NOT_AUTHORIZED',
                      message: '缺少文档读取权限',
                      missing_permissions: ['doc:read', 'space:list'],
                      auth_url: 'https://qaqtopen.qingtui.com/auth/req_123',
                      auth_message: '请点击授权链接完成授权：https://qaqtopen.qingtui.com/auth/req_123',
                      first_auth: true,
                    }),
                  },
                ],
              };
            }
            return {
              content: [{ type: 'text', text: JSON.stringify({ hits: [] }) }],
            };
          },
        },
      ],
    });
    stubServers.push(mcpStub);

    const oauthStub = await startStubOAuthServer({
      assistantAppId: 'assistant_err',
      assistantAppSecret: 'secret_err',
      expectedResource: mcpStub.endpoint,
      now: () => baseTime,
    });
    stubServers.push(oauthStub);

    let llmCalls = 0;
    const openaiStub = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        llmCalls += 1;
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; content?: string | null }>;
          tools?: unknown[];
        };
        const toolMsg = [...parsed.messages].reverse().find((m) => m.role === 'tool');
        if (!toolMsg && parsed.tools && parsed.tools.length > 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `chatcmpl-err-call-${llmCalls}`,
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
                        id: `call_doc_${llmCalls}`,
                        type: 'function',
                        function: {
                          name: 'doc_search',
                          arguments: JSON.stringify({ q: '规范' }),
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
            id: `chatcmpl-err-reply-${llmCalls}`,
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: `模型已收到工具错误并答复：${toolMsg?.content ?? ''}`,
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

    const { baseUrl, socketAdapter, activeProfile } = await setupApp({ now: () => baseTime });
    await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: { appid: 'assistant_err', appsecret: 'secret_err' },
        endpoints: {
          socketUrl: 'https://proxy.qa.example.com',
          openApiBaseUrl: 'https://open.qa.example.com',
          oauthIssuer: oauthStub.issuer,
          mcpEndpoint: mcpStub.endpoint,
        },
        llm: {
          baseUrl: `${openaiStub.baseUrl}/v1`,
          apiKey: 'sk-err-test',
          model: 'gpt-4o-mini',
        },
      }),
    });
    await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });

    // 1. 业务错误码 RATE_LIMITED：回传模型生成回复，观测记录 errorCode
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-err-rate',
      event: {
        type: 'message',
        open_id: 'open_user_err',
        msg_id: 'msg-err-rate',
        text: '搜索接口规范',
        user_token: userToken,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 1);
    assert.ok(
      String((socketAdapter.sentMessages[0].message.message as { content: string }).content).includes(
        'RATE_LIMITED',
      ),
    );

    // 2. 业务错误码 USER_NOT_AUTHORIZED：完整解析 missing_permissions / auth_url / auth_message / first_auth
    mcpErrorMode = 'user_not_authorized';
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-err-unauth',
      event: {
        type: 'message',
        open_id: 'open_user_err',
        msg_id: 'msg-err-unauth',
        text: '搜索内部规范',
        user_token: userToken,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 2);

    const mcpEventsAfterBizErr = (await (
      await fetch(`${baseUrl}/api/events/history?type=mcp`)
    ).json()) as { events: ObservabilityEvent[] };

    const unauthEvent = mcpEventsAfterBizErr.events.find(
      (e) =>
        e.correlationId === 'evt-err-unauth' &&
        (e.payload as { operation?: string })?.operation === 'tools/call',
    );
    assert.ok(unauthEvent);
    const unauthDetail = (
      unauthEvent.payload as {
        errorCode: string;
        errorDetail: {
          error_code: string;
          message: string;
          missing_permissions: string[];
          auth_url: string;
          auth_message: string;
          first_auth: boolean;
        };
      }
    );
    assert.equal(unauthDetail.errorCode, 'USER_NOT_AUTHORIZED');
    assert.deepEqual(unauthDetail.errorDetail.missing_permissions, ['doc:read', 'space:list']);
    assert.equal(unauthDetail.errorDetail.auth_url, 'https://qaqtopen.qingtui.com/auth/req_123');
    assert.ok(unauthDetail.errorDetail.auth_message.includes('https://qaqtopen.qingtui.com/auth/req_123'));
    assert.equal(unauthDetail.errorDetail.first_auth, true);

    // 3. HTTP 401 发生在 tools/list 阶段（令牌过期）：明确记录 WWW-Authenticate 并告知用户令牌已过期需重新提问
    const llmCallsBefore401List = llmCalls;
    mcpStub.setAuthorize(() => ({
      status: 401,
      wwwAuthenticate: 'Bearer error="invalid_token", error_description="IM user token expired"',
      body: { error: 'invalid_token' },
    }));

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-err-401-list',
      event: {
        type: 'message',
        open_id: 'open_user_err',
        msg_id: 'msg-err-401-list',
        text: '用过期令牌提问',
        user_token: userToken,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 3);
    assert.equal(llmCalls, llmCallsBefore401List, 'tools/list 返回 401 时不应继续调用大模型');
    const list401Reply = String(
      (socketAdapter.sentMessages[2].message.message as { content: string }).content,
    );
    assert.ok(list401Reply.includes('过期') || list401Reply.includes('401'));
    assert.ok(list401Reply.includes('重新'));

    // 4. HTTP 401 发生在 tools/call 阶段：中断工具循环并告知用户令牌已过期需重新提问
    mcpStub.setAuthorize(({ rpcMethod }) => {
      if (rpcMethod === 'tools/call') {
        return {
          status: 401,
          wwwAuthenticate: 'Bearer error="invalid_token", error_description="Expired mid-flight"',
          body: { error: 'invalid_token' },
        };
      }
      return null;
    });

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-err-401-call',
      event: {
        type: 'message',
        open_id: 'open_user_err',
        msg_id: 'msg-err-401-call',
        text: '调用中途令牌过期',
        user_token: userToken,
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 4);
    const call401Reply = String(
      (socketAdapter.sentMessages[3].message.message as { content: string }).content,
    );
    assert.ok(call401Reply.includes('过期') || call401Reply.includes('401'));
    assert.ok(call401Reply.includes('重新'));

    const allMcpEvents = (await (
      await fetch(`${baseUrl}/api/events/history?type=mcp`)
    ).json()) as { events: ObservabilityEvent[] };

    const list401Event = allMcpEvents.events.find((e) => e.correlationId === 'evt-err-401-list');
    assert.ok(list401Event);
    assert.equal((list401Event.payload as { httpStatus: number }).httpStatus, 401);
    assert.ok(
      String((list401Event.payload as { wwwAuthenticate: string }).wwwAuthenticate).includes(
        'invalid_token',
      ),
    );

    const call401Event = allMcpEvents.events.find(
      (e) =>
        e.correlationId === 'evt-err-401-call' &&
        (e.payload as { operation?: string })?.operation === 'tools/call',
    );
    assert.ok(call401Event);
    assert.equal((call401Event.payload as { httpStatus: number }).httpStatus, 401);
    assert.ok(
      String((call401Event.payload as { wwwAuthenticate: string }).wwwAuthenticate).includes(
        'Expired mid-flight',
      ),
    );

    // 5. 应用身份模式下遭遇 HTTP 401：应清除本地应用身份令牌缓存，以便下次重新换取
    await fetch(`${baseUrl}/api/agent/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identityMode: 'app_only' }),
    });
    mcpStub.setAuthorize(() => ({
      status: 401,
      wwwAuthenticate: 'Bearer error="invalid_token", error_description="App token revoked"',
    }));

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-err-401-app',
      event: {
        type: 'message',
        open_id: 'open_user_err',
        msg_id: 'msg-err-401-app',
        text: '应用身份遇到 401',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 5);

    const statusAfterApp401 = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
      appTokenCache: { cached: boolean };
    };
    assert.equal(statusAfterApp401.appTokenCache.cached, false, '应用身份 401 后应自动清理本地令牌缓存');
  });

  it('提供控制台测试智能体身份模式切换与 IM 用户身份令牌/应用身份令牌状态视图，并支持手动清理应用身份令牌缓存', async () => {
    const baseTime = Date.UTC(2026, 4, 1, 15, 0, 0);
    const mcpStub = await startStubMcpServer({ tools: [] });
    stubServers.push(mcpStub);

    const oauthStub = await startStubOAuthServer({
      assistantAppId: 'assistant_ui',
      assistantAppSecret: 'secret_ui',
      expectedResource: mcpStub.endpoint,
      now: () => baseTime,
    });
    stubServers.push(oauthStub);

    const openaiStub = await startStubHttpServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-ui',
            model: 'gpt-4o-mini',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    const { baseUrl, socketAdapter, activeProfile } = await setupApp({ now: () => baseTime });
    await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: { appid: 'assistant_ui', appsecret: 'secret_ui' },
        endpoints: {
          socketUrl: 'https://proxy.qa.example.com',
          openApiBaseUrl: 'https://open.qa.example.com',
          oauthIssuer: oauthStub.issuer,
          mcpEndpoint: mcpStub.endpoint,
        },
        llm: {
          baseUrl: `${openaiStub.baseUrl}/v1`,
          apiKey: 'sk-ui',
          model: 'gpt-4o-mini',
        },
      }),
    });
    await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });
    await fetch(`${baseUrl}/api/agent/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identityMode: 'app_only' }),
    });

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-ui-cache',
      event: {
        type: 'message',
        open_id: 'open_ui',
        msg_id: 'msg-ui-1',
        text: '触发缓存应用令牌',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 1);

    const beforeClear = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
      appTokenCache: { cached: boolean };
    };
    assert.equal(beforeClear.appTokenCache.cached, true);

    const clearRes = await fetch(`${baseUrl}/api/agent/app-token`, { method: 'DELETE' });
    assert.equal(clearRes.status, 200);
    const afterClear = (await clearRes.json()) as { appTokenCache: { cached: boolean } };
    assert.equal(afterClear.appTokenCache.cached, false);

    // 验证「测试智能体」前端模块包含 MCP 身份模式切换与令牌解码视图
    const agentJsRes = await fetch(`${baseUrl}/js/tabs/agent.js`);
    assert.equal(agentJsRes.status, 200);
    const agentJsText = await agentJsRes.text();
    assert.ok(agentJsText.includes('im_user_only'));
    assert.ok(agentJsText.includes('im_user_with_app_fallback'));
    assert.ok(agentJsText.includes('app_only'));
    assert.ok(agentJsText.includes('仅用户身份令牌'));
    assert.ok(agentJsText.includes('应用身份令牌'));
    assert.ok(agentJsText.includes('domain_id'));
    assert.ok(agentJsText.includes('qingtui/channel_id'));
  });
});
