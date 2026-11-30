import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createApp, getDefaultStateFilePath } from '../src/server/app.js';
import type { EnvironmentPreset, ProfileConfig } from '../src/config/types.js';

interface ConfigResponse {
  activeProfileId: string;
  profiles: ProfileConfig[];
  presets: EnvironmentPreset[];
}

describe('配置持久化、环境预设与多方案管理', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempStateFile(): Promise<{ dir: string; stateFilePath: string }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-config-test-'));
    tempDirs.push(dir);
    return {
      dir,
      stateFilePath: path.join(dir, 'state.json'),
    };
  }

  it('内置 QA、生产、自定义三套环境预设，并在首次启动时生成默认 QA 配置方案', async () => {
    const { stateFilePath } = await makeTempStateFile();
    const app = createApp({ port: 0, stateFilePath });
    const { baseUrl } = await app.start();

    try {
      const presetsRes = await fetch(`${baseUrl}/api/presets`);
      assert.equal(presetsRes.status, 200);
      const presetsBody = (await presetsRes.json()) as { presets: EnvironmentPreset[] };
      assert.deepEqual(
        presetsBody.presets.map((p) => p.key),
        ['qa', 'prod', 'custom'],
      );

      const qaPreset = presetsBody.presets.find((p) => p.key === 'qa')!;
      assert.equal(qaPreset.label, 'QA');
      assert.equal(qaPreset.endpoints.socketUrl, 'https://qaqtopen.qingtui.com');
      assert.equal(qaPreset.endpoints.openApiBaseUrl, 'https://qaqtopen.qingtui.com');
      assert.equal(qaPreset.endpoints.oauthIssuer, 'https://qaqtopen.qingtui.com/oauth-login');
      assert.equal(qaPreset.endpoints.mcpEndpoint, 'https://qaqtai.qingtui.com/v2/mcp');

      const prodPreset = presetsBody.presets.find((p) => p.key === 'prod')!;
      assert.equal(prodPreset.label, '生产');
      assert.equal(prodPreset.endpoints.socketUrl, 'https://open.qingtui.com');

      const configRes = await fetch(`${baseUrl}/api/config`);
      assert.equal(configRes.status, 200);
      const configBody = (await configRes.json()) as ConfigResponse;
      assert.equal(configBody.profiles.length, 1);
      assert.equal(configBody.activeProfileId, configBody.profiles[0].id);
      assert.equal(configBody.profiles[0].preset, 'qa');
      assert.equal(
        configBody.profiles[0].endpoints.mcpEndpoint,
        'https://qaqtai.qingtui.com/v2/mcp',
      );
    } finally {
      await app.close();
    }
  });

  it('支持多配置方案的创建、编辑、预设套用、切换与删除，并拒绝删除最后一个方案', async () => {
    const { stateFilePath } = await makeTempStateFile();
    const app = createApp({ port: 0, stateFilePath });
    const { baseUrl } = await app.start();

    try {
      const initial = (await (await fetch(`${baseUrl}/api/config`)).json()) as ConfigResponse;
      const defaultId = initial.profiles[0].id;

      // 删除唯一方案应被拒绝
      const failDelRes = await fetch(`${baseUrl}/api/config/profiles/${defaultId}`, {
        method: 'DELETE',
      });
      assert.equal(failDelRes.status, 400);

      // 创建新方案
      const createRes = await fetch(`${baseUrl}/api/config/profiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '生产联调助理',
          preset: 'prod',
          assistant: {
            appid: 'app_prod_001',
            appsecret: 'sec_prod_001',
          },
          sourceClient: {
            clientId: 'client_prod_001',
            clientSecret: 'csec_prod_001',
            scope: 'mcp',
          },
          llm: {
            baseUrl: 'https://llm.example.com/v1',
            apiKey: 'sk-test-prod',
            model: 'gpt-4o',
            systemPrompt: '生产测试提示词',
            timeoutMs: 45000,
          },
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { profile: ProfileConfig };
      assert.equal(created.profile.name, '生产联调助理');
      assert.equal(created.profile.preset, 'prod');
      assert.equal(created.profile.endpoints.socketUrl, 'https://open.qingtui.com');
      assert.equal(created.profile.assistant.appid, 'app_prod_001');
      assert.equal(created.profile.llm.timeoutMs, 45000);

      // 切换激活方案
      const activateRes = await fetch(
        `${baseUrl}/api/config/profiles/${created.profile.id}/activate`,
        { method: 'POST' },
      );
      assert.equal(activateRes.status, 200);
      const afterActivate = (await (await fetch(`${baseUrl}/api/config`)).json()) as ConfigResponse;
      assert.equal(afterActivate.activeProfileId, created.profile.id);

      // 套用 QA 预设，应覆盖服务端地址与默认 resource
      const applyQaRes = await fetch(
        `${baseUrl}/api/config/profiles/${created.profile.id}/apply-preset`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset: 'qa' }),
        },
      );
      assert.equal(applyQaRes.status, 200);
      const appliedQa = (await applyQaRes.json()) as { profile: ProfileConfig };
      assert.equal(appliedQa.profile.preset, 'qa');
      assert.equal(appliedQa.profile.endpoints.mcpEndpoint, 'https://qaqtai.qingtui.com/v2/mcp');
      assert.equal(appliedQa.profile.sourceClient.resource, 'https://qaqtai.qingtui.com/v2/mcp');

      // 切换为自定义并更新本地桩地址
      const updateRes = await fetch(`${baseUrl}/api/config/profiles/${created.profile.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset: 'custom',
          endpoints: {
            mcpEndpoint: 'http://127.0.0.1:49999/mcp',
          },
          sourceClient: {
            resource: 'http://127.0.0.1:49999/mcp',
          },
        }),
      });
      assert.equal(updateRes.status, 200);
      const updated = (await updateRes.json()) as { profile: ProfileConfig };
      assert.equal(updated.profile.preset, 'custom');
      assert.equal(updated.profile.endpoints.mcpEndpoint, 'http://127.0.0.1:49999/mcp');

      // 非法参数返回 400
      const invalidRes = await fetch(`${baseUrl}/api/config/profiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '   ' }),
      });
      assert.equal(invalidRes.status, 400);

      // 删除当前激活方案后自动切回剩余方案
      const delRes = await fetch(`${baseUrl}/api/config/profiles/${created.profile.id}`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);
      const afterDel = (await (await fetch(`${baseUrl}/api/config`)).json()) as ConfigResponse;
      assert.equal(afterDel.profiles.length, 1);
      assert.equal(afterDel.activeProfileId, defaultId);
    } finally {
      await app.close();
    }
  });

  it('原子持久化到本地 JSON 文件，重启应用后完整恢复配置方案、激活态与连接器令牌', async () => {
    const { dir, stateFilePath } = await makeTempStateFile();

    let savedProfileId = '';
    const app1 = createApp({ port: 0, stateFilePath });
    const addr1 = await app1.start();
    try {
      const createRes = await fetch(`${addr1.baseUrl}/api/config/profiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'QA 回归助理',
          preset: 'qa',
          assistant: { appid: 'qa_app_99', appsecret: 'qa_sec_99' },
          sourceClient: { clientId: 'qa_cli_99', clientSecret: 'qa_csec_99' },
          llm: { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'sk-local', model: 'qwen-plus' },
        }),
      });
      assert.equal(createRes.status, 201);
      const { profile } = (await createRes.json()) as { profile: ProfileConfig };
      savedProfileId = profile.id;

      await fetch(`${addr1.baseUrl}/api/config/profiles/${savedProfileId}/activate`, {
        method: 'POST',
      });

      // 模拟连接器令牌写入同一持久化状态文件
      await app1.configStore.updateConnectorTokens(savedProfileId, {
        accessToken: 'jwt.header.payload',
        refreshToken: 'rt_persisted_123',
        tokenType: 'Bearer',
        scope: 'mcp',
        resource: 'https://qaqtai.qingtui.com/mcp',
        expiresIn: 900,
        issuedAt: '2026-05-01T10:00:00.000Z',
        expiresAt: '2026-05-01T10:15:00.000Z',
      });

      // 验证没有残留临时文件（原子 rename 替换）且状态文件权限为 0o600
      const files = await fs.readdir(dir);
      assert.deepEqual(files, ['state.json']);
      if (process.platform !== 'win32') {
        const stat = await fs.stat(stateFilePath);
        assert.equal(stat.mode & 0o777, 0o600);
      }
    } finally {
      await app1.close();
    }

    // 重启新应用实例读取同一路径
    const app2 = createApp({ port: 0, stateFilePath });
    const addr2 = await app2.start();
    try {
      const res = await fetch(`${addr2.baseUrl}/api/config`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as ConfigResponse;
      assert.equal(body.activeProfileId, savedProfileId);
      assert.equal(body.profiles.length, 2);

      const restored = body.profiles.find((p) => p.id === savedProfileId)!;
      assert.equal(restored.name, 'QA 回归助理');
      assert.equal(restored.assistant.appid, 'qa_app_99');
      assert.equal(restored.assistant.appsecret, 'qa_sec_99');
      assert.equal(restored.sourceClient.clientId, 'qa_cli_99');
      assert.equal(restored.llm.model, 'qwen-plus');
      assert.equal(restored.connectorTokens?.accessToken, 'jwt.header.payload');
      assert.equal(restored.connectorTokens?.refreshToken, 'rt_persisted_123');
    } finally {
      await app2.close();
    }
  });

  it('默认状态文件路径所在目录已纳入 .gitignore', async () => {
    const defaultPath = getDefaultStateFilePath();
    assert.ok(defaultPath.includes('.mcp-test-client'));
    const gitignore = await fs.readFile(path.resolve(process.cwd(), '.gitignore'), 'utf8');
    assert.ok(gitignore.includes('.mcp-test-client/'));
  });
});
