import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createApp, DEFAULT_HOST, DEFAULT_PORT } from '../src/server/app.js';
import { resolveServerConfigFromEnv } from '../src/index.js';
import type { QingtuiSocketAdapter, SocketConnectionState } from '../src/socket/adapter.js';

describe('应用骨架与健康检查', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeStatePath(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-test-client-'));
    tempDirs.push(dir);
    return path.join(dir, 'nested', 'state.json');
  }

  it('暴露默认本地监听配置 127.0.0.1:38080，并支持随机端口启动与健康检查', async () => {
    assert.equal(DEFAULT_HOST, '127.0.0.1');
    assert.equal(DEFAULT_PORT, 38080);

    const fixedTime = Date.UTC(2026, 4, 1, 10, 20, 30);
    const stateFilePath = await makeStatePath();
    const app = createApp({
      port: 0,
      stateFilePath,
      now: () => fixedTime,
    });

    const address = await app.start();
    try {
      assert.equal(address.host, '127.0.0.1');
      assert.ok(address.port > 0);
      assert.equal(address.baseUrl, `http://127.0.0.1:${address.port}`);

      const res = await fetch(`${address.baseUrl}/api/health`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; status: string; timestamp: string };
      assert.equal(body.ok, true);
      assert.equal(body.status, 'ok');
      assert.equal(body.timestamp, new Date(fixedTime).toISOString());
    } finally {
      await app.close();
    }
  });

  it('提供浏览器控制台入口页面且包含规范领域导航', async () => {
    const stateFilePath = await makeStatePath();
    const app = createApp({
      port: 0,
      stateFilePath,
    });

    const address = await app.start();
    try {
      const res = await fetch(`${address.baseUrl}/`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /text\/html/);
      const html = await res.text();
      assert.ok(html.includes('测试智能体'));
      assert.ok(html.includes('连接器测试台'));
      assert.ok(html.includes('全局配置与预设'));
      assert.ok(html.includes('全链路实时观测'));

      const requiredAssets = [
        ['/styles/tokens.css', /text\/css/],
        ['/styles/layout.css', /text\/css/],
        ['/styles/components.css', /text\/css/],
        ['/js/api.js', /javascript/],
        ['/js/utils.js', /javascript/],
        ['/js/app.js', /javascript/],
        ['/js/tabs/config.js', /javascript/],
        ['/js/tabs/agent.js', /javascript/],
        ['/js/tabs/connector.js', /javascript/],
        ['/js/panels/observability.js', /javascript/],
      ] as const;

      for (const [assetPath, mimePattern] of requiredAssets) {
        const assetRes = await fetch(`${address.baseUrl}${assetPath}`);
        assert.equal(assetRes.status, 200, `Expected 200 for ${assetPath}`);
        assert.match(assetRes.headers.get('content-type') ?? '', mimePattern);
      }

      // 校验前端共享工具模块导出安全 URL 校验函数并仅允许 http/https 协议
      const utilsModulePath = new URL('../../public/js/utils.js', import.meta.url).href;
      const utilsMod = (await import(utilsModulePath)) as {
        sanitizeExternalHttpUrl: (raw: unknown) => string | null;
      };
      assert.equal(
        utilsMod.sanitizeExternalHttpUrl('https://qaqtopen.qingtui.com/auth?id=1'),
        'https://qaqtopen.qingtui.com/auth?id=1',
      );
      assert.equal(
        utilsMod.sanitizeExternalHttpUrl('http://127.0.0.1:38080/callback'),
        'http://127.0.0.1:38080/callback',
      );
      assert.equal(utilsMod.sanitizeExternalHttpUrl('javascript:alert(1)'), null);
      assert.equal(utilsMod.sanitizeExternalHttpUrl('  JAVASCRIPT:alert(1)'), null);
      assert.equal(utilsMod.sanitizeExternalHttpUrl('data:text/html,<script>alert(1)</script>'), null);
      assert.equal(utilsMod.sanitizeExternalHttpUrl('not a url'), null);
      assert.equal(utilsMod.sanitizeExternalHttpUrl(null), null);

      // 静态文件目录穿越必须被拦截
      const traversalRes = await fetch(`${address.baseUrl}/..%2Fpackage.json`);
      assert.equal(traversalRes.status, 404);
    } finally {
      await app.close();
    }
  });

  it('支持通过环境变量覆盖监听端口、主机和状态文件路径，并在关闭应用时释放注入的长连接适配器', async () => {
    const defaults = resolveServerConfigFromEnv({});
    assert.equal(defaults.host, '127.0.0.1');
    assert.equal(defaults.port, 38080);

    const overridden = resolveServerConfigFromEnv({
      HOST: '0.0.0.0',
      PORT: '41234',
      STATE_FILE_PATH: '/tmp/custom-state.json',
    });
    assert.equal(overridden.host, '0.0.0.0');
    assert.equal(overridden.port, 41234);
    assert.equal(overridden.stateFilePath, '/tmp/custom-state.json');

    let destroyed = false;
    const status: SocketConnectionState = {
      status: 'disconnected',
      authenticated: false,
      lastError: null,
      openUrl: null,
    };
    const fakeAdapter: QingtuiSocketAdapter = {
      async connect() {},
      disconnect() {},
      destroy() {
        destroyed = true;
      },
      getStatus: () => status,
      getAccessToken: () => null,
      getOpenUrl: () => null,
      sendMessage: async () => ({ success: true }),
      sendApiRequest: async () => ({ success: true }),
      onStatusChange: () => () => {},
      onInboundMessage: () => () => {},
    };

    const stateFilePath = await makeStatePath();
    const app = createApp({
      port: 0,
      stateFilePath,
      socketAdapter: fakeAdapter,
    });
    assert.equal(app.socketAdapter, fakeAdapter);
    await app.start();
    await app.close();
    assert.equal(destroyed, true);
  });
});
