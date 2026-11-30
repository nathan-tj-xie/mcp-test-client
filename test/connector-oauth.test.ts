import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createApp } from '../src/server/app.js';
import type { ObservabilityEvent } from '../src/observability/types.js';
import { startStubOAuthServer } from './helpers/oauth-stub.js';

describe('连接器测试台 OAuth 2.1 授权与令牌生命周期', () => {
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
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-connector-test-'));
    tempDirs.push(dir);
    return path.join(dir, 'state.json');
  }

  it('支持通过 .well-known 自动发现 OAuth 元数据，并在配置手动覆盖时优先采用覆盖地址', async () => {
    const stub = await startStubOAuthServer();
    const stateFilePath = await makeTempStateFile();
    const app = createApp({ port: 0, stateFilePath });
    const { baseUrl } = await app.start();

    try {
      const activeProfile = app.configStore.getActiveProfile();
      await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset: 'custom',
          endpoints: {
            oauthIssuer: stub.issuer,
            mcpEndpoint: 'https://mcp.stub.local/mcp',
          },
          sourceClient: {
            clientId: 'source_client_test',
            clientSecret: 'source_secret_test',
            scope: 'mcp',
            resource: 'https://mcp.stub.local/mcp',
            redirectUri: `${baseUrl}/oauth/callback`,
          },
        }),
      });

      const discoverRes = await fetch(`${baseUrl}/api/connector/discover`, {
        method: 'POST',
      });
      assert.equal(discoverRes.status, 200);
      const discoverBody = (await discoverRes.json()) as {
        metadata: Record<string, unknown>;
        endpoints: {
          authorizationEndpoint: { url: string; source: string };
          tokenEndpoint: { url: string; source: string };
          revocationEndpoint: { url: string; source: string };
          introspectionEndpoint: { url: string; source: string };
        };
      };

      assert.equal(stub.wellKnownCallCount, 1);
      assert.equal(discoverBody.metadata.issuer, stub.issuer);
      assert.equal(discoverBody.endpoints.authorizationEndpoint.url, stub.endpoints.authorizationEndpoint);
      assert.equal(discoverBody.endpoints.authorizationEndpoint.source, 'discovered');
      assert.equal(discoverBody.endpoints.tokenEndpoint.url, stub.endpoints.tokenEndpoint);
      assert.equal(discoverBody.endpoints.revocationEndpoint.url, stub.endpoints.revocationEndpoint);
      assert.equal(discoverBody.endpoints.introspectionEndpoint.url, stub.endpoints.introspectionEndpoint);

      // 验证 .well-known 请求与响应完整记录到实时观测面板
      const historyRes = await fetch(`${baseUrl}/api/events/history?type=oauth`);
      const historyBody = (await historyRes.json()) as { events: ObservabilityEvent[] };
      const discoverEvent = historyBody.events.find(
        (evt) => (evt.payload as Record<string, unknown>)?.action === 'discover',
      );
      assert.ok(discoverEvent, '应记录 OAuth 元数据发现观测事件');
      const discoverPayload = discoverEvent.payload as {
        request: { method: string; url: string };
        response: { status: number; body: Record<string, unknown> };
      };
      assert.equal(discoverPayload.request.method, 'GET');
      assert.equal(
        discoverPayload.request.url,
        `${stub.issuer}/.well-known/oauth-authorization-server`,
      );
      assert.equal(discoverPayload.response.status, 200);
      assert.equal(discoverPayload.response.body.token_endpoint, stub.endpoints.tokenEndpoint);

      // 配置手动覆盖并关闭 .well-known，验证手动覆盖优先级高于自动发现且在发现失败时仍可用
      stub.setFailWellKnown(true, 503);
      await fetch(`${baseUrl}/api/config/profiles/${activeProfile.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoints: {
            authorizationEndpoint: 'https://override.local/auth',
            tokenEndpoint: 'https://override.local/token',
            revocationEndpoint: 'https://override.local/revoke',
            introspectionEndpoint: 'https://override.local/introspect',
          },
        }),
      });

      const statusRes = await fetch(`${baseUrl}/api/connector/status`);
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as {
        endpoints: {
          authorizationEndpoint: { url: string; source: string };
          tokenEndpoint: { url: string; source: string };
          revocationEndpoint: { url: string; source: string };
          introspectionEndpoint: { url: string; source: string };
        };
      };
      assert.equal(statusBody.endpoints.authorizationEndpoint.url, 'https://override.local/auth');
      assert.equal(statusBody.endpoints.authorizationEndpoint.source, 'override');
      assert.equal(statusBody.endpoints.tokenEndpoint.url, 'https://override.local/token');
      assert.equal(statusBody.endpoints.tokenEndpoint.source, 'override');
      assert.equal(statusBody.endpoints.revocationEndpoint.url, 'https://override.local/revoke');
      assert.equal(statusBody.endpoints.introspectionEndpoint.url, 'https://override.local/introspect');
    } finally {
      await app.close();
      await stub.close();
    }
  });

  it('生成含 S256 PKCE、state 与 resource 的连接器入口链接，经回调兑换令牌并解码 JWT、支持自定义本地回调路径与重启恢复', async () => {
    let currentTime = Date.UTC(2026, 5, 1, 9, 0, 0);
    const stub = await startStubOAuthServer({
      now: () => currentTime,
      accessTokenTtlSeconds: 900,
    });
    const stateFilePath = await makeTempStateFile();

    const app1 = createApp({
      port: 0,
      stateFilePath,
      now: () => currentTime,
    });

    let initialAccessToken = '';
    let initialRefreshToken = '';

    try {
      const addr1 = await app1.start();
      try {
        const profile = app1.configStore.getActiveProfile();
        const customRedirectUri = `${addr1.baseUrl}/custom/oauth/cb`;
        const targetResource = 'https://mcp.stub.local/mcp';

        await fetch(`${addr1.baseUrl}/api/config/profiles/${profile.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            preset: 'custom',
            endpoints: {
              oauthIssuer: stub.issuer,
              mcpEndpoint: targetResource,
            },
            sourceClient: {
              clientId: 'source_client_test',
              clientSecret: 'source_secret_test',
              scope: 'mcp',
              resource: targetResource,
              redirectUri: customRedirectUri,
              tokenAuthMethod: 'client_secret_post',
            },
          }),
        });

        // 未提前调用 discover，start 应自动发现元数据并构造连接器入口链接
        const startRes = await fetch(`${addr1.baseUrl}/api/connector/oauth/start`, {
          method: 'POST',
        });
        assert.equal(startRes.status, 200);
        const startBody = (await startRes.json()) as {
          authorizationUrl: string;
          state: string;
          codeChallenge: string;
          codeChallengeMethod: string;
          redirectUri: string;
          resource: string;
          scope: string;
          expiresAt: string;
        };

        const authUrl = new URL(startBody.authorizationUrl);
        assert.equal(`${authUrl.origin}${authUrl.pathname}`, stub.endpoints.authorizationEndpoint);
        assert.equal(authUrl.searchParams.get('client_id'), 'source_client_test');
        assert.equal(authUrl.searchParams.get('redirect_uri'), customRedirectUri);
        assert.equal(authUrl.searchParams.get('response_type'), 'code');
        assert.equal(authUrl.searchParams.get('scope'), 'mcp');
        assert.equal(authUrl.searchParams.get('state'), startBody.state);
        assert.equal(authUrl.searchParams.get('code_challenge'), startBody.codeChallenge);
        assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
        assert.equal(authUrl.searchParams.get('resource'), targetResource);
        assert.ok(startBody.state.length >= 24);
        assert.equal(startBody.expiresAt, new Date(currentTime + 15 * 60 * 1000).toISOString());

        // 由桩服务签发一次性授权码，并模拟浏览器 302 回调到本地自定义路径
        const authCode = stub.issueAuthorizationCode({
          clientId: 'source_client_test',
          redirectUri: customRedirectUri,
          codeChallenge: startBody.codeChallenge,
          resource: targetResource,
          scope: 'mcp',
        });

        const cbRes = await fetch(
          `${customRedirectUri}?code=${encodeURIComponent(authCode)}&state=${encodeURIComponent(startBody.state)}`,
        );
        assert.equal(cbRes.status, 200);
        assert.match(cbRes.headers.get('content-type') ?? '', /text\/html/);
        const cbHtml = await cbRes.text();
        assert.match(cbHtml, /授权成功/);

        // 验证桩服务收到了合法的 PKCE code_verifier、resource 及 client_secret_post 认证
        assert.equal(stub.tokenCalls.length, 1);
        assert.equal(stub.tokenCalls[0].body.grant_type, 'authorization_code');
        assert.equal(stub.tokenCalls[0].body.code, authCode);
        assert.equal(stub.tokenCalls[0].body.redirect_uri, customRedirectUri);
        assert.equal(stub.tokenCalls[0].body.resource, targetResource);
        assert.ok(stub.tokenCalls[0].body.code_verifier.length >= 43);
        assert.equal(stub.tokenCalls[0].clientAuth.method, 'post');

        // 校验连接器状态接口返回完整解码后的 JWT claims 与剩余倒计时
        const statusRes = await fetch(`${addr1.baseUrl}/api/connector/status`);
        assert.equal(statusRes.status, 200);
        const statusBody = (await statusRes.json()) as {
          tokens: {
            tokenState: { accessToken: string; refreshToken: string; resource: string } | null;
            decodedAccessToken: {
              valid: boolean;
              claims: Record<string, unknown>;
            } | null;
            remainingSeconds: number | null;
            isExpired: boolean | null;
          };
        };

        assert.ok(statusBody.tokens.tokenState);
        initialAccessToken = statusBody.tokens.tokenState.accessToken;
        initialRefreshToken = statusBody.tokens.tokenState.refreshToken;
        assert.equal(statusBody.tokens.tokenState.resource, targetResource);
        assert.equal(statusBody.tokens.decodedAccessToken?.valid, true);
        assert.equal(statusBody.tokens.decodedAccessToken?.claims.sub, 'user_open_1');
        assert.equal(statusBody.tokens.decodedAccessToken?.claims.identity, 'user');
        assert.equal(statusBody.tokens.decodedAccessToken?.claims.entry, 'connector');
        assert.equal(statusBody.tokens.decodedAccessToken?.claims.app_id, 'assistant_app_001');
        assert.equal(statusBody.tokens.decodedAccessToken?.claims.domain_id, 'domain_ent_888');
        assert.equal(statusBody.tokens.decodedAccessToken?.claims.client_id, 'source_client_test');
        assert.equal(statusBody.tokens.decodedAccessToken?.claims.aud, targetResource);
        assert.equal(statusBody.tokens.decodedAccessToken?.claims.scope, 'mcp');
        assert.equal(statusBody.tokens.remainingSeconds, 900);
        assert.equal(statusBody.tokens.isExpired, false);
      } finally {
        await app1.close();
      }

      // 重启应用实例后验证持久化令牌自动恢复且倒计时随时间推进更新
      currentTime += 120_000;
      const app2 = createApp({
        port: 0,
        stateFilePath,
        now: () => currentTime,
      });
      const addr2 = await app2.start();
      try {
        const statusRes = await fetch(`${addr2.baseUrl}/api/connector/status`);
        assert.equal(statusRes.status, 200);
        const statusBody = (await statusRes.json()) as {
          tokens: {
            tokenState: { accessToken: string; refreshToken: string } | null;
            decodedAccessToken: { valid: boolean; claims: Record<string, unknown> } | null;
            remainingSeconds: number | null;
          };
        };
        assert.equal(statusBody.tokens.tokenState?.accessToken, initialAccessToken);
        assert.equal(statusBody.tokens.tokenState?.refreshToken, initialRefreshToken);
        assert.equal(statusBody.tokens.decodedAccessToken?.valid, true);
        assert.equal(statusBody.tokens.decodedAccessToken?.claims.entry, 'connector');
        assert.equal(statusBody.tokens.remainingSeconds, 780);
      } finally {
        await app2.close();
      }
    } finally {
      await stub.close();
    }
  });

  it('严格校验并单次消费 state：拒绝非法/重放/超期 state，并对 access_denied 返回中文取消页且经 SSE 推送事件', async () => {
    let currentTime = Date.UTC(2026, 5, 1, 10, 0, 0);
    const stub = await startStubOAuthServer({ now: () => currentTime });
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
      await fetch(`${baseUrl}/api/config/profiles/${profile.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset: 'custom',
          endpoints: {
            oauthIssuer: stub.issuer,
            mcpEndpoint: 'https://mcp.stub.local/mcp',
          },
          sourceClient: {
            clientId: 'source_client_test',
            clientSecret: 'source_secret_test',
            scope: 'mcp',
            resource: 'https://mcp.stub.local/mcp',
            redirectUri: `${baseUrl}/oauth/callback`,
          },
        }),
      });

      // 订阅 SSE 流捕获实时 OAuth 回调事件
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

      // 1. 非法 state 应返回 400
      const invalidRes = await fetch(`${baseUrl}/oauth/callback?code=abc&state=unknown_state`);
      assert.equal(invalidRes.status, 400);
      const invalidHtml = await invalidRes.text();
      assert.match(invalidHtml, /校验失败/);
      assert.equal(stub.tokenCalls.length, 0);

      // 2. 发起授权后，回调 access_denied 应返回中文取消页并经 SSE 推送事件，且单次消费该 state
      const start1 = (await (
        await fetch(`${baseUrl}/api/connector/oauth/start`, { method: 'POST' })
      ).json()) as { state: string };

      const deniedRes = await fetch(
        `${baseUrl}/oauth/callback?error=access_denied&error_description=${encodeURIComponent('用户拒绝授权')}&state=${encodeURIComponent(start1.state)}`,
      );
      assert.equal(deniedRes.status, 200);
      const deniedHtml = await deniedRes.text();
      assert.match(deniedHtml, /已取消连接器授权/);
      assert.match(deniedHtml, /access_denied/);
      assert.equal(stub.tokenCalls.length, 0);

      // 重放同一个已消费的 state 必须被拒绝
      const replayRes = await fetch(
        `${baseUrl}/oauth/callback?code=any_code&state=${encodeURIComponent(start1.state)}`,
      );
      assert.equal(replayRes.status, 400);

      // 等待 SSE 帧到达并验证包含 access_denied 事件
      await new Promise((resolve) => setTimeout(resolve, 40));
      const deniedSseEvent = sseEvents.find(
        (evt) =>
          evt.type === 'oauth' &&
          (evt.payload as Record<string, unknown>)?.action === 'callback_error' &&
          (evt.payload as Record<string, unknown>)?.error === 'access_denied',
      );
      assert.ok(deniedSseEvent, 'SSE 应实时推送 access_denied 回调事件');

      // 3. 超过 15 分钟有效期的授权事务 state 应被拒绝
      const start2 = (await (
        await fetch(`${baseUrl}/api/connector/oauth/start`, { method: 'POST' })
      ).json()) as { state: string };
      currentTime += 15 * 60 * 1000 + 1000;
      const expiredRes = await fetch(
        `${baseUrl}/oauth/callback?code=late_code&state=${encodeURIComponent(start2.state)}`,
      );
      assert.equal(expiredRes.status, 400);
      const expiredHtml = await expiredRes.text();
      assert.match(expiredHtml, /15 分钟/);
    } finally {
      sseController.abort();
      await app.close();
      await stub.close();
    }
  });

  it('临近过期自动刷新加互斥锁防止并发重复提交旧 refresh_token，并支持关闭开关以允许自然过期测试 401', async () => {
    let currentTime = Date.UTC(2026, 5, 1, 11, 0, 0);
    const stub = await startStubOAuthServer({
      now: () => currentTime,
      accessTokenTtlSeconds: 300,
      refreshDelayMs: 60,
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
      const targetResource = 'https://mcp.stub.local/mcp';

      await fetch(`${baseUrl}/api/config/profiles/${profile.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset: 'custom',
          endpoints: {
            oauthIssuer: stub.issuer,
            mcpEndpoint: targetResource,
          },
          sourceClient: {
            clientId: 'source_client_test',
            clientSecret: 'source_secret_test',
            scope: 'mcp',
            resource: targetResource,
            redirectUri: `${baseUrl}/oauth/callback`,
            tokenAuthMethod: 'client_secret_basic',
          },
          connectorSettings: {
            autoRefresh: true,
          },
        }),
      });

      // 先完成一次标准授权获取初始令牌对（TTL 300s）
      const startBody = (await (
        await fetch(`${baseUrl}/api/connector/oauth/start`, { method: 'POST' })
      ).json()) as { state: string; codeChallenge: string };
      const code = stub.issueAuthorizationCode({
        clientId: 'source_client_test',
        redirectUri: `${baseUrl}/oauth/callback`,
        codeChallenge: startBody.codeChallenge,
        resource: targetResource,
        scope: 'mcp',
      });
      const cbRes = await fetch(
        `${baseUrl}/oauth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(startBody.state)}`,
      );
      assert.equal(cbRes.status, 200);
      const firstRefreshToken = stub.getCurrentRefreshToken()!;
      assert.ok(firstRefreshToken);
      assert.equal(stub.tokenCalls.length, 1);

      // 未进入 60s 阈值前（剩余 120s），ensure 不应触发刷新
      currentTime += 180_000;
      const beforeThresholdRes = await fetch(`${baseUrl}/api/connector/token/ensure`, {
        method: 'POST',
      });
      assert.equal(beforeThresholdRes.status, 200);
      const beforeBody = (await beforeThresholdRes.json()) as {
        refreshed: boolean;
        accessToken: string;
        remainingSeconds: number;
      };
      assert.equal(beforeBody.refreshed, false);
      assert.equal(beforeBody.remainingSeconds, 120);
      assert.equal(stub.tokenCalls.length, 1);

      // 推进时钟至距过期仅剩 30s（< 60s 阈值），并发发起 5 次 ensure 请求验证互斥锁与轮换
      currentTime += 90_000;
      const concurrentResponses = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch(`${baseUrl}/api/connector/token/ensure`, { method: 'POST' }),
        ),
      );

      for (const res of concurrentResponses) {
        assert.equal(res.status, 200);
      }
      const concurrentBodies = (await Promise.all(
        concurrentResponses.map((r) => r.json()),
      )) as Array<{
        refreshed: boolean;
        accessToken: string;
        tokenState: { refreshToken: string };
      }>;

      // 桩服务仅应收到 1 次 refresh_token 请求（共 2 次 tokenCalls：1 次 authorization_code + 1 次 refresh_token）
      assert.equal(stub.tokenCalls.length, 2);
      assert.equal(stub.tokenCalls[1].body.grant_type, 'refresh_token');
      assert.equal(stub.tokenCalls[1].body.refresh_token, firstRefreshToken);
      assert.equal(stub.tokenCalls[1].body.resource, targetResource);
      assert.equal(stub.tokenCalls[1].clientAuth.method, 'basic');

      // 所有 5 个并发请求拿到同一个新 access_token，且新 refresh_token 已轮换并持久化
      const rotatedRefreshToken = stub.getCurrentRefreshToken()!;
      assert.notEqual(rotatedRefreshToken, firstRefreshToken);
      const uniqueAccessTokens = new Set(concurrentBodies.map((b) => b.accessToken));
      assert.equal(uniqueAccessTokens.size, 1);
      assert.notEqual(concurrentBodies[0].accessToken, beforeBody.accessToken);
      assert.equal(concurrentBodies[0].tokenState.refreshToken, rotatedRefreshToken);

      const persistedRaw = JSON.parse(await fs.readFile(stateFilePath, 'utf8')) as {
        profiles: Array<{ id: string; connectorTokens: { refreshToken: string } | null }>;
      };
      const persistedProfile = persistedRaw.profiles.find((p) => p.id === profile.id);
      assert.equal(persistedProfile?.connectorTokens?.refreshToken, rotatedRefreshToken);

      // 关闭「临近过期自动刷新」开关后，推进时钟超过 exp，ensure 应放行过期令牌以测试 MCP 401
      const toggleRes = await fetch(`${baseUrl}/api/connector/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoRefresh: false }),
      });
      assert.equal(toggleRes.status, 200);

      currentTime += 310_000;
      const expiredEnsureRes = await fetch(`${baseUrl}/api/connector/token/ensure`, {
        method: 'POST',
      });
      assert.equal(expiredEnsureRes.status, 200);
      const expiredBody = (await expiredEnsureRes.json()) as {
        refreshed: boolean;
        isExpired: boolean;
        accessToken: string;
      };
      assert.equal(expiredBody.refreshed, false);
      assert.equal(expiredBody.isExpired, true);
      assert.equal(expiredBody.accessToken, concurrentBodies[0].accessToken);
      assert.equal(stub.tokenCalls.length, 2);
    } finally {
      await app.close();
      await stub.close();
    }
  });

  it('支持手动 Refresh、Introspect、Revoke 与清空本地授权态，并将所有 OAuth 原始请求与响应记录到观测面板', async () => {
    const currentTime = Date.UTC(2026, 5, 1, 12, 0, 0);
    const stub = await startStubOAuthServer({
      now: () => currentTime,
      accessTokenTtlSeconds: 600,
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
      const targetResource = 'https://mcp.stub.local/mcp';

      await fetch(`${baseUrl}/api/config/profiles/${profile.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset: 'custom',
          endpoints: {
            oauthIssuer: stub.issuer,
            mcpEndpoint: targetResource,
          },
          sourceClient: {
            clientId: 'source_client_test',
            clientSecret: 'source_secret_test',
            scope: 'mcp',
            resource: targetResource,
            redirectUri: `${baseUrl}/oauth/callback`,
            tokenAuthMethod: 'client_secret_basic',
          },
        }),
      });

      // 先完成授权兑换初始令牌
      const startBody = (await (
        await fetch(`${baseUrl}/api/connector/oauth/start`, { method: 'POST' })
      ).json()) as { state: string; codeChallenge: string };
      const code = stub.issueAuthorizationCode({
        clientId: 'source_client_test',
        redirectUri: `${baseUrl}/oauth/callback`,
        codeChallenge: startBody.codeChallenge,
        resource: targetResource,
        scope: 'mcp',
      });
      await fetch(
        `${baseUrl}/oauth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(startBody.state)}`,
      );

      // 1. 手动刷新令牌
      const refreshRes = await fetch(`${baseUrl}/api/connector/oauth/refresh`, {
        method: 'POST',
      });
      assert.equal(refreshRes.status, 200);
      const refreshBody = (await refreshRes.json()) as {
        tokenState: { accessToken: string; refreshToken: string };
        exchange: {
          request: { method: string; url: string; body: Record<string, string> };
          response: { status: number; body: Record<string, unknown> };
        };
      };
      assert.equal(refreshBody.exchange.request.method, 'POST');
      assert.equal(refreshBody.exchange.request.body.grant_type, 'refresh_token');
      assert.equal(refreshBody.exchange.request.body.resource, targetResource);
      assert.equal(refreshBody.exchange.response.status, 200);
      const refreshedAccessToken = refreshBody.tokenState.accessToken;

      // 2. 查询状态（Introspect）当前 access_token 应为 active: true
      const introspect1Res = await fetch(`${baseUrl}/api/connector/oauth/introspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tokenTypeHint: 'access_token' }),
      });
      assert.equal(introspect1Res.status, 200);
      const introspect1 = (await introspect1Res.json()) as {
        exchange: {
          response: { status: number; body: { active: boolean; sub: string } };
        };
      };
      assert.equal(introspect1.exchange.response.status, 200);
      assert.equal(introspect1.exchange.response.body.active, true);
      assert.equal(introspect1.exchange.response.body.sub, 'user_open_2');
      assert.equal(stub.introspectCalls.length, 1);
      assert.equal(stub.introspectCalls[0].body.token, refreshedAccessToken);

      // 3. 撤销当前 access_token（默认保留本地状态以便测试 401 或再次 introspect）
      const revokeRes = await fetch(`${baseUrl}/api/connector/oauth/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tokenTypeHint: 'access_token' }),
      });
      assert.equal(revokeRes.status, 200);
      const revokeBody = (await revokeRes.json()) as {
        exchange: { response: { status: number; ok: boolean } };
      };
      assert.equal(revokeBody.exchange.response.status, 200);
      assert.equal(revokeBody.exchange.response.ok, true);
      assert.equal(stub.revokeCalls.length, 1);
      assert.equal(stub.revokeCalls[0].body.token, refreshedAccessToken);

      // 4. 撤销后再次 Introspect，应返回 active: false
      const introspect2Res = await fetch(`${baseUrl}/api/connector/oauth/introspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tokenTypeHint: 'access_token' }),
      });
      assert.equal(introspect2Res.status, 200);
      const introspect2 = (await introspect2Res.json()) as {
        exchange: { response: { body: { active: boolean } } };
      };
      assert.equal(introspect2.exchange.response.body.active, false);

      // 5. 清空本地授权态应清除内存与磁盘持久化令牌
      const clearRes = await fetch(`${baseUrl}/api/connector/tokens/clear`, {
        method: 'POST',
      });
      assert.equal(clearRes.status, 200);
      const clearedStatus = (await clearRes.json()) as {
        tokens: { tokenState: unknown };
      };
      assert.equal(clearedStatus.tokens.tokenState, null);

      const persistedRaw = JSON.parse(await fs.readFile(stateFilePath, 'utf8')) as {
        profiles: Array<{ id: string; connectorTokens: unknown }>;
      };
      const persistedProfile = persistedRaw.profiles.find((p) => p.id === profile.id);
      assert.equal(persistedProfile?.connectorTokens, null);

      // 6. 校验观测面板完整记录了所有 OAuth 操作的原始请求与响应
      const obsRes = await fetch(`${baseUrl}/api/events/history?type=oauth`);
      const obsBody = (await obsRes.json()) as { events: ObservabilityEvent[] };
      const actions = new Set(
        obsBody.events.map((e) => (e.payload as Record<string, unknown>)?.action),
      );
      assert.ok(actions.has('discover'));
      assert.ok(actions.has('authorize_start'));
      assert.ok(actions.has('token_exchange'));
      assert.ok(actions.has('token_refresh'));
      assert.ok(actions.has('introspect'));
      assert.ok(actions.has('revoke'));
      assert.ok(actions.has('clear_tokens'));

      // 7. 校验 OAuth 观测事件与调试返回体对 Authorization 头、client_secret 与 code_verifier 完整脱敏
      const serializedEvents = JSON.stringify(obsBody.events);
      const basicCreds = Buffer.from('source_client_test:source_secret_test', 'utf8').toString('base64');
      assert.equal(serializedEvents.includes(basicCreds), false, '观测事件不得包含明文 Basic 凭证');
      assert.equal(
        serializedEvents.includes('source_secret_test'),
        false,
        '观测事件不得包含明文 client_secret',
      );

      const tokenExchangeEvent = obsBody.events.find(
        (e) => (e.payload as Record<string, unknown>)?.action === 'token_exchange',
      );
      assert.ok(tokenExchangeEvent);
      const exchangePayload = tokenExchangeEvent.payload as {
        request: { headers: Record<string, string>; body: Record<string, string> };
      };
      assert.equal(exchangePayload.request.headers.Authorization, 'Basic ***');
      assert.equal(exchangePayload.request.body.code_verifier, '***');
      assert.equal(exchangePayload.request.body.grant_type, 'authorization_code');
      assert.equal(exchangePayload.request.body.resource, targetResource);

      // 调试返回体中的 Authorization 同样脱敏
      const serializedRefreshBody = JSON.stringify(refreshBody);
      assert.equal(serializedRefreshBody.includes(basicCreds), false);
      assert.equal(
        (refreshBody.exchange.request as { headers?: Record<string, string> }).headers?.Authorization,
        'Basic ***',
      );

      // 切换为 client_secret_post 后验证 body.client_secret 也脱敏
      await fetch(`${baseUrl}/api/config/profiles/${profile.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceClient: {
            clientId: 'source_client_test',
            clientSecret: 'source_secret_test',
            scope: 'mcp',
            resource: targetResource,
            redirectUri: `${baseUrl}/oauth/callback`,
            tokenAuthMethod: 'client_secret_post',
          },
        }),
      });
      const postIntrospectRes = await fetch(`${baseUrl}/api/connector/oauth/introspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: refreshedAccessToken, tokenTypeHint: 'access_token' }),
      });
      assert.equal(postIntrospectRes.status, 200);
      const postIntrospectBody = (await postIntrospectRes.json()) as {
        exchange: { request: { body: Record<string, string> } };
      };
      assert.equal(postIntrospectBody.exchange.request.body.client_secret, '***');
      assert.equal(postIntrospectBody.exchange.request.body.client_id, 'source_client_test');
      assert.equal(JSON.stringify(postIntrospectBody).includes('source_secret_test'), false);

      const postObsBody = (await (
        await fetch(`${baseUrl}/api/events/history?type=oauth`)
      ).json()) as { events: ObservabilityEvent[] };
      assert.equal(
        JSON.stringify(postObsBody.events).includes('source_secret_test'),
        false,
        'client_secret_post 观测事件不得包含明文 client_secret',
      );
    } finally {
      await app.close();
      await stub.close();
    }
  });
});
