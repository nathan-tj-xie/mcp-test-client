import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { z } from 'zod';
import { createApp } from '../src/server/app.js';
import type { ObservabilityEvent } from '../src/observability/types.js';
import { startStubMcpServer } from './helpers/mcp-stub.js';
import { startStubOAuthServer } from './helpers/oauth-stub.js';

describe('连接器测试台：原始 MCP 工具调试与外部补授权重试', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempStateFile(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-connector-debug-test-'));
    tempDirs.push(dir);
    return path.join(dir, 'state.json');
  }

  async function configureAndAuthorizeConnector(params: {
    baseUrl: string;
    profileId: string;
    oauthStub: Awaited<ReturnType<typeof startStubOAuthServer>>;
    mcpEndpoint: string;
    autoRefresh?: boolean;
  }): Promise<{ accessToken: string; refreshToken: string }> {
    const { baseUrl, profileId, oauthStub, mcpEndpoint, autoRefresh = true } = params;
    const redirectUri = `${baseUrl}/oauth/callback`;

    const putRes = await fetch(`${baseUrl}/api/config/profiles/${profileId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        preset: 'custom',
        endpoints: {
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

  it('使用连接器用户身份令牌拉取 MCP 工具列表（含描述与 JSON Schema），并在观测面板标明来源为连接器用户身份令牌', async () => {
    const currentTime = Date.UTC(2026, 6, 1, 9, 0, 0);
    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'contact_search',
          description: '按关键字搜索企业通讯录联系人',
          inputSchema: {
            keyword: z.string().describe('姓名或工号关键字'),
            limit: z.number().int().optional(),
          },
          handler: async () => ({
            content: [{ type: 'text', text: JSON.stringify({ items: [] }) }],
          }),
        },
        {
          name: 'calendar_list',
          description: '查询用户日程列表',
          inputSchema: {
            date: z.string(),
          },
          handler: async () => ({
            content: [{ type: 'text', text: JSON.stringify({ events: [] }) }],
          }),
        },
      ],
    });
    const oauthStub = await startStubOAuthServer({
      now: () => currentTime,
      expectedResource: mcpStub.endpoint,
    });
    const stateFilePath = await makeTempStateFile();
    const app = createApp({
      port: 0,
      stateFilePath,
      now: () => currentTime,
    });

    try {
      const { baseUrl } = await app.start();
      const profile = app.configStore.getActiveProfile();

      // 未完成连接器授权前调用 tools/list 应返回 400 明确错误
      const missingTokenRes = await fetch(`${baseUrl}/api/connector/mcp/tools/list`, {
        method: 'POST',
      });
      assert.equal(missingTokenRes.status, 400);
      const missingBody = (await missingTokenRes.json()) as { error: { code: string } };
      assert.equal(missingBody.error.code, 'MISSING_CONNECTOR_TOKEN');

      // 完成连接器授权后拉取工具列表
      const { accessToken } = await configureAndAuthorizeConnector({
        baseUrl,
        profileId: profile.id,
        oauthStub,
        mcpEndpoint: mcpStub.endpoint,
      });

      const listRes = await fetch(`${baseUrl}/api/connector/mcp/tools/list`, {
        method: 'POST',
      });
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as {
        ok: boolean;
        endpoint: string;
        tokenSource: string;
        tokenSourceLabel: string;
        tokenRefreshed: boolean;
        httpStatus: number;
        tools: Array<{
          name: string;
          description?: string;
          inputSchema: { properties?: Record<string, unknown>; required?: string[] };
        }>;
      };

      assert.equal(listBody.ok, true);
      assert.equal(listBody.endpoint, mcpStub.endpoint);
      assert.equal(listBody.tokenSource, 'connector_user_token');
      assert.equal(listBody.tokenSourceLabel, '连接器用户身份令牌');
      assert.equal(listBody.tokenRefreshed, false);
      assert.equal(listBody.httpStatus, 200);
      assert.equal(listBody.tools.length, 2);

      const contactTool = listBody.tools.find((t) => t.name === 'contact_search');
      assert.ok(contactTool);
      assert.equal(contactTool.description, '按关键字搜索企业通讯录联系人');
      assert.ok(contactTool.inputSchema.properties?.keyword);
      assert.ok(contactTool.inputSchema.required?.includes('keyword'));

      // 验证 MCP 桩收到了连接器用户身份令牌 Bearer 头
      const postRequests = mcpStub.httpRequests.filter((r) => r.method === 'POST');
      assert.ok(postRequests.length >= 2);
      assert.ok(postRequests.every((r) => r.authorization === `Bearer ${accessToken}`));

      // 验证观测面板同步记录了 mcp 事件且明确标明来源为连接器用户身份令牌
      const obsRes = await fetch(`${baseUrl}/api/events/history?type=mcp`);
      assert.equal(obsRes.status, 200);
      const obsBody = (await obsRes.json()) as { events: ObservabilityEvent[] };
      const listEvt = obsBody.events.find(
        (evt) => (evt.payload as Record<string, unknown>)?.operation === 'tools/list',
      );
      assert.ok(listEvt, '应记录连接器 tools/list 观测事件');
      assert.match(listEvt.summary, /连接器用户身份令牌/);
      const payload = listEvt.payload as Record<string, unknown>;
      assert.equal(payload.tokenSource, 'connector_user_token');
      assert.equal(payload.sourceLabel, '连接器用户身份令牌');
      assert.equal(payload.httpStatus, 200);
    } finally {
      await app.close();
      await oauthStub.close();
      await mcpStub.close();
    }
  });

  it('使用连接器用户身份令牌执行 MCP 工具调用并结构化返回结果，校验入参并推送观测事件', async () => {
    const currentTime = Date.UTC(2026, 6, 1, 9, 30, 0);
    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'contact_search',
          description: '搜索通讯录联系人',
          inputSchema: {
            keyword: z.string(),
            limit: z.number().int().optional(),
          },
          handler: async (args) => ({
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  matched: [{ name: '张明', dept: '研发中心', keyword: args.keyword }],
                  limit: args.limit ?? 10,
                }),
              },
            ],
          }),
        },
      ],
    });
    const oauthStub = await startStubOAuthServer({
      now: () => currentTime,
      expectedResource: mcpStub.endpoint,
    });
    const stateFilePath = await makeTempStateFile();
    const app = createApp({
      port: 0,
      stateFilePath,
      now: () => currentTime,
    });

    try {
      const { baseUrl } = await app.start();
      const profile = app.configStore.getActiveProfile();
      const { accessToken } = await configureAndAuthorizeConnector({
        baseUrl,
        profileId: profile.id,
        oauthStub,
        mcpEndpoint: mcpStub.endpoint,
      });

      // 参数校验：缺少工具名返回 400
      const invalidRes = await fetch(`${baseUrl}/api/connector/mcp/tools/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '', arguments: {} }),
      });
      assert.equal(invalidRes.status, 400);

      // 正常调用工具
      const callRes = await fetch(`${baseUrl}/api/connector/mcp/tools/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'contact_search',
          arguments: { keyword: '张明', limit: 5 },
        }),
      });
      assert.equal(callRes.status, 200);
      const callBody = (await callRes.json()) as {
        ok: boolean;
        toolName: string;
        arguments: Record<string, unknown>;
        tokenSource: string;
        tokenSourceLabel: string;
        tokenRefreshed: boolean;
        httpStatus: number;
        isError: boolean;
        isUnauthorized: boolean;
        errorCode: string | null;
        contentText: string;
        raw: unknown;
      };

      assert.equal(callBody.ok, true);
      assert.equal(callBody.toolName, 'contact_search');
      assert.deepEqual(callBody.arguments, { keyword: '张明', limit: 5 });
      assert.equal(callBody.tokenSource, 'connector_user_token');
      assert.equal(callBody.tokenSourceLabel, '连接器用户身份令牌');
      assert.equal(callBody.tokenRefreshed, false);
      assert.equal(callBody.httpStatus, 200);
      assert.equal(callBody.isError, false);
      assert.equal(callBody.isUnauthorized, false);
      assert.equal(callBody.errorCode, null);
      assert.match(callBody.contentText, /张明/);
      assert.ok(callBody.raw);

      assert.equal(mcpStub.toolCalls.length, 1);
      assert.equal(mcpStub.toolCalls[0].toolName, 'contact_search');
      assert.deepEqual(mcpStub.toolCalls[0].arguments, { keyword: '张明', limit: 5 });
      assert.equal(mcpStub.toolCalls[0].authorization, `Bearer ${accessToken}`);
      assert.equal(mcpStub.toolCalls[0].meta, null);

      const obsRes = await fetch(`${baseUrl}/api/events/history?type=mcp`);
      const obsBody = (await obsRes.json()) as { events: ObservabilityEvent[] };
      const callEvt = obsBody.events.find(
        (evt) => (evt.payload as Record<string, unknown>)?.operation === 'tools/call',
      );
      assert.ok(callEvt, '应记录连接器 tools/call 观测事件');
      assert.match(callEvt.summary, /连接器用户身份令牌/);
      assert.match(callEvt.summary, /contact_search/);
      const evtPayload = callEvt.payload as Record<string, unknown>;
      assert.equal(evtPayload.tokenSource, 'connector_user_token');
      assert.equal(evtPayload.sourceLabel, '连接器用户身份令牌');
      assert.equal(evtPayload.toolName, 'contact_search');
      assert.deepEqual(evtPayload.arguments, { keyword: '张明', limit: 5 });
      assert.equal(evtPayload.httpStatus, 200);
      assert.equal(evtPayload.isError, false);
    } finally {
      await app.close();
      await oauthStub.close();
      await mcpStub.close();
    }
  });

  it('关闭自动刷新时过期令牌触发 HTTP 401 清晰提示，开启自动刷新后调用自动续期轮换令牌并重试成功', async () => {
    let currentTime = Date.UTC(2026, 6, 1, 10, 0, 0);
    const validTokens = new Map<string, number>();

    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'doc_query',
          description: '查询云文档',
          inputSchema: { docId: z.string() },
          handler: async (args) => ({
            content: [{ type: 'text', text: JSON.stringify({ docId: args.docId, title: '架构设计' }) }],
          }),
        },
      ],
      authorize: ({ authorization }) => {
        const token = authorization?.startsWith('Bearer ')
          ? authorization.slice('Bearer '.length)
          : '';
        const expMs = validTokens.get(token);
        if (!expMs || expMs <= currentTime) {
          return {
            status: 401,
            wwwAuthenticate:
              'Bearer realm="qingtui-mcp", error="invalid_token", error_description="Access token expired"',
            body: { error: 'invalid_token', message: 'Access token expired' },
          };
        }
        return null;
      },
    });

    const oauthStub = await startStubOAuthServer({
      now: () => currentTime,
      accessTokenTtlSeconds: 300,
      expectedResource: mcpStub.endpoint,
    });
    const stateFilePath = await makeTempStateFile();
    const app = createApp({
      port: 0,
      stateFilePath,
      now: () => currentTime,
    });

    try {
      const { baseUrl } = await app.start();
      const profile = app.configStore.getActiveProfile();

      // 初始关闭自动刷新，方便验证自然过期触发 HTTP 401
      const { accessToken: token1, refreshToken: rt1 } = await configureAndAuthorizeConnector({
        baseUrl,
        profileId: profile.id,
        oauthStub,
        mcpEndpoint: mcpStub.endpoint,
        autoRefresh: false,
      });
      validTokens.set(token1, currentTime + 300_000);

      // 推进时钟使令牌过期（+310s）
      currentTime += 310_000;

      // 1. 关闭自动刷新时，调用 tools/call 应直接以旧令牌访问 MCP 并返回结构化 HTTP 401 提示
      const res401 = await fetch(`${baseUrl}/api/connector/mcp/tools/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'doc_query', arguments: { docId: 'doc_42' } }),
      });
      assert.equal(res401.status, 200);
      const body401 = (await res401.json()) as {
        ok: boolean;
        httpStatus: number;
        isError: boolean;
        isUnauthorized: boolean;
        wwwAuthenticate: string | null;
        errorCode: string | null;
        hint: string | null;
        tokenRefreshed: boolean;
      };
      assert.equal(body401.ok, false);
      assert.equal(body401.httpStatus, 401);
      assert.equal(body401.isError, true);
      assert.equal(body401.isUnauthorized, true);
      assert.match(body401.wwwAuthenticate ?? '', /invalid_token/);
      assert.equal(body401.errorCode, 'HTTP_401');
      assert.match(body401.hint ?? '', /刷新令牌|重新发起连接器授权/);
      assert.equal(body401.tokenRefreshed, false);
      assert.equal(oauthStub.tokenCalls.length, 1, '关闭自动刷新时不应向 OAuth 发起刷新');

      // 2. 开启自动刷新开关后，重试同一次 tools/call：应自动刷新并轮换 refresh_token，随后调用成功
      const enableRes = await fetch(`${baseUrl}/api/connector/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoRefresh: true }),
      });
      assert.equal(enableRes.status, 200);

      // 让 MCP 桩认可由 OAuth 桩最新签发的新令牌（动态解析 JWT exp 验证）
      mcpStub.setAuthorize(({ authorization }) => {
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
            wwwAuthenticate: 'Bearer error="invalid_token", error_description="Expired"',
          };
        }
        return null;
      });

      const retryRes = await fetch(`${baseUrl}/api/connector/mcp/tools/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'doc_query', arguments: { docId: 'doc_42' } }),
      });
      assert.equal(retryRes.status, 200);
      const retryBody = (await retryRes.json()) as {
        ok: boolean;
        httpStatus: number;
        isError: boolean;
        tokenRefreshed: boolean;
        contentText: string;
      };
      assert.equal(retryBody.ok, true);
      assert.equal(retryBody.httpStatus, 200);
      assert.equal(retryBody.isError, false);
      assert.equal(retryBody.tokenRefreshed, true);
      assert.match(retryBody.contentText, /架构设计/);

      assert.equal(oauthStub.tokenCalls.length, 2);
      assert.equal(oauthStub.tokenCalls[1].body.grant_type, 'refresh_token');
      assert.equal(oauthStub.tokenCalls[1].body.refresh_token, rt1);
      assert.equal(oauthStub.tokenCalls[1].body.resource, mcpStub.endpoint);
      assert.notEqual(oauthStub.getCurrentRefreshToken(), rt1);

      // 3. 临近过期（剩余 30s < 60s）时调用 tools/list，应提前自动续期并成功返回
      currentTime += 270_000;
      const listAfterNearExpiry = await fetch(`${baseUrl}/api/connector/mcp/tools/list`, {
        method: 'POST',
      });
      assert.equal(listAfterNearExpiry.status, 200);
      const listBody = (await listAfterNearExpiry.json()) as {
        ok: boolean;
        tokenRefreshed: boolean;
        tools: Array<{ name: string }>;
      };
      assert.equal(listBody.ok, true);
      assert.equal(listBody.tokenRefreshed, true);
      assert.equal(listBody.tools.length, 1);
      assert.equal(oauthStub.tokenCalls.length, 3);
    } finally {
      await app.close();
      await oauthStub.close();
      await mcpStub.close();
    }
  });

  it('结构化解析 RATE_LIMITED / IDENTITY_NOT_SUPPORTED / USER_NOT_IN_VISIBLE_SCOPE，以及 USER_NOT_AUTHORIZED 返回授权链接并在外部补授权后原参数重试成功', async () => {
    const currentTime = Date.UTC(2026, 6, 1, 11, 0, 0);
    let externalAuthGranted = false;

    const mcpStub = await startStubMcpServer({
      tools: [
        {
          name: 'rate_limited_tool',
          description: '触发频次限制测试工具',
          inputSchema: { query: z.string() },
          handler: async () => ({
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error_code: 'RATE_LIMITED',
                  message: '调用频次超出每分钟 30 次上限',
                }),
              },
            ],
          }),
        },
        {
          name: 'im_message_send',
          description: '仅支持应用身份发送消息',
          inputSchema: { text: z.string() },
          handler: async () => ({
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error_code: 'IDENTITY_NOT_SUPPORTED',
                  message: 'im_message_send 仅支持应用身份调用',
                }),
              },
            ],
          }),
        },
        {
          name: 'scope_restricted_tool',
          description: '可见范围受限测试工具',
          inputSchema: {},
          handler: async () => ({
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error_code: 'USER_NOT_IN_VISIBLE_SCOPE',
                  message: '当前用户不在助理可见范围内',
                }),
              },
            ],
          }),
        },
        {
          name: 'approval_list',
          description: '查询用户待办审批单（需要增量补授权）',
          inputSchema: {
            status: z.string(),
            pageSize: z.number().int(),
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
                      auth_url: 'https://qaqtopen.qingtui.com/h5/mcp-auth?req=req_ext_001',
                      auth_message:
                        '当前操作需要你的审批查询授权，请点击授权链接完成确认：https://qaqtopen.qingtui.com/h5/mcp-auth?req=req_ext_001',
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
                    pageSize: args.pageSize,
                    records: [{ id: 'AP-2026-001', title: '差旅报销申请' }],
                  }),
                },
              ],
            };
          },
        },
      ],
    });

    const oauthStub = await startStubOAuthServer({
      now: () => currentTime,
      expectedResource: mcpStub.endpoint,
    });
    const stateFilePath = await makeTempStateFile();
    const app = createApp({
      port: 0,
      stateFilePath,
      now: () => currentTime,
    });

    const sseController = new AbortController();
    const sseEvents: ObservabilityEvent[] = [];

    try {
      const { baseUrl } = await app.start();
      const profile = app.configStore.getActiveProfile();
      await configureAndAuthorizeConnector({
        baseUrl,
        profileId: profile.id,
        oauthStub,
        mcpEndpoint: mcpStub.endpoint,
      });

      // 订阅 SSE 流验证连接器 MCP 实时推送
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

      // 1. RATE_LIMITED
      const rateRes = await fetch(`${baseUrl}/api/connector/mcp/tools/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'rate_limited_tool', arguments: { query: 'test' } }),
      });
      assert.equal(rateRes.status, 200);
      const rateBody = (await rateRes.json()) as {
        ok: boolean;
        httpStatus: number;
        isError: boolean;
        errorCode: string | null;
        hint: string | null;
        authRequired: unknown;
      };
      assert.equal(rateBody.ok, false);
      assert.equal(rateBody.httpStatus, 200);
      assert.equal(rateBody.isError, true);
      assert.equal(rateBody.errorCode, 'RATE_LIMITED');
      assert.match(rateBody.hint ?? '', /频次限制/);
      assert.equal(rateBody.authRequired, null);

      // 2. IDENTITY_NOT_SUPPORTED
      const idRes = await fetch(`${baseUrl}/api/connector/mcp/tools/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'im_message_send', arguments: { text: 'hello' } }),
      });
      assert.equal(idRes.status, 200);
      const idBody = (await idRes.json()) as { isError: boolean; errorCode: string | null; hint: string | null };
      assert.equal(idBody.isError, true);
      assert.equal(idBody.errorCode, 'IDENTITY_NOT_SUPPORTED');
      assert.match(idBody.hint ?? '', /应用身份/);

      // 3. USER_NOT_IN_VISIBLE_SCOPE
      const scopeRes = await fetch(`${baseUrl}/api/connector/mcp/tools/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'scope_restricted_tool', arguments: {} }),
      });
      assert.equal(scopeRes.status, 200);
      const scopeBody = (await scopeRes.json()) as { isError: boolean; errorCode: string | null; hint: string | null };
      assert.equal(scopeBody.isError, true);
      assert.equal(scopeBody.errorCode, 'USER_NOT_IN_VISIBLE_SCOPE');
      assert.match(scopeBody.hint ?? '', /可见范围/);

      // 4. USER_NOT_AUTHORIZED 返回 auth_url 与 auth_message
      const callArgs = { status: 'pending', pageSize: 10 };
      const unauthRes = await fetch(`${baseUrl}/api/connector/mcp/tools/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'approval_list', arguments: callArgs }),
      });
      assert.equal(unauthRes.status, 200);
      const unauthBody = (await unauthRes.json()) as {
        ok: boolean;
        httpStatus: number;
        isError: boolean;
        errorCode: string | null;
        authRequired: {
          authUrl: string;
          authMessage: string;
          missingPermissions: string[];
          firstAuth: boolean | null;
        } | null;
      };
      assert.equal(unauthBody.ok, false);
      assert.equal(unauthBody.httpStatus, 200);
      assert.equal(unauthBody.isError, true);
      assert.equal(unauthBody.errorCode, 'USER_NOT_AUTHORIZED');
      assert.ok(unauthBody.authRequired);
      assert.equal(
        unauthBody.authRequired.authUrl,
        'https://qaqtopen.qingtui.com/h5/mcp-auth?req=req_ext_001',
      );
      assert.match(unauthBody.authRequired.authMessage, /审批查询授权/);
      assert.deepEqual(unauthBody.authRequired.missingPermissions, ['approval:read']);
      assert.equal(unauthBody.authRequired.firstAuth, false);

      // 5. 模拟用户在外部浏览器打开授权链接完成同意授权，随后以原参数重试本次调用
      externalAuthGranted = true;
      const retryRes = await fetch(`${baseUrl}/api/connector/mcp/tools/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'approval_list', arguments: callArgs }),
      });
      assert.equal(retryRes.status, 200);
      const retryBody = (await retryRes.json()) as {
        ok: boolean;
        httpStatus: number;
        isError: boolean;
        errorCode: string | null;
        authRequired: unknown;
        contentText: string;
      };
      assert.equal(retryBody.ok, true);
      assert.equal(retryBody.httpStatus, 200);
      assert.equal(retryBody.isError, false);
      assert.equal(retryBody.errorCode, null);
      assert.equal(retryBody.authRequired, null);
      assert.match(retryBody.contentText, /差旅报销申请/);

      // 验证 MCP 桩收到的重试调用与首次调用参数完全一致
      const approvalCalls = mcpStub.toolCalls.filter((c) => c.toolName === 'approval_list');
      assert.equal(approvalCalls.length, 2);
      assert.deepEqual(approvalCalls[0].arguments, callArgs);
      assert.deepEqual(approvalCalls[1].arguments, callArgs);

      // 等待 SSE 帧到达并验证全部连接器 MCP 调用均实时推送且标明连接器用户身份令牌来源
      await new Promise((resolve) => setTimeout(resolve, 40));
      const mcpSseEvents = sseEvents.filter((e) => e.type === 'mcp');
      assert.ok(mcpSseEvents.length >= 5, `预期至少收到 5 条 mcp SSE 事件，实际 ${mcpSseEvents.length}`);
      assert.ok(
        mcpSseEvents.every(
          (e) =>
            (e.payload as Record<string, unknown>)?.tokenSource === 'connector_user_token' &&
            e.summary.includes('连接器用户身份令牌'),
        ),
      );
      assert.ok(
        mcpSseEvents.some((e) => (e.payload as Record<string, unknown>)?.errorCode === 'USER_NOT_AUTHORIZED'),
      );
      assert.ok(
        mcpSseEvents.some((e) => (e.payload as Record<string, unknown>)?.errorCode === 'RATE_LIMITED'),
      );
    } finally {
      sseController.abort();
      await app.close();
      await oauthStub.close();
      await mcpStub.close();
    }
  });
});
