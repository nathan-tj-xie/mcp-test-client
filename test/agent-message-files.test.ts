import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createApp, type AppInstance } from '../src/server/app.js';
import type { ObservabilityEvent } from '../src/observability/types.js';
import { ObservabilityBus } from '../src/observability/bus.js';
import { MessageFileResolver } from '../src/agent/messageFiles.js';
import {
  FakeQingtuiSocketAdapter,
  startStubHttpServer,
  waitForCondition,
  type StubHttpServer,
} from './helpers/agent-fakes.js';

type LlmContent = string | Array<{ type: string; text?: string; image_url?: { url: string } }>;

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
const CSV_TEXT = '设备,状态\n泵A,正常\n泵B,告警\n';

describe('测试智能体：读取用户发送的图片与文件', () => {
  const tempDirs: string[] = [];
  const apps: AppInstance[] = [];
  const stubServers: StubHttpServer[] = [];

  afterEach(async () => {
    while (apps.length > 0) await apps.pop()?.close();
    while (stubServers.length > 0) await stubServers.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('单聊图片/文件与群聊图文按 file_id 换链接下载并以多模态内容输入模型，失败与令牌回退可观测', async () => {
    const llmRequests: Array<{ messages: Array<{ role: string; content: LlmContent }> }> = [];
    const downloadUrlRequests: Array<{ token: string | null; fileId: string | null }> = [];
    const tokenRequests: string[] = [];
    const fileDownloads: Array<{ path: string; authorization: string | undefined }> = [];
    let rejectSocketToken = false;

    const files: Record<string, { name: string; contentType: string; body: Buffer }> = {
      aaaa0000000000000000000000000001: { name: 'screenshot.png', contentType: 'image/png', body: PNG_BYTES },
      aaaa0000000000000000000000000002: { name: '巡检.csv', contentType: 'text/csv', body: Buffer.from(CSV_TEXT) },
      aaaa0000000000000000000000000003: { name: 'report.pdf', contentType: 'application/pdf', body: Buffer.from('%PDF-1.4') },
    };

    const stub = await startStubHttpServer((req, res, bodyText) => {
      const url = new URL(req.url ?? '/', 'http://stub');
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const parsed = JSON.parse(bodyText) as { model: string; messages: Array<{ role: string; content: LlmContent }> };
        llmRequests.push({ messages: parsed.messages });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-1',
          model: parsed.model,
          choices: [{ index: 0, message: { role: 'assistant', content: '已收到附件' }, finish_reason: 'stop' }],
        }));
        return;
      }
      if (url.pathname === '/v1/token') {
        tokenRequests.push(url.searchParams.get('appid') ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, access_token: 'fallback-token' }));
        return;
      }
      if (url.pathname === '/team/file/message/download/url') {
        const token = url.searchParams.get('access_token');
        const fileId = url.searchParams.get('file_id');
        downloadUrlRequests.push({ token, fileId });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (rejectSocketToken && token !== 'fallback-token') {
          res.end(JSON.stringify({ code: 40001, message: 'invalid access_token', data: null }));
          return;
        }
        if (fileId === 'dead0000000000000000000000000000') {
          res.end(JSON.stringify({ code: 7030022, message: '无该文件访问权限', data: null }));
          return;
        }
        const meta = fileId ? files[fileId] : undefined;
        if (!meta) {
          res.end(JSON.stringify({ code: 7030021, message: '文件不存在', data: null }));
          return;
        }
        res.end(JSON.stringify({
          code: 0,
          message: null,
          data: {
            download_url: `${stubBase}/oss/${fileId}?Signature=abc`,
            expire_time: Date.now() + 300000,
            file_id: fileId,
            name: meta.name,
            size: meta.body.byteLength,
            content_type: meta.contentType,
          },
        }));
        return;
      }
      if (url.pathname.startsWith('/oss/')) {
        fileDownloads.push({ path: url.pathname, authorization: req.headers.authorization });
        const meta = files[url.pathname.slice('/oss/'.length)];
        res.writeHead(200, { 'Content-Type': meta.contentType });
        res.end(meta.body);
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(stub);
    const stubBase = stub.baseUrl;

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-agent-files-'));
    tempDirs.push(dir);
    const socketAdapter = new FakeQingtuiSocketAdapter();
    const app = createApp({ port: 0, stateFilePath: path.join(dir, 'state.json'), socketAdapter });
    apps.push(app);
    const { baseUrl } = await app.start();
    const profile = app.configStore.getActiveProfile();
    await fetch(`${baseUrl}/api/config/profiles/${profile.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assistant: { appid: 'assistant-files', appsecret: 'secret-files' },
        endpoints: { socketUrl: 'https://proxy.example.com', openApiBaseUrl: stubBase },
        llm: { baseUrl: `${stubBase}/v1`, apiKey: 'sk-test', model: 'gpt-4o', systemPrompt: '' },
      }),
    });
    await fetch(`${baseUrl}/api/agent/connect`, { method: 'POST' });

    const lastUserContent = () => {
      const req = llmRequests[llmRequests.length - 1];
      return [...req.messages].reverse().find((m) => m.role === 'user')?.content;
    };

    // 1. 单聊图片：使用长连接 token 换链接，下载时不附加请求头，以 image_url data URL 输入模型
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-img-1',
      event: {
        type: 'message',
        msg_type: 'image',
        chat_type: '1',
        account_id: 'acc-alice',
        open_id: 'open-alice',
        text: '[图片]',
        image: { file_id: 'aaaa0000000000000000000000000001', name: 'screenshot.png', size: PNG_BYTES.byteLength, content_type: 'image/png', width: 10, height: 10, original: 1 },
      },
    });
    await waitForCondition(() => llmRequests.length === 1);
    assert.deepEqual(downloadUrlRequests[0], { token: 'socket-access-token-initial', fileId: 'aaaa0000000000000000000000000001' });
    assert.equal(fileDownloads[0].authorization, undefined);
    const imageContent = lastUserContent();
    assert.ok(Array.isArray(imageContent));
    assert.equal(imageContent.length, 1);
    assert.equal(imageContent[0].type, 'image_url');
    assert.equal(imageContent[0].image_url?.url, `data:image/png;base64,${PNG_BYTES.toString('base64')}`);

    // 2. 单聊文本类文件：内联正文
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-file-1',
      event: {
        type: 'message',
        msg_type: 'file',
        chat_type: '1',
        open_id: 'open-bob',
        text: '巡检.csv',
        file: { file_id: 'aaaa0000000000000000000000000002', name: '巡检.csv', size: 40, content_type: 'text/csv' },
      },
    });
    await waitForCondition(() => llmRequests.length === 2);
    const fileContent = lastUserContent();
    assert.ok(Array.isArray(fileContent));
    assert.equal(fileContent[0].type, 'text');
    assert.match(fileContent[0].text ?? '', /巡检\.csv/);
    assert.ok(fileContent[0].text?.includes(CSV_TEXT));

    // 3. 群聊 @助理 图文：按 items 原文顺序输出文本、图片、PDF 元信息与无权限失败提示
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-news-1',
      event: {
        type: 'app_mention',
        msg_type: 'news',
        chat_type: '2',
        channel_id: 'ch-files',
        open_id: 'open-carol',
        text: '巡检结论：见下图和附件',
        items: [
          { type: 'text', text: '巡检结论：见下图和附件' },
          { type: 'image', image: { file_id: 'aaaa0000000000000000000000000001', name: 'site.png', size: PNG_BYTES.byteLength, content_type: 'image/png' } },
          { type: 'file', file: { file_id: 'aaaa0000000000000000000000000003', name: 'report.pdf', size: 8, content_type: 'application/pdf' } },
          { type: 'file', file: { file_id: 'dead0000000000000000000000000000', name: '他人文件.docx', size: 100, content_type: 'application/msword' } },
          { type: 'voice', voice: {} },
        ],
      },
    });
    await waitForCondition(() => llmRequests.length === 3);
    const newsContent = lastUserContent();
    assert.ok(Array.isArray(newsContent));
    assert.deepEqual(newsContent.map((p) => p.type), ['text', 'image_url', 'text', 'text']);
    assert.equal(newsContent[0].text, '巡检结论：见下图和附件');
    assert.match(newsContent[2].text ?? '', /report\.pdf.*不解析该类型/);
    assert.match(newsContent[3].text ?? '', /他人文件\.docx.*获取失败：无该文件访问权限/);
    // PDF 仅换链接不下载；7030022 不重试也不回退令牌
    assert.equal(fileDownloads.filter((d) => d.path.endsWith('0003')).length, 0);
    assert.equal(downloadUrlRequests.filter((r) => r.fileId === 'dead0000000000000000000000000000').length, 1);
    assert.equal(tokenRequests.length, 0);

    // 4. 长连接 token 失效时回退 /v1/token
    rejectSocketToken = true;
    socketAdapter.pushInbound({
      type: 'event_callback',
      event_id: 'evt-img-2',
      event: {
        type: 'message',
        msg_type: 'image',
        chat_type: '1',
        open_id: 'open-alice',
        text: '[图片]',
        image: { file_id: 'aaaa0000000000000000000000000001', name: 'screenshot.png', content_type: 'image/png' },
      },
    });
    await waitForCondition(() => llmRequests.length === 4);
    assert.deepEqual(tokenRequests, ['assistant-files']);
    assert.equal(downloadUrlRequests[downloadUrlRequests.length - 1].token, 'fallback-token');
    const fallbackContent = lastUserContent();
    assert.ok(Array.isArray(fallbackContent));
    assert.equal(fallbackContent[0].type, 'image_url');

    // 观测面板记录每个文件的处理结果
    const inboundEvents: ObservabilityEvent[] = app.observability.list({ types: ['inbound'] });
    const fileEvents = inboundEvents.filter((e) => /^消息(图片|文件)/.test(e.summary));
    const statuses = fileEvents.map((e) => (e.payload as { status: string }).status);
    assert.deepEqual(statuses, ['inlined_image', 'inlined_text', 'inlined_image', 'metadata_only', 'failed', 'inlined_image']);
    const failed = fileEvents.find((e) => (e.payload as { status: string }).status === 'failed');
    assert.equal((failed?.payload as { errorCode: number }).errorCode, 7030022);
  });

  it('应用未开通接口权限时（HTTP 500 + 50401）解析出错误码与提示，且不回退 /v1/token', async () => {
    const tokenRequests: string[] = [];
    let downloadUrlCalls = 0;
    const stub = await startStubHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://stub');
      if (url.pathname === '/v1/token') {
        tokenRequests.push(url.searchParams.get('appid') ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, access_token: 'fallback-token' }));
        return;
      }
      if (url.pathname === '/team/file/message/download/url') {
        downloadUrlCalls += 1;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 50401, message: 'unauthorized', errcode: 50401, errmsg: 'unauthorized' }));
        return;
      }
      res.writeHead(404).end();
    });
    stubServers.push(stub);

    const observability = new ObservabilityBus();
    const resolver = new MessageFileResolver({ observability, retryDelayMs: 0 });
    const result = await resolver.buildUserContent(
      [{ type: 'file', file: { fileId: 'c71bf581e05f486b96d92bdc35e54187', kind: 'image', name: 'shot.png', contentType: 'image/png', size: 5683, width: null, height: null } }],
      { openApiBaseUrl: stub.baseUrl, appid: 'assistant-files', appsecret: 'secret-files', socketAccessToken: 'socket-token' },
    );

    const [outcome] = result.outcomes;
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.errorCode, 50401);
    assert.equal(outcome.tokenSource, null);
    assert.match(outcome.error ?? '', /HTTP 500 code=50401: unauthorized（应用未开通「获取消息文件下载地址」接口权限/);
    assert.ok(Array.isArray(result.content));
    assert.match((result.content[0] as { text?: string }).text ?? '', /获取失败：应用未开通「获取消息文件下载地址」接口权限/);
    assert.equal(downloadUrlCalls, 1);
    assert.deepEqual(tokenRequests, []);
  });
});
