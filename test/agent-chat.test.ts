import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createApp, type AppInstance } from '../src/server/app.js';
import type { ObservabilityEvent } from '../src/observability/types.js';
import {
  FakeQingtuiSocketAdapter,
  startStubHttpServer,
  waitForCondition,
  type StubHttpServer,
} from './helpers/agent-fakes.js';

describe('测试智能体：轻推长连接与 OpenAI 基础对话', () => {
  const tempDirs: string[] = [];
  const apps: AppInstance[] = [];
  const stubServers: StubHttpServer[] = [];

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
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-agent-test-'));
    tempDirs.push(dir);
    return path.join(dir, 'state.json');
  }

  async function setupApp(options?: {
    now?: () => number;
    socketAdapter?: FakeQingtuiSocketAdapter;
  }) {
    const socketAdapter = options?.socketAdapter ?? new FakeQingtuiSocketAdapter();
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

  it('支持轻推长连接建连、重连状态追踪、断开释放与切换配置方案时自动断开旧连接', async () => {
    const { baseUrl, socketAdapter, activeProfile } = await setupApp();

    // 未配置助理凭证时应返回 400
    const missingCredsRes = await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });
    assert.equal(missingCredsRes.status, 400);

    // 写入助理凭证并连接
    const updateRes = await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: { appid: 'assistant-001', appsecret: 'secret-001' },
        endpoints: {
          socketUrl: 'https://proxy.qa.example.com',
          openApiBaseUrl: 'https://open.qa.example.com',
        },
      }),
    });
    assert.equal(updateRes.status, 200);

    const connectRes = await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });
    assert.equal(connectRes.status, 200);
    const connectBody = (await connectRes.json()) as {
      connection: {
        status: string;
        authenticated: boolean;
        appid: string;
        socketUrl: string;
        profileId: string;
      };
    };
    assert.equal(connectBody.connection.status, 'connected');
    assert.equal(connectBody.connection.authenticated, true);
    assert.equal(connectBody.connection.appid, 'assistant-001');
    assert.equal(connectBody.connection.socketUrl, 'https://proxy.qa.example.com');
    assert.equal(socketAdapter.connectCalls.length, 1);
    assert.deepEqual(socketAdapter.connectCalls[0], {
      appid: 'assistant-001',
      appsecret: 'secret-001',
      serverUrl: 'https://proxy.qa.example.com',
      openUrl: 'https://open.qa.example.com',
    });

    // 模拟网络抖动断线进入重连中状态，随后恢复连接
    socketAdapter.simulateDisconnect('ping timeout');
    const reconnectingStatus = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
      connection: { status: string; lastError: string | null };
    };
    assert.equal(reconnectingStatus.connection.status, 'reconnecting');
    assert.equal(reconnectingStatus.connection.lastError, 'ping timeout');

    socketAdapter.simulateReconnect();
    const reconnectedStatus = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
      connection: { status: string; authenticated: boolean };
    };
    assert.equal(reconnectedStatus.connection.status, 'connected');
    assert.equal(reconnectedStatus.connection.authenticated, true);

    // 创建并切换至新配置方案时，应干净断开旧助理长连接
    const createProfileRes = await fetch(`${baseUrl}/api/config/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '第二个助理方案',
        preset: 'custom',
        assistant: { appid: 'assistant-002', appsecret: 'secret-002' },
        endpoints: {
          socketUrl: 'https://proxy2.example.com',
          openApiBaseUrl: 'https://open2.example.com',
        },
      }),
    });
    assert.equal(createProfileRes.status, 201);
    const { profile: secondProfile } = (await createProfileRes.json()) as {
      profile: { id: string };
    };

    const activateRes = await fetch(
      `${baseUrl}/api/config/profiles/${secondProfile.id}/activate`,
      { method: 'POST' },
    );
    assert.equal(activateRes.status, 200);
    assert.equal(socketAdapter.disconnectCount, 1);

    const afterSwitchStatus = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
      connection: { status: string; appid: string };
    };
    assert.equal(afterSwitchStatus.connection.status, 'disconnected');
    assert.equal(afterSwitchStatus.connection.appid, 'assistant-002');

    // 重新建连第二个助理并手动断开
    const reconnectSecondRes = await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });
    assert.equal(reconnectSecondRes.status, 200);
    assert.equal(socketAdapter.connectCalls.length, 2);
    assert.equal(socketAdapter.connectCalls[1].appid, 'assistant-002');

    const disconnectRes = await fetch(`${baseUrl}/api/agent/disconnect`, { method: 'POST' });
    assert.equal(disconnectRes.status, 200);
    assert.equal(socketAdapter.disconnectCount, 2);

    // 实时观测事件应记录 socket 状态变更
    const historyBody = (await (
      await fetch(`${baseUrl}/api/events/history?type=socket`)
    ).json()) as { events: ObservabilityEvent[] };
    assert.ok(historyBody.events.length >= 4);

    // 首次建连握手失败时返回 502，且适配器进入 reconnecting 状态持续重试
    socketAdapter.nextConnectError = new Error('ECONNREFUSED');
    const failedConnectRes = await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });
    assert.equal(failedConnectRes.status, 502);
    const failedStatus = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
      connection: { status: string; lastError: string | null };
    };
    assert.equal(failedStatus.connection.status, 'reconnecting');
    assert.equal(failedStatus.connection.lastError, 'ECONNREFUSED');

    // 验证「测试智能体」前端模块包含核心控制操作
    const agentJsRes = await fetch(`${baseUrl}/js/tabs/agent.js`);
    assert.equal(agentJsRes.status, 200);
    const agentJsText = await agentJsRes.text();
    assert.ok(agentJsText.includes('连接长连接'));
    assert.ok(agentJsText.includes('断开连接'));
    assert.ok(agentJsText.includes('可见范围白名单过滤'));
    assert.ok(agentJsText.includes('清空全部会话'));
  });

  it('正确解析单聊与群聊 @助理 事件、丢弃非法群事件、调用 OpenAI 并按单聊文本/群聊引用回复', async () => {
    const llmRequests: Array<{
      authorization: string | undefined;
      body: { model: string; messages: Array<{ role: string; content: string }> };
    }> = [];

    const openaiStub = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; content: string }>;
        };
        llmRequests.push({
          authorization: req.headers.authorization,
          body: parsed,
        });
        const lastUser = [...parsed.messages].reverse().find((m) => m.role === 'user');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-${llmRequests.length}`,
            model: parsed.model,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: `模型回复：${lastUser?.content ?? ''}`,
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    const { baseUrl, socketAdapter, activeProfile } = await setupApp();
    await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: { appid: 'assistant-chat', appsecret: 'secret-chat' },
        endpoints: {
          socketUrl: 'https://proxy.example.com',
          openApiBaseUrl: 'https://open.example.com',
        },
        llm: {
          baseUrl: `${openaiStub.baseUrl}/v1`,
          apiKey: 'sk-test-key',
          model: 'gpt-4o-mini',
          systemPrompt: '你是测试智能体系统提示词',
        },
      }),
    });
    await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });

    // 1. 群内非 @助理 的普通 message 必须被丢弃
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-group-ignored-1',
      event: {
        type: 'message',
        chat_type: 'group',
        channel_id: 'ch-100',
        open_id: 'open-user-1',
        msg_id: 'msg-g-ignored-1',
        text: '群里随便聊聊',
      },
    });

    // 2. 缺少 channel_id 的异常群事件必须被丢弃
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-group-missing-ch',
      event: {
        type: 'app_mention',
        chat_type: 'group',
        open_id: 'open-user-1',
        msg_id: 'msg-g-missing-ch',
        text: '没有群 ID 的提及',
      },
    });

    // 3. 单聊 message（优先使用 open_id，其次回退 account_id）
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-direct-1',
      event: {
        type: 'message',
        chat_type: 'single',
        open_id: 'open-alice',
        account_id: 'acc-alice',
        msg_id: 'msg-d-1',
        text: '你好，单聊测试',
      },
    });

    // 4. 单聊缺 open_id 时应回退使用 account_id
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-direct-2',
      event: {
        type: 'message',
        account_id: 'acc-bob',
        text: '仅带 account_id 的消息',
      },
    });

    // 5. 群聊 app_mention（带 channel_id，即使未显式传 chat_type: 'group' 也判定为群聊并走引用回复）
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-group-1',
      event: {
        type: 'app_mention',
        channel_id: 'ch-200',
        open_id: 'open-charlie',
        msg_id: 'msg-g-200',
        text: '群里查一下进度',
      },
    });

    await waitForCondition(() => socketAdapter.sentMessages.length === 3);

    // 确认仅 3 条合法消息调用了模型，2 条非法群消息被丢弃
    assert.equal(llmRequests.length, 3);
    assert.equal(llmRequests[0].authorization, 'Bearer sk-test-key');
    assert.equal(llmRequests[0].body.model, 'gpt-4o-mini');
    assert.equal(llmRequests[0].body.messages[0].role, 'system');
    assert.equal(llmRequests[0].body.messages[0].content, '你是测试智能体系统提示词');

    // 验证出站消息结构：单聊普通文本 + 群聊引用消息 type: 'ref'
    const directAlice = socketAdapter.sentMessages.find(
      (m) => m.sendType === 'single' && m.message.to_user === 'open-alice',
    );
    assert.ok(directAlice);
    assert.equal(directAlice.type, 'text');
    assert.deepEqual(directAlice.message, {
      to_user: 'open-alice',
      message: { content: '模型回复：你好，单聊测试' },
    });

    const directBob = socketAdapter.sentMessages.find(
      (m) => m.sendType === 'single' && m.message.to_user === 'acc-bob',
    );
    assert.ok(directBob);
    assert.equal(directBob.type, 'text');
    assert.deepEqual(directBob.message, {
      to_user: 'acc-bob',
      message: { content: '模型回复：仅带 account_id 的消息' },
    });

    const groupCharlie = socketAdapter.sentMessages.find((m) => m.sendType === 'channel');
    assert.ok(groupCharlie);
    assert.equal(groupCharlie.type, 'ref');
    assert.deepEqual(groupCharlie.message, {
      channel_id: 'ch-200',
      message: {
        ref_msg_id: 'msg-g-200',
        content: '模型回复：群里查一下进度',
      },
    });

    // 验证全链路观测记录了 inbound、llm、outbound 事件，且不泄露 apiKey
    const allEventsBody = (await (await fetch(`${baseUrl}/api/events/history`)).json()) as {
      events: ObservabilityEvent[];
    };
    assert.ok(allEventsBody.events.some((e) => e.type === 'inbound'));
    assert.ok(allEventsBody.events.some((e) => e.type === 'llm'));
    assert.ok(allEventsBody.events.some((e) => e.type === 'outbound'));
    assert.equal(JSON.stringify(allEventsBody.events).includes('sk-test-key'), false);

    // 验证 sendMessage 返回 { success: false } 时出站观测事件能明确标记失败
    socketAdapter.sendMessageHandler = () => ({
      success: false,
      error: { errcode: 40001, errmsg: 'invalid receiver' },
    });
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-direct-outbound-fail',
      event: {
        type: 'message',
        open_id: 'open-fail',
        msg_id: 'msg-fail-1',
        text: '触发出站失败',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 4);

    await waitForCondition(async () => {
      const outboundBody = (await (
        await fetch(`${baseUrl}/api/events/history?type=outbound`)
      ).json()) as { events: ObservabilityEvent[] };
      return outboundBody.events.some(
        (e) =>
          e.correlationId === 'evt-direct-outbound-fail' &&
          (e.payload as { ok?: boolean })?.ok === false,
      );
    });
  });

  it('基于外层 event_id 执行 5 分钟滑动去重，窗口内忽略重推、过期后允许重新处理', async () => {
    let currentTime = Date.UTC(2026, 4, 1, 10, 0, 0);
    let llmCallCount = 0;

    const openaiStub = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        llmCallCount += 1;
        const parsed = JSON.parse(bodyText) as { model: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-dedup-${llmCallCount}`,
            model: parsed.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `第 ${llmCallCount} 次回复` },
                finish_reason: 'stop',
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
        assistant: { appid: 'assistant-dedup', appsecret: 'secret-dedup' },
        endpoints: {
          socketUrl: 'https://proxy.example.com',
          openApiBaseUrl: 'https://open.example.com',
        },
        llm: {
          baseUrl: `${openaiStub.baseUrl}/v1`,
          apiKey: 'sk-dedup',
          model: 'gpt-4o-mini',
        },
      }),
    });
    await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });

    const duplicateEvent = {
      type: 'event_callback',
      event_id: 'evt-dup-1',
      event: {
        type: 'message',
        open_id: 'open-dup',
        msg_id: 'msg-dup-1',
        text: '测试重复推送',
      },
    };

    // 首次推送：应正常处理
    socketAdapter.pushInbound(duplicateEvent);
    await waitForCondition(() => socketAdapter.sentMessages.length === 1);
    assert.equal(llmCallCount, 1);

    // 1 秒后与 4 分 59 秒后重复推送相同外层 event_id：均应被去重
    currentTime += 1000;
    socketAdapter.pushInbound(duplicateEvent);
    currentTime += 4 * 60 * 1000 + 58 * 1000;
    socketAdapter.pushInbound(duplicateEvent);

    // 发送一条新 event_id 作为栅栏确认之前的去重判断已完成
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-fence-1',
      event: {
        type: 'message',
        open_id: 'open-dup',
        msg_id: 'msg-fence-1',
        text: '栅栏消息',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 2);
    assert.equal(llmCallCount, 2);

    // 推进时钟使首次记录满 5 分钟过期后，同一 event_id 可再次处理
    currentTime += 2000;
    socketAdapter.pushInbound(duplicateEvent);
    await waitForCondition(() => socketAdapter.sentMessages.length === 3);
    assert.equal(llmCallCount, 3);
  });

  it('按单聊与群×发送者隔离 20 轮会话记忆、同会话串行排队，并支持 /reset 与控制台清空会话', async () => {
    const recordedRequests: Array<{
      messages: Array<{ role: string; content: string }>;
    }> = [];

    const openaiStub = await startStubHttpServer(async (req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...parsed.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
        // 为第一条串行验证消息人为延迟，验证同会话第二条必须等待第一条完成
        if (lastUser === '串行第一条') {
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        recordedRequests.push({ messages: parsed.messages });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-sess-${recordedRequests.length}`,
            model: parsed.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `回复:${lastUser}` },
                finish_reason: 'stop',
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    const { baseUrl, socketAdapter, activeProfile } = await setupApp();
    await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: { appid: 'assistant-sess', appsecret: 'secret-sess' },
        endpoints: {
          socketUrl: 'https://proxy.example.com',
          openApiBaseUrl: 'https://open.example.com',
        },
        llm: {
          baseUrl: `${openaiStub.baseUrl}/v1`,
          apiKey: 'sk-sess',
          model: 'gpt-4o-mini',
          systemPrompt: '系统提示',
        },
      }),
    });
    await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });

    // 1. 同一单聊会话连续并发推两条消息：第二条必须串行等待第一条完成后再调用模型，并携带第一轮记忆
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-serial-1',
      event: { type: 'message', open_id: 'open-alice', text: '串行第一条' },
    });
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-serial-2',
      event: { type: 'message', open_id: 'open-alice', text: '串行第二条' },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 2);

    assert.equal(recordedRequests.length, 2);
    assert.deepEqual(
      recordedRequests[1].messages.map((m) => `${m.role}:${m.content}`),
      [
        'system:系统提示',
        'user:串行第一条',
        'assistant:回复:串行第一条',
        'user:串行第二条',
      ],
    );

    // 2. 群聊同用户（group:ch-1:open-alice）与单聊（direct:open-alice）以及群内不同用户（group:ch-1:open-bob）均相互隔离
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-grp-alice-1',
      event: {
        type: 'app_mention',
        channel_id: 'ch-1',
        open_id: 'open-alice',
        msg_id: 'msg-ga-1',
        text: '群聊Alice第一句',
      },
    });
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-grp-bob-1',
      event: {
        type: 'app_mention',
        channel_id: 'ch-1',
        open_id: 'open-bob',
        msg_id: 'msg-gb-1',
        text: '群聊Bob第一句',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 4);

    const groupAliceReq = recordedRequests.find((r) =>
      r.messages.some((m) => m.content === '群聊Alice第一句'),
    );
    const groupBobReq = recordedRequests.find((r) =>
      r.messages.some((m) => m.content === '群聊Bob第一句'),
    );
    assert.ok(groupAliceReq);
    assert.ok(groupBobReq);
    assert.deepEqual(
      groupAliceReq.messages.map((m) => `${m.role}:${m.content}`),
      ['system:系统提示', 'user:群聊Alice第一句'],
    );
    assert.deepEqual(
      groupBobReq.messages.map((m) => `${m.role}:${m.content}`),
      ['system:系统提示', 'user:群聊Bob第一句'],
    );

    // 3. 在轻推群内发送 /reset：不调用模型，返回群引用确认文案，且仅清空该会话记忆
    const reqCountBeforeReset = recordedRequests.length;
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-grp-alice-reset',
      event: {
        type: 'app_mention',
        channel_id: 'ch-1',
        open_id: 'open-alice',
        msg_id: 'msg-ga-reset',
        text: '/reset',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 5);
    assert.equal(recordedRequests.length, reqCountBeforeReset);
    const resetReply = socketAdapter.sentMessages[4];
    assert.equal(resetReply.type, 'ref');
    assert.equal(resetReply.sendType, 'channel');
    assert.equal((resetReply.message.message as { ref_msg_id?: string }).ref_msg_id, 'msg-ga-reset');

    // Alice 单聊记忆不受群内 /reset 影响
    const sessionsRes = await fetch(`${baseUrl}/api/agent/sessions`);
    assert.equal(sessionsRes.status, 200);
    const sessionsBody = (await sessionsRes.json()) as {
      sessions: Array<{ sessionKey: string; turnCount: number }>;
    };
    const aliceDirectSession = sessionsBody.sessions.find(
      (s) => s.sessionKey === 'direct:open-alice',
    );
    assert.ok(aliceDirectSession);
    assert.equal(aliceDirectSession.turnCount, 2);
    assert.equal(
      sessionsBody.sessions.some((s) => s.sessionKey === 'group:ch-1:open-alice'),
      false,
    );

    // 4. 验证单会话最多保留最近 20 轮记忆（在 direct:open-cap 连续发送 22 轮）
    for (let turn = 1; turn <= 22; turn += 1) {
      socketAdapter.pushInbound({
        type: 'event_callback',
        event_id: `evt-cap-${turn}`,
        event: { type: 'message', open_id: 'open-cap', text: `第${turn}轮` },
      });
    }
    await waitForCondition(() => socketAdapter.sentMessages.length === 5 + 22);

    const turn22Req = recordedRequests.find(
      (r) => r.messages[r.messages.length - 1]?.content === '第22轮',
    );
    assert.ok(turn22Req);
    // 第 22 轮发给模型时，历史应最多保留最近 20 轮（第 2~21 轮）+ system + 当前第 22 轮
    const userTurnsInReq22 = turn22Req.messages.filter((m) => m.role === 'user').map((m) => m.content);
    assert.equal(userTurnsInReq22.length, 21);
    assert.equal(userTurnsInReq22[0], '第2轮');
    assert.equal(userTurnsInReq22[20], '第22轮');

    const afterCapSessions = (await (await fetch(`${baseUrl}/api/agent/sessions`)).json()) as {
      sessions: Array<{ sessionKey: string; turnCount: number }>;
    };
    const capSession = afterCapSessions.sessions.find((s) => s.sessionKey === 'direct:open-cap');
    assert.equal(capSession?.turnCount, 20);

    // 5. 控制台 API 支持按 sessionKey 单个清空与清空全部会话
    const delSingleRes = await fetch(
      `${baseUrl}/api/agent/sessions/${encodeURIComponent('direct:open-alice')}`,
      { method: 'DELETE' },
    );
    assert.equal(delSingleRes.status, 200);

    const afterSingleDel = (await (await fetch(`${baseUrl}/api/agent/sessions`)).json()) as {
      sessions: Array<{ sessionKey: string }>;
    };
    assert.equal(
      afterSingleDel.sessions.some((s) => s.sessionKey === 'direct:open-alice'),
      false,
    );
    assert.ok(afterSingleDel.sessions.some((s) => s.sessionKey === 'direct:open-cap'));

    const delAllRes = await fetch(`${baseUrl}/api/agent/sessions`, { method: 'DELETE' });
    assert.equal(delAllRes.status, 200);
    const afterAllDel = (await (await fetch(`${baseUrl}/api/agent/sessions`)).json()) as {
      sessions: Array<{ sessionKey: string }>;
    };
    assert.deepEqual(afterAllDel.sessions, []);
  });

  it('可见范围白名单默认关闭；开启后首次同步前默认拒绝，优先长连接 token 失败回退 /v1/token，并在重连与 5 分钟后刷新', async () => {
    let currentTime = Date.UTC(2026, 4, 1, 14, 0, 0);
    let llmCallCount = 0;

    const openaiStub = await startStubHttpServer((req, res, bodyText) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        llmCallCount += 1;
        const parsed = JSON.parse(bodyText) as {
          model: string;
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...parsed.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-wl-${llmCallCount}`,
            model: parsed.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `通过:${lastUser}` },
                finish_reason: 'stop',
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(openaiStub);

    let openApiMode: 'fail_all' | 'fallback_only' | 'socket_ok_v2' | 'socket_ok_v3' = 'fail_all';
    const openApiCalls: Array<{ path: string; token: string | null; query: string }> = [];

    const openApiStub = await startStubHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      openApiCalls.push({
        path: url.pathname,
        token: url.searchParams.get('access_token'),
        query: url.search,
      });

      if (url.pathname === '/v1/token') {
        if (openApiMode === 'fail_all') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errcode: 50000, errmsg: 'token service unavailable' }));
          return;
        }
        assert.equal(url.searchParams.get('grant_type'), 'client_credential');
        assert.equal(url.searchParams.get('appid'), 'assistant-wl');
        assert.equal(url.searchParams.get('secret'), 'secret-wl');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, access_token: 'fallback-token-1', expires_in: 7200 }));
        return;
      }

      if (url.pathname === '/v1/app/followersandchannels') {
        const token = url.searchParams.get('access_token');
        if (openApiMode === 'fail_all') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errcode: 50001, errmsg: 'temporary outage' }));
          return;
        }
        if (openApiMode === 'fallback_only') {
          if (token !== 'fallback-token-1') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ errcode: 40014, errmsg: 'invalid socket access_token' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              errcode: 0,
              data: {
                followers: [{ open_id: 'open-allowed' }],
                channels: [{ channel_id: 'ch-allowed' }],
              },
            }),
          );
          return;
        }
        if (openApiMode === 'socket_ok_v2') {
          assert.equal(token, 'socket-token-v2');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              errcode: 0,
              followers: ['open-allowed', 'open-after-reconnect'],
              channels: ['ch-allowed'],
            }),
          );
          return;
        }
        if (openApiMode === 'socket_ok_v3') {
          assert.equal(token, 'socket-token-v2');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              errcode: 0,
              followers: ['open-allowed', 'open-after-reconnect', 'open-after-5min'],
              channels: ['ch-allowed'],
            }),
          );
          return;
        }
      }

      res.writeHead(404).end();
    });
    stubServers.push(openApiStub);

    const socketAdapter = new FakeQingtuiSocketAdapter();
    socketAdapter.initialAccessToken = 'socket-token-expired';
    const { baseUrl, activeProfile } = await setupApp({
      now: () => currentTime,
      socketAdapter,
    });

    await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: { appid: 'assistant-wl', appsecret: 'secret-wl' },
        endpoints: {
          socketUrl: 'https://proxy.example.com',
          openApiBaseUrl: openApiStub.baseUrl,
        },
        llm: {
          baseUrl: `${openaiStub.baseUrl}/v1`,
          apiKey: 'sk-wl',
          model: 'gpt-4o-mini',
        },
      }),
    });
    await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });

    // 1. 默认白名单关闭：未同步且不调用开放平台，任意用户可直接对话
    const initialStatus = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
      settings: { whitelistEnabled: boolean };
      whitelist: { enabled: boolean; synced: boolean };
    };
    assert.equal(initialStatus.settings.whitelistEnabled, false);
    assert.equal(initialStatus.whitelist.enabled, false);
    assert.equal(openApiCalls.length, 0);

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-wl-off-1',
      event: { type: 'message', open_id: 'open-stranger', text: '白名单关闭时提问' },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 1);
    assert.equal(llmCallCount, 1);

    // 2. 开启白名单但开放平台故障：首次同步成功前默认拒绝（fail-closed）
    const enableRes = await fetch(`${baseUrl}/api/agent/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ whitelistEnabled: true }),
    });
    assert.equal(enableRes.status, 200);
    const enabledStatus = (await enableRes.json()) as {
      settings: { whitelistEnabled: boolean };
      whitelist: { enabled: boolean; synced: boolean; lastError: string | null };
    };
    assert.equal(enabledStatus.settings.whitelistEnabled, true);
    assert.equal(enabledStatus.whitelist.synced, false);
    assert.ok(enabledStatus.whitelist.lastError);

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-wl-failclosed-1',
      event: { type: 'message', open_id: 'open-allowed', text: '未同步成功前不应放行' },
    });
    await waitForCondition(async () => {
      const hist = (await (await fetch(`${baseUrl}/api/events/history?type=inbound`)).json()) as {
        events: ObservabilityEvent[];
      };
      return hist.events.some(
        (e) =>
          e.correlationId === 'evt-wl-failclosed-1' &&
          (e.payload as { blockedByWhitelist?: boolean })?.blockedByWhitelist === true,
      );
    });
    assert.equal(llmCallCount, 1);
    assert.equal(socketAdapter.sentMessages.length, 1);

    // 3. 开放平台恢复但长连接 token 失效 -> 自动回退 /v1/token 获取访问令牌并同步成功
    openApiMode = 'fallback_only';
    openApiCalls.length = 0;
    const refreshRes = await fetch(`${baseUrl}/api/agent/whitelist/refresh`, { method: 'POST' });
    assert.equal(refreshRes.status, 200);
    const refreshBody = (await refreshRes.json()) as {
      whitelist: {
        synced: boolean;
        followerCount: number;
        channelCount: number;
        tokenSource: string;
      };
    };
    assert.equal(refreshBody.whitelist.synced, true);
    assert.equal(refreshBody.whitelist.followerCount, 1);
    assert.equal(refreshBody.whitelist.channelCount, 1);
    assert.equal(refreshBody.whitelist.tokenSource, 'openapi_fallback');
    assert.deepEqual(
      openApiCalls.map((c) => `${c.path}:${c.token ?? ''}`),
      [
        '/v1/app/followersandchannels:socket-token-expired',
        '/v1/token:',
        '/v1/app/followersandchannels:fallback-token-1',
      ],
    );

    // 验证单聊按发送者、群聊按 channel_id 准入
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-wl-deny-direct',
      event: { type: 'message', open_id: 'open-denied', text: '未在单聊白名单' },
    });
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-wl-deny-group',
      event: {
        type: 'app_mention',
        channel_id: 'ch-denied',
        open_id: 'open-allowed',
        msg_id: 'msg-gd',
        text: '群未在白名单',
      },
    });
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-wl-allow-direct',
      event: { type: 'message', open_id: 'open-allowed', text: '白名单单聊通过' },
    });
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-wl-allow-group',
      event: {
        type: 'app_mention',
        channel_id: 'ch-allowed',
        open_id: 'open-any-member',
        msg_id: 'msg-ga',
        text: '白名单群通过',
      },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 3);
    assert.equal(llmCallCount, 3);

    // 4. 长连接重连后自动优先使用新长连接 token 刷新白名单（无需回退 /v1/token）
    openApiMode = 'socket_ok_v2';
    openApiCalls.length = 0;
    socketAdapter.simulateDisconnect('network jitter');
    socketAdapter.simulateReconnect('socket-token-v2');

    await waitForCondition(async () => {
      const st = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
        whitelist: { followerCount: number; tokenSource: string | null };
      };
      return st.whitelist.followerCount === 2 && st.whitelist.tokenSource === 'socket';
    });
    assert.equal(
      openApiCalls.some((c) => c.path === '/v1/token'),
      false,
    );

    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-wl-after-reconnect',
      event: { type: 'message', open_id: 'open-after-reconnect', text: '重连刷新后的新用户' },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 4);

    // 5. 推进时钟未满 5 分钟使用缓存；满 5 分钟后自动刷新并放行新用户
    openApiMode = 'socket_ok_v3';
    currentTime += 4 * 60 * 1000;
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-wl-before-5m',
      event: { type: 'message', open_id: 'open-after-5min', text: '4分钟时尚未刷新' },
    });
    await waitForCondition(async () => {
      const hist = (await (await fetch(`${baseUrl}/api/events/history?type=inbound`)).json()) as {
        events: ObservabilityEvent[];
      };
      return hist.events.some(
        (e) =>
          e.correlationId === 'evt-wl-before-5m' &&
          (e.payload as { blockedByWhitelist?: boolean })?.blockedByWhitelist === true,
      );
    });
    assert.equal(socketAdapter.sentMessages.length, 4);

    currentTime += 2 * 60 * 1000;
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-wl-after-5m',
      event: { type: 'message', open_id: 'open-after-5min', text: '超过5分钟后自动刷新放行' },
    });
    await waitForCondition(() => socketAdapter.sentMessages.length === 5);
    assert.equal(llmCallCount, 5);
  });

  it('回归测试：删除当前已连接的激活配置方案时应自动断开旧助理长连接并切换到剩余方案', async () => {
    const { baseUrl, socketAdapter, activeProfile } = await setupApp();

    // 配置第一个方案并建立长连接
    const updateRes = await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: { appid: 'assistant-del-001', appsecret: 'secret-del-001' },
        endpoints: {
          socketUrl: 'https://proxy.qa.example.com',
          openApiBaseUrl: 'https://open.qa.example.com',
        },
      }),
    });
    assert.equal(updateRes.status, 200);

    // 创建第二个方案（不激活）
    const createRes = await fetch(`${baseUrl}/api/config/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '备选助理方案',
        preset: 'custom',
        assistant: { appid: 'assistant-del-002', appsecret: 'secret-del-002' },
        endpoints: {
          socketUrl: 'https://proxy2.qa.example.com',
          openApiBaseUrl: 'https://open2.qa.example.com',
        },
      }),
    });
    assert.equal(createRes.status, 201);
    const { profile: secondProfile } = (await createRes.json()) as {
      profile: { id: string };
    };

    // 连接当前激活方案
    const connectRes = await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });
    assert.equal(connectRes.status, 200);
    assert.equal(socketAdapter.disconnectCount, 0);

    // 删除当前正在连接中的激活方案
    const deleteRes = await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
      method: 'DELETE',
    });
    assert.equal(deleteRes.status, 200);
    const deleteBody = (await deleteRes.json()) as {
      deleted: boolean;
      activeProfileId: string;
    };
    assert.equal(deleteBody.deleted, true);
    assert.equal(deleteBody.activeProfileId, secondProfile.id);

    // 旧长连接必须已断开，状态应归属新方案且处于 disconnected
    assert.equal(socketAdapter.disconnectCount, 1);
    const afterDeleteStatus = (await (await fetch(`${baseUrl}/api/agent/status`)).json()) as {
      connection: { status: string; appid: string; profileId: string };
    };
    assert.equal(afterDeleteStatus.connection.status, 'disconnected');
    assert.equal(afterDeleteStatus.connection.profileId, secondProfile.id);
    assert.equal(afterDeleteStatus.connection.appid, 'assistant-del-002');
  });
});
