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
import { startStubMcpServer } from './helpers/mcp-stub.js';
import { startStubOAuthServer } from './helpers/oauth-stub.js';

describe('连接器测试台：接入 OpenAI 模型的网页对话测试', () => {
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

  async function makeTempStateFile(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-connector-chat-test-'));
    tempDirs.push(dir);
    return path.join(dir, 'state.json');
  }

  async function setupApp(options?: { now?: () => number }) {
    const socketAdapter = new FakeQingtuiSocketAdapter();
    const stateFilePath = await makeTempStateFile();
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

  async function configureAndAuthorizeConnector(params: {
    baseUrl: string;
    profileId: string;
    oauthStub: Awaited<ReturnType<typeof startStubOAuthServer>>;
    mcpEndpoint: string;
    llmBaseUrl: string;
    llmModel?: string;
    systemPrompt?: string;
    autoRefresh?: boolean;
  }): Promise<{ accessToken: string; refreshToken: string }> {
    const {
      baseUrl,
      profileId,
      oauthStub,
      mcpEndpoint,
      llmBaseUrl,
      llmModel = 'gpt-4o-mini',
      systemPrompt = '你是连接器网页测试助手。',
      autoRefresh = true,
    } = params;
    const redirectUri = `${baseUrl}/oauth/callback`;

    const putRes = await fetch(`${baseUrl}/api/config/profiles/${profileId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        preset: 'custom',
        assistant: {
          appid: 'assistant_connector_chat_01',
          appsecret: 'secret_connector_chat_01',
        },
        endpoints: {
          socketUrl: 'https://proxy.qa.example.com',
          openApiBaseUrl: 'https://open.qa.example.com',
          oauthIssuer: oauthStub.issuer,
          mcpEndpoint,
        },
        sourceClient: {
          clientId: 'source_client_test',
          clientSecret: 'source_secret_test',
          scope: 'mcp',
          resource: mcpEndpoint,
          redirectUri,
          tokenAuthMethod: 'client_secret_basic',
        },
        llm: {
          baseUrl: llmBaseUrl,
          apiKey: 'sk-connector-chat',
          model: llmModel,
          systemPrompt,
          timeoutMs: 15_000,
        },
        connectorSettings: {
          autoRefresh,
        },
      }),
    });
    assert.equal(putRes.status, 200);

    const startRes = await fetch(`${baseUrl}/api/connector/oauth/start`, { method: 'POST' });
    assert.equal(startRes.status, 200);
    const startBody = (await startRes.json()) as { state: string; codeChallenge: string };

    const code = oauthStub.issueAuthorizationCode({
      clientId: 'source_client_test',
      redirectUri,
      codeChallenge: startBody.codeChallenge,
      resource: mcpEndpoint,
      scope: 'mcp',
    });

    const cbRes = await fetch(
      `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(startBody.state)}`,
    );
    assert.equal(cbRes.status, 200);

    const statusRes = await fetch(`${baseUrl}/api/connector/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      tokens: { tokenState: { accessToken: string; refreshToken: string } | null };
    };
    assert.ok(statusBody.tokens.tokenState);
    return {
      accessToken: statusBody.tokens.tokenState.accessToken,
      refreshToken: statusBody.tokens.tokenState.refreshToken,
    };
  }

  it('复用 OpenAI 兼容模型配置与当前连接器用户身份令牌完成多轮对话与自动工具调用循环，并同步记录全链路观测事件', async () => {
    const currentTime = Date.UTC(2026, 7, 1, 10, 0, 0);

    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'contact_search',
          description: '搜索通讯录联系人',
          inputSchema: {
            keyword: z.string(),
          },
          handler: async (args) => ({
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  userId: 'u_lin_01',
                  name: '林晓',
                  dept: '平台研发部',
                  keyword: args.keyword,
                }),
              },
            ],
          }),
        },
        {
          name: 'calendar_list',
          description: '按用户 ID 查询日程',
          inputSchema: {
            userId: z.string(),
          },
          handler: async (args) => ({
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  userId: args.userId,
                  events: [{ title: '轻推 MCP 联调评审', time: '15:00' }],
                }),
              },
            ],
          }),
        },
      ],
    });
    stubServers.push(mcpStub);

    const oauthStub = await startStubOAuthServer({
      now: () => currentTime,
      expectedResource: mcpStub.endpoint,
    });
    stubServers.push(oauthStub);

    const llmRequests: Array<{
      authorization: string | undefined;
      model: string;
      messages: Array<{ role: string; content: string | null; name?: string }>;
      tools?: Array<{ type: string; function: { name: string } }>;
    }> = [];

    const openaiStub: StubHttpServer = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; content: string | null; name?: string }>;
          tools?: Array<{ type: string; function: { name: string } }>;
        };
        llmRequests.push({
          authorization: req.headers.authorization,
          model: parsed.model,
          messages: parsed.messages,
          tools: parsed.tools,
        });

        const toolMsgs = parsed.messages.filter((m) => m.role === 'tool');
        const lastUserMsg = [...parsed.messages].reverse().find((m) => m.role === 'user');

        // 第一轮提问：触发两轮组合工具调用 contact_search -> calendar_list -> 汇总回复
        if (lastUserMsg?.content === '帮我查林晓今天的日程') {
          if (toolMsgs.length === 0) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'chatcmpl-conn-1',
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
                          id: 'call_contact_1',
                          type: 'function',
                          function: {
                            name: 'contact_search',
                            arguments: JSON.stringify({ keyword: '林晓' }),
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
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'chatcmpl-conn-2',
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
                          id: 'call_cal_2',
                          type: 'function',
                          function: {
                            name: 'calendar_list',
                            arguments: JSON.stringify({ userId: 'u_lin_01' }),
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
              id: 'chatcmpl-conn-3',
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: {
                    role: 'assistant',
                    content: '已查到林晓（平台研发部）今天 15:00 有「轻推 MCP 联调评审」。',
                  },
                },
              ],
            }),
          );
          return;
        }

        // 第二轮追问：依赖第一轮内存上下文直接回答
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-conn-4',
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: '根据上一轮查询结果，林晓所在部门是平台研发部。',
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

    const { baseUrl, activeProfile } = await setupApp({ now: () => currentTime });
    const { accessToken } = await configureAndAuthorizeConnector({
      baseUrl,
      profileId: activeProfile.id,
      oauthStub,
      mcpEndpoint: mcpStub.endpoint,
      llmBaseUrl: `${openaiStub.baseUrl}/v1`,
      llmModel: 'gpt-4o-mini',
      systemPrompt: '你是连接器测试台模型助手。',
    });

    // 初始历史为空
    const initHistRes = await fetch(`${baseUrl}/api/connector/chat/history`);
    assert.equal(initHistRes.status, 200);
    const initHist = (await initHistRes.json()) as {
      profileId: string;
      maxTurns: number;
      turnCount: number;
      messages: unknown[];
    };
    assert.equal(initHist.profileId, activeProfile.id);
    assert.equal(initHist.maxTurns, 20);
    assert.equal(initHist.turnCount, 0);
    assert.deepEqual(initHist.messages, []);

    // 发送第一轮对话：触发 2 轮 MCP 工具调用并汇总回复
    const turn1Res = await fetch(`${baseUrl}/api/connector/chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '帮我查林晓今天的日程' }),
    });
    assert.equal(turn1Res.status, 200);
    const turn1 = (await turn1Res.json()) as {
      ok: boolean;
      status: string;
      replyText: string;
      model: string;
      roundsUsed: number;
      toolCount: number;
      toolCalls: Array<{
        round: number;
        toolName: string;
        arguments: Record<string, unknown>;
        ok: boolean;
        isError: boolean;
        errorCode: string | null;
        contentText: string;
      }>;
      authLinks: unknown[];
      history: { turnCount: number; messages: Array<{ role: string; content: string }> };
    };

    assert.equal(turn1.ok, true);
    assert.equal(turn1.status, 'completed');
    assert.match(turn1.replyText, /轻推 MCP 联调评审/);
    assert.equal(turn1.model, 'gpt-4o-mini');
    assert.equal(turn1.roundsUsed, 3);
    assert.equal(turn1.toolCount, 2);
    assert.equal(turn1.toolCalls.length, 2);
    assert.equal(turn1.toolCalls[0].toolName, 'contact_search');
    assert.deepEqual(turn1.toolCalls[0].arguments, { keyword: '林晓' });
    assert.equal(turn1.toolCalls[0].ok, true);
    assert.equal(turn1.toolCalls[1].toolName, 'calendar_list');
    assert.deepEqual(turn1.toolCalls[1].arguments, { userId: 'u_lin_01' });
    assert.equal(turn1.toolCalls[1].ok, true);
    assert.deepEqual(turn1.authLinks, []);
    assert.equal(turn1.history.turnCount, 1);
    assert.equal(turn1.history.messages.length, 2);

    // 验证 MCP 桩收到的全部调用均携带当前连接器用户身份令牌
    assert.equal(mcpStub.toolCalls.length, 2);
    assert.ok(mcpStub.toolCalls.every((c) => c.authorization === `Bearer ${accessToken}`));
    assert.ok(mcpStub.toolCalls.every((c) => c.meta === null));

    // 验证 OpenAI 收到了正确的 apiKey、systemPrompt 与 MCP 工具列表
    assert.equal(llmRequests.length, 3);
    assert.equal(llmRequests[0].authorization, 'Bearer sk-connector-chat');
    assert.equal(llmRequests[0].messages[0].role, 'system');
    assert.equal(llmRequests[0].messages[0].content, '你是连接器测试台模型助手。');
    assert.deepEqual(
      llmRequests[0].tools?.map((t) => t.function.name).sort(),
      ['calendar_list', 'contact_search'],
    );

    // 发送第二轮追问：确认携带了第一轮对话上下文
    const turn2Res = await fetch(`${baseUrl}/api/connector/chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '他在哪个部门？' }),
    });
    assert.equal(turn2Res.status, 200);
    const turn2 = (await turn2Res.json()) as {
      ok: boolean;
      replyText: string;
      history: { turnCount: number; messages: Array<{ role: string; content: string }> };
    };
    assert.equal(turn2.ok, true);
    assert.match(turn2.replyText, /平台研发部/);
    assert.equal(turn2.history.turnCount, 2);
    assert.equal(turn2.history.messages.length, 4);

    const turn2LlmReq = llmRequests[3];
    assert.deepEqual(
      turn2LlmReq.messages.map((m) => `${m.role}:${m.content}`),
      [
        'system:你是连接器测试台模型助手。',
        'user:帮我查林晓今天的日程',
        'assistant:已查到林晓（平台研发部）今天 15:00 有「轻推 MCP 联调评审」。',
        'user:他在哪个部门？',
      ],
    );

    // 验证全链路实时观测面板同时记录了连接器网页对话的 llm 与 mcp 事件
    const obsRes = await fetch(`${baseUrl}/api/events/history`);
    assert.equal(obsRes.status, 200);
    const obsBody = (await obsRes.json()) as { events: ObservabilityEvent[] };

    const connectorChatLlmEvents = obsBody.events.filter(
      (e) =>
        e.type === 'llm' &&
        (e.payload as Record<string, unknown>)?.source === 'connector_chat',
    );
    assert.ok(
      connectorChatLlmEvents.length >= 6,
      `预期至少记录 6 条连接器网页对话 llm 事件，实际 ${connectorChatLlmEvents.length}`,
    );
    assert.ok(connectorChatLlmEvents.every((e) => e.summary.includes('连接器网页对话')));

    const connectorChatMcpEvents = obsBody.events.filter(
      (e) =>
        e.type === 'mcp' &&
        (e.payload as Record<string, unknown>)?.channel === 'connector_chat',
    );
    assert.ok(
      connectorChatMcpEvents.length >= 4,
      `预期至少记录 4 条连接器网页对话 mcp 事件（含 tools/list 与 tools/call），实际 ${connectorChatMcpEvents.length}`,
    );
    assert.ok(
      connectorChatMcpEvents.every(
        (e) =>
          (e.payload as Record<string, unknown>)?.tokenSource === 'connector_user_token' &&
          e.summary.includes('连接器网页对话'),
      ),
    );
  });

  it('遇到 USER_NOT_AUTHORIZED 时在对话返回中透传可点击授权链接，外部补授权后继续对话重试成功，并强制遵守最大 20 轮工具调用上限', async () => {
    const currentTime = Date.UTC(2026, 7, 1, 11, 0, 0);
    let externalAuthGranted = false;

    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'approval_list',
          description: '查询用户待办审批单',
          inputSchema: {
            status: z.string(),
          },
          handler: async (args) => {
            if (!externalAuthGranted) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error_code: 'USER_NOT_AUTHORIZED',
                      message: '缺少审批单查询权限',
                      missing_permissions: ['approval:read'],
                      auth_url: 'https://qaqtopen.qingtui.com/h5/mcp-auth?req=req_chat_001',
                      auth_message:
                        '当前操作需要你的审批单查询授权，请前往轻推确认：https://qaqtopen.qingtui.com/h5/mcp-auth?req=req_chat_001',
                      first_auth: false,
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
                    status: args.status,
                    items: [{ id: 'AP-888', title: '服务器采购审批' }],
                  }),
                },
              ],
            };
          },
        },
        {
          name: 'loop_echo',
          description: '循环测试工具',
          inputSchema: { step: z.number() },
          handler: async (args) => ({
            content: [{ type: 'text', text: JSON.stringify({ step: args.step }) }],
          }),
        },
      ],
    });
    stubServers.push(mcpStub);

    const oauthStub = await startStubOAuthServer({
      now: () => currentTime,
      expectedResource: mcpStub.endpoint,
    });
    stubServers.push(oauthStub);

    let infiniteLoopCallCount = 0;
    const openaiStub: StubHttpServer = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; content: string | null }>;
        };
        const lastUser = [...parsed.messages].reverse().find((m) => m.role === 'user');
        const toolMsgs = parsed.messages.filter((m) => m.role === 'tool');

        // 场景 A：触发循环上限（每次都请求 tool_calls）
        if (lastUser?.content === '触发无限工具循环') {
          infiniteLoopCallCount += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `chatcmpl-loop-${infiniteLoopCallCount}`,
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
                        id: `call_loop_${infiniteLoopCallCount}`,
                        type: 'function',
                        function: {
                          name: 'loop_echo',
                          arguments: JSON.stringify({ step: infiniteLoopCallCount }),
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

        // 场景 B：审批单查询（首次缺授权 -> 用户授权后继续对话重试成功）
        if (toolMsgs.length === 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-auth-1',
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
                        id: 'call_approval_1',
                        type: 'function',
                        function: {
                          name: 'approval_list',
                          arguments: JSON.stringify({ status: 'pending' }),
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

        const latestToolContent = toolMsgs[toolMsgs.length - 1]?.content ?? '';
        const content = latestToolContent.includes('USER_NOT_AUTHORIZED')
          ? '查询待办审批单需要你的权限授权，请先点击下方授权链接完成确认，再告诉我继续重试。'
          : '已为你查到 1 条待办审批单：AP-888（服务器采购审批）。';

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-auth-final',
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content,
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

    const { baseUrl, activeProfile } = await setupApp({ now: () => currentTime });
    await configureAndAuthorizeConnector({
      baseUrl,
      profileId: activeProfile.id,
      oauthStub,
      mcpEndpoint: mcpStub.endpoint,
      llmBaseUrl: `${openaiStub.baseUrl}/v1`,
    });

    // 1. 首次查询触发 USER_NOT_AUTHORIZED：即便模型回复文本未原样粘贴 URL，结构化 authLinks 也必须透传可点击授权链接
    const res1 = await fetch(`${baseUrl}/api/connector/chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '帮我查待办审批单' }),
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as {
      ok: boolean;
      status: string;
      replyText: string;
      toolCalls: Array<{
        toolName: string;
        isError: boolean;
        errorCode: string | null;
        authRequired: { authUrl: string; missingPermissions: string[] } | null;
      }>;
      authLinks: Array<{
        toolName: string;
        authUrl: string;
        authMessage: string;
        missingPermissions: string[];
        firstAuth: boolean | null;
      }>;
      assistantMessage: { authLinks?: Array<{ authUrl: string }> };
    };
    assert.equal(body1.ok, true);
    assert.equal(body1.status, 'completed');
    assert.match(body1.replyText, /权限授权/);
    assert.equal(body1.toolCalls.length, 1);
    assert.equal(body1.toolCalls[0].toolName, 'approval_list');
    assert.equal(body1.toolCalls[0].isError, true);
    assert.equal(body1.toolCalls[0].errorCode, 'USER_NOT_AUTHORIZED');
    assert.equal(
      body1.toolCalls[0].authRequired?.authUrl,
      'https://qaqtopen.qingtui.com/h5/mcp-auth?req=req_chat_001',
    );
    assert.equal(body1.authLinks.length, 1);
    assert.equal(body1.authLinks[0].toolName, 'approval_list');
    assert.equal(
      body1.authLinks[0].authUrl,
      'https://qaqtopen.qingtui.com/h5/mcp-auth?req=req_chat_001',
    );
    assert.deepEqual(body1.authLinks[0].missingPermissions, ['approval:read']);
    assert.equal(body1.authLinks[0].firstAuth, false);
    assert.equal(
      body1.assistantMessage.authLinks?.[0]?.authUrl,
      'https://qaqtopen.qingtui.com/h5/mcp-auth?req=req_chat_001',
    );

    // 2. 模拟用户在轻推网页打开授权链接完成授权，随后在网页对话中继续提问重试
    externalAuthGranted = true;
    const res2 = await fetch(`${baseUrl}/api/connector/chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '我已完成授权，请重新查待办审批单' }),
    });
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as {
      ok: boolean;
      status: string;
      replyText: string;
      toolCalls: Array<{ toolName: string; ok: boolean; errorCode: string | null }>;
      authLinks: unknown[];
    };
    assert.equal(body2.ok, true);
    assert.equal(body2.status, 'completed');
    assert.match(body2.replyText, /服务器采购审批/);
    assert.equal(body2.toolCalls.length, 1);
    assert.equal(body2.toolCalls[0].ok, true);
    assert.equal(body2.toolCalls[0].errorCode, null);
    assert.deepEqual(body2.authLinks, []);

    // 3. 验证最大 20 轮工具调用循环上限
    const loopRes = await fetch(`${baseUrl}/api/connector/chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '触发无限工具循环' }),
    });
    assert.equal(loopRes.status, 200);
    const loopBody = (await loopRes.json()) as {
      ok: boolean;
      status: string;
      roundsUsed: number;
      errorCode: string | null;
      replyText: string;
      toolCalls: unknown[];
    };
    assert.equal(loopBody.status, 'max_rounds_exceeded');
    assert.equal(loopBody.roundsUsed, 20);
    assert.equal(loopBody.errorCode, 'MAX_TOOL_ROUNDS_EXCEEDED');
    assert.equal(loopBody.toolCalls.length, 20);
    assert.equal(infiniteLoopCallCount, 20);
    assert.match(loopBody.replyText, /20 轮/);
  });

  it('未完成 OAuth 授权返回清晰引导错误；关闭自动刷新遇 HTTP 401 优雅提示且不污染模型历史，开启自动刷新后自动续期成功', async () => {
    let currentTime = Date.UTC(2026, 7, 1, 12, 0, 0);
    let failToolCallWith401Once = false;

    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'doc_info',
          description: '查询文档详情',
          inputSchema: { docId: z.string() },
          handler: async (args) => ({
            content: [
              {
                type: 'text',
                text: JSON.stringify({ docId: args.docId, title: '连接器联调手册' }),
              },
            ],
          }),
        },
      ],
      authorize: ({ authorization }) => {
        const token = authorization?.startsWith('Bearer ')
          ? authorization.slice('Bearer '.length)
          : '';
        if (!token) {
          return { status: 401, wwwAuthenticate: 'Bearer error="invalid_token"' };
        }
        const parts = token.split('.');
        if (parts.length !== 3) {
          return { status: 401, wwwAuthenticate: 'Bearer error="invalid_token"' };
        }
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
          exp?: number;
        };
        if (!claims.exp || claims.exp * 1000 <= currentTime) {
          return {
            status: 401,
            wwwAuthenticate:
              'Bearer realm="qingtui-mcp", error="invalid_token", error_description="Access token expired"',
          };
        }
        return null;
      },
    });
    stubServers.push(mcpStub);

    const oauthStub = await startStubOAuthServer({
      now: () => currentTime,
      accessTokenTtlSeconds: 300,
      expectedResource: mcpStub.endpoint,
    });
    stubServers.push(oauthStub);

    const seenUserHistoryLengths: number[] = [];
    const openaiStub: StubHttpServer = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; content: string | null }>;
        };
        const toolMsgs = parsed.messages.filter((m) => m.role === 'tool');
        if (toolMsgs.length === 0) {
          seenUserHistoryLengths.push(parsed.messages.filter((m) => m.role === 'user').length);
          if (failToolCallWith401Once) {
            // 模拟 tools/list 刚成功但执行 tools/call 前令牌刚好过期
            failToolCallWith401Once = false;
            currentTime += 400_000;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-401-tool',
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
                        id: 'call_doc_1',
                        type: 'function',
                        function: {
                          name: 'doc_info',
                          arguments: JSON.stringify({ docId: 'doc_99' }),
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
            id: 'chatcmpl-401-final',
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: '文档标题是《连接器联调手册》。',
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

    const { baseUrl, activeProfile } = await setupApp({ now: () => currentTime });

    // 先配置 LLM 与 MCP，但尚未完成连接器 OAuth 授权
    await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoints: { oauthIssuer: oauthStub.issuer, mcpEndpoint: mcpStub.endpoint },
        llm: { baseUrl: `${openaiStub.baseUrl}/v1`, apiKey: 'sk-test', model: 'gpt-4o-mini' },
      }),
    });

    const noTokenRes = await fetch(`${baseUrl}/api/connector/chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '查文档' }),
    });
    assert.equal(noTokenRes.status, 400);
    const noTokenBody = (await noTokenRes.json()) as { error: { code: string; message: string } };
    assert.equal(noTokenBody.error.code, 'MISSING_CONNECTOR_TOKEN');
    assert.match(noTokenBody.error.message, /连接器授权/);

    // 完成 OAuth 授权，初始关闭自动刷新以测试 401
    const { refreshToken: rt1 } = await configureAndAuthorizeConnector({
      baseUrl,
      profileId: activeProfile.id,
      oauthStub,
      mcpEndpoint: mcpStub.endpoint,
      llmBaseUrl: `${openaiStub.baseUrl}/v1`,
      autoRefresh: false,
    });

    // 1. 模拟工具循环中途（tools/call 阶段）触发 HTTP 401
    failToolCallWith401Once = true;
    const mid401Res = await fetch(`${baseUrl}/api/connector/chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '中途401测试' }),
    });
    assert.equal(mid401Res.status, 200);
    const mid401 = (await mid401Res.json()) as {
      ok: boolean;
      status: string;
      isUnauthorized: boolean;
      errorCode: string | null;
      wwwAuthenticate: string | null;
      hint: string | null;
      history: { turnCount: number };
    };
    assert.equal(mid401.ok, false);
    assert.equal(mid401.status, 'token_expired');
    assert.equal(mid401.isUnauthorized, true);
    assert.equal(mid401.errorCode, 'HTTP_401');
    assert.match(mid401.wwwAuthenticate ?? '', /invalid_token/);
    assert.match(mid401.hint ?? '', /刷新令牌|重新发起连接器授权/);
    assert.equal(mid401.history.turnCount, 0, '失败的 401 轮次不应计入模型上下文记忆');

    // 2. 令牌已过期且自动刷新关闭：tools/list 阶段即触发 HTTP 401 优雅提示
    const list401Res = await fetch(`${baseUrl}/api/connector/chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '列表401测试' }),
    });
    assert.equal(list401Res.status, 200);
    const list401 = (await list401Res.json()) as {
      ok: boolean;
      status: string;
      isUnauthorized: boolean;
      errorCode: string | null;
      wwwAuthenticate: string | null;
      replyText: string;
      history: { turnCount: number };
    };
    assert.equal(list401.ok, false);
    assert.equal(list401.status, 'token_expired');
    assert.equal(list401.isUnauthorized, true);
    assert.equal(list401.errorCode, 'HTTP_401');
    assert.match(list401.wwwAuthenticate ?? '', /invalid_token/);
    assert.match(list401.replyText, /HTTP 401/);
    assert.equal(list401.history.turnCount, 0);
    assert.equal(oauthStub.tokenCalls.length, 1, '关闭自动刷新时不应调用 refresh_token');

    // 3. 开启自动刷新后再次发送消息：应自动轮换 refresh_token 并顺利完成工具调用与回复，且模型仅看到本轮有效提问
    const toggleRes = await fetch(`${baseUrl}/api/connector/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoRefresh: true }),
    });
    assert.equal(toggleRes.status, 200);

    const recoveredRes = await fetch(`${baseUrl}/api/connector/chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '请查文档 doc_99' }),
    });
    assert.equal(recoveredRes.status, 200);
    const recovered = (await recoveredRes.json()) as {
      ok: boolean;
      status: string;
      tokenRefreshed: boolean;
      replyText: string;
      history: { turnCount: number };
    };
    assert.equal(recovered.ok, true);
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.tokenRefreshed, true);
    assert.match(recovered.replyText, /连接器联调手册/);
    assert.equal(recovered.history.turnCount, 1);

    // 验证刷新轮换了 refresh_token
    assert.equal(oauthStub.tokenCalls.length, 2);
    assert.equal(oauthStub.tokenCalls[1].body.grant_type, 'refresh_token');
    assert.equal(oauthStub.tokenCalls[1].body.refresh_token, rt1);
    assert.notEqual(oauthStub.getCurrentRefreshToken(), rt1);

    // 验证之前的 401 展示消息未污染 OpenAI 上下文（本次请求中只有 1 条 user 消息）
    assert.equal(seenUserHistoryLengths[seenUserHistoryLengths.length - 1], 1);
  });

  it('连接器网页对话最多保留最近 20 轮内存历史，且与测试智能体 IM 会话历史及清空操作完全隔离', async () => {
    const currentTime = Date.UTC(2026, 7, 1, 13, 0, 0);
    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'ping_tool',
          description: '健康探测工具',
          inputSchema: {},
          handler: async () => ({ content: [{ type: 'text', text: 'pong' }] }),
        },
      ],
    });
    stubServers.push(mcpStub);

    const oauthStub = await startStubOAuthServer({
      now: () => currentTime,
      expectedResource: mcpStub.endpoint,
    });
    stubServers.push(oauthStub);

    const recordedConnectorLlmMessages: Array<Array<{ role: string; content: string | null }>> = [];
    const openaiStub: StubHttpServer = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; content: string | null }>;
        };
        const lastUser = [...parsed.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
        if (lastUser.startsWith('网页第')) {
          recordedConnectorLlmMessages.push(parsed.messages);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-iso-${Date.now()}`,
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: `应答:${lastUser}`,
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

    const { baseUrl, socketAdapter, activeProfile } = await setupApp({ now: () => currentTime });
    await configureAndAuthorizeConnector({
      baseUrl,
      profileId: activeProfile.id,
      oauthStub,
      mcpEndpoint: mcpStub.endpoint,
      llmBaseUrl: `${openaiStub.baseUrl}/v1`,
      systemPrompt: '系统提示',
    });

    // 1. 建立测试智能体 IM 单聊会话，写入 1 轮 IM 对话
    await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-im-iso-1',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open_im_user',
        msg_id: 'msg-im-iso-1',
        text: 'IM单聊消息',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 1);

    // 2. 在连接器网页对话中连续发送 22 轮消息，验证 20 轮上限且完全不含 IM 会话内容
    for (let i = 1; i <= 22; i += 1) {
      const res = await fetch(`${baseUrl}/api/connector/chat/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: `网页第${i}轮` }),
      });
      assert.equal(res.status, 200);
    }

    assert.equal(recordedConnectorLlmMessages.length, 22);
    const turn22Messages = recordedConnectorLlmMessages[21];
    assert.equal(
      turn22Messages.some((m) => m.content?.includes('IM单聊消息')),
      false,
      '连接器网页对话上下文绝不应混入 IM 会话消息',
    );
    const userContentsInTurn22 = turn22Messages
      .filter((m) => m.role === 'user')
      .map((m) => m.content);
    // 第 22 轮发给模型时，历史应最多保留最近 20 轮（网页第2轮~网页第21轮）+ 当前第 22 轮
    assert.equal(userContentsInTurn22.length, 21);
    assert.equal(userContentsInTurn22[0], '网页第2轮');
    assert.equal(userContentsInTurn22[20], '网页第22轮');

    const histBeforeClear = (await (await fetch(`${baseUrl}/api/connector/chat/history`)).json()) as {
      turnCount: number;
      maxTurns: number;
      messages: Array<{ role: string; content: string }>;
    };
    assert.equal(histBeforeClear.maxTurns, 20);
    assert.equal(histBeforeClear.turnCount, 20);
    assert.equal(histBeforeClear.messages.length, 40);
    assert.equal(histBeforeClear.messages[0].content, '网页第3轮');

    // 3. 清空连接器网页对话历史：连接器对话归零，但测试智能体 IM 会话完好无损
    const clearConnectorRes = await fetch(`${baseUrl}/api/connector/chat/history`, {
      method: 'DELETE',
    });
    assert.equal(clearConnectorRes.status, 200);
    const clearBody = (await clearConnectorRes.json()) as {
      clearedTurns: number;
      history: { turnCount: number; messages: unknown[] };
    };
    assert.equal(clearBody.clearedTurns, 20);
    assert.equal(clearBody.history.turnCount, 0);
    assert.deepEqual(clearBody.history.messages, []);

    const agentSessionsAfterClear = (await (
      await fetch(`${baseUrl}/api/agent/sessions`)
    ).json()) as { sessions: Array<{ sessionKey: string; turnCount: number }> };
    assert.equal(agentSessionsAfterClear.sessions.length, 1);
    assert.equal(agentSessionsAfterClear.sessions[0].sessionKey, 'direct:open_im_user');
    assert.equal(agentSessionsAfterClear.sessions[0].turnCount, 1);

    // 4. 反向验证：连接器再发 1 轮后清空 IM 全部会话，连接器网页对话不受影响
    const afterClearTurnRes = await fetch(`${baseUrl}/api/connector/chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '网页第23轮' }),
    });
    assert.equal(afterClearTurnRes.status, 200);

    const clearAgentRes = await fetch(`${baseUrl}/api/agent/sessions`, { method: 'DELETE' });
    assert.equal(clearAgentRes.status, 200);

    const connectorHistAfterAgentClear = (await (
      await fetch(`${baseUrl}/api/connector/chat/history`)
    ).json()) as { turnCount: number; messages: Array<{ content: string }> };
    assert.equal(connectorHistAfterAgentClear.turnCount, 1);
    assert.equal(connectorHistAfterAgentClear.messages[0].content, '网页第23轮');
  });

  it('通过 SSE 实时推送连接器网页对话的模型请求与 MCP 工具调用事件，并在前端提供网页对话子视图资源', async () => {
    const currentTime = Date.UTC(2026, 7, 1, 14, 0, 0);
    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'weather_lookup',
          description: '查询城市天气',
          inputSchema: { city: z.string() },
          handler: async (args) => ({
            content: [{ type: 'text', text: JSON.stringify({ city: args.city, weather: '晴' }) }],
          }),
        },
      ],
    });
    stubServers.push(mcpStub);

    const oauthStub = await startStubOAuthServer({
      now: () => currentTime,
      expectedResource: mcpStub.endpoint,
    });
    stubServers.push(oauthStub);

    const openaiStub: StubHttpServer = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; content: string | null }>;
        };
        const hasTool = parsed.messages.some((m) => m.role === 'tool');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (!hasTool) {
          res.end(
            JSON.stringify({
              id: 'chatcmpl-sse-1',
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
                        id: 'call_w_1',
                        type: 'function',
                        function: {
                          name: 'weather_lookup',
                          arguments: JSON.stringify({ city: '重庆' }),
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
        res.end(
          JSON.stringify({
            id: 'chatcmpl-sse-2',
            model: parsed.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: { role: 'assistant', content: '重庆今天晴。' },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    const { baseUrl, activeProfile } = await setupApp({ now: () => currentTime });
    await configureAndAuthorizeConnector({
      baseUrl,
      profileId: activeProfile.id,
      oauthStub,
      mcpEndpoint: mcpStub.endpoint,
      llmBaseUrl: `${openaiStub.baseUrl}/v1`,
    });

    const sseController = new AbortController();
    const sseEvents: ObservabilityEvent[] = [];

    try {
      const sseRes = await fetch(`${baseUrl}/api/events`, {
        headers: { Accept: 'text/event-stream' },
        signal: sseController.signal,
      });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';
      void (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            sseBuffer += decoder.decode(value, { stream: true });
            let idx = sseBuffer.indexOf('\n\n');
            while (idx !== -1) {
              const block = sseBuffer.slice(0, idx);
              sseBuffer = sseBuffer.slice(idx + 2);
              const lines = block.split('\n');
              const eventLine = lines.find((l) => l.startsWith('event:'));
              const dataLine = lines.find((l) => l.startsWith('data:'));
              if (eventLine?.includes('observability') && dataLine) {
                sseEvents.push(JSON.parse(dataLine.slice('data:'.length).trim()) as ObservabilityEvent);
              }
              idx = sseBuffer.indexOf('\n\n');
            }
          }
        } catch {
          // 忽略测试结束主动 abort
        }
      })();

      const chatRes = await fetch(`${baseUrl}/api/connector/chat/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: '重庆今天天气怎么样？' }),
      });
      assert.equal(chatRes.status, 200);

      await waitForCondition(
        () =>
          sseEvents.some(
            (e) =>
              e.type === 'llm' &&
              (e.payload as Record<string, unknown>)?.source === 'connector_chat' &&
              (e.payload as Record<string, unknown>)?.phase === 'response',
          ) &&
          sseEvents.some(
            (e) =>
              e.type === 'mcp' &&
              (e.payload as Record<string, unknown>)?.channel === 'connector_chat' &&
              (e.payload as Record<string, unknown>)?.operation === 'tools/call',
          ),
      );

      // 验证控制台静态资源包含连接器测试台「网页对话」子视图及核心交互文案
      const tabJsRes = await fetch(`${baseUrl}/js/tabs/connector.js`);
      assert.equal(tabJsRes.status, 200);
      const tabJs = await tabJsRes.text();
      assert.match(tabJs, /网页对话/);
      assert.match(tabJs, /清空对话/);
      assert.match(tabJs, /展开本轮 MCP 工具调用明细/);
      assert.match(tabJs, /打开授权链接/);
    } finally {
      sseController.abort();
    }
  });
});
