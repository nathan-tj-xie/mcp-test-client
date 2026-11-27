import { api, requestJson } from '../api.js';

/**
 * 「连接器测试台」工作区模块
 * 负责模拟来源客户端发起连接器 OAuth 2.1 + PKCE 授权、展示 JWT 解码与过期倒计时、
 * 管理自动/手动令牌刷新轮换、Introspect、Revoke 与清空本地授权态。
 */
export function createConnectorTab(container, ctx) {
  let status = null;
  let lastStartResult = null;
  let lastExchange = null;
  let lastExchangeLabel = '';
  let selectedTokenTypeHint = 'access_token';
  let busyAction = null;
  let revealSecret = false;
  let revealRefreshToken = false;
  let autoRefreshTriggeredForToken = null;
  let loadedProfileId = null;

  async function fetchStatus(silent = false) {
    const profile = ctx.getActiveProfile();
    if (!profile) {
      status = null;
      renderView();
      return;
    }
    try {
      const data = await requestJson(
        `/api/connector/status?profileId=${encodeURIComponent(profile.id)}`,
      );
      status = data;
      loadedProfileId = profile.id;
      renderView();
    } catch (err) {
      if (!silent) {
        ctx.toast(`获取连接器状态失败：${err.message}`, true);
      }
    }
  }

  function computeRemainingSeconds() {
    if (!status?.tokens?.expiresAtMs) return null;
    return Math.floor((status.tokens.expiresAtMs - Date.now()) / 1000);
  }

  function updateCountdownInPlace() {
    if (!status?.tokens?.tokenState) return;
    const remaining = computeRemainingSeconds();
    if (remaining === null) return;

    const countdownEl = container.querySelector('#connector-countdown');
    const expClaimEl = container.querySelector('#connector-exp-countdown');
    const heroEl = container.querySelector('#connector-hero');
    const statusPillEl = container.querySelector('#connector-token-pill');

    const formatted = formatCountdown(remaining);
    if (countdownEl) {
      countdownEl.textContent = formatted;
      countdownEl.classList.remove('is-live', 'is-warn', 'is-expired');
      countdownEl.classList.add(remaining <= 0 ? 'is-expired' : remaining < 60 ? 'is-warn' : 'is-live');
    }
    if (expClaimEl) {
      expClaimEl.textContent = formatted;
    }
    if (heroEl) {
      heroEl.classList.remove('is-valid', 'is-warn', 'is-expired');
      heroEl.classList.add(remaining <= 0 ? 'is-expired' : remaining < 60 ? 'is-warn' : 'is-valid');
    }
    if (statusPillEl) {
      statusPillEl.classList.remove('is-live', 'is-warn');
      if (remaining <= 0) {
        statusPillEl.textContent = '令牌已过期';
      } else if (remaining < 60) {
        statusPillEl.classList.add('is-warn');
        statusPillEl.textContent = '临近过期';
      } else {
        statusPillEl.classList.add('is-live');
        statusPillEl.textContent = '用户身份令牌有效';
      }
    }

    // 开启「临近过期自动刷新」时，在距 exp 不足 60 秒自动触发受服务端互斥锁保护的刷新
    const currentAccessToken = status.tokens.tokenState.accessToken;
    const hasRefreshToken = Boolean(status.tokens.tokenState.refreshToken);
    if (
      status.autoRefresh &&
      hasRefreshToken &&
      remaining < 60 &&
      !busyAction &&
      autoRefreshTriggeredForToken !== currentAccessToken
    ) {
      autoRefreshTriggeredForToken = currentAccessToken;
      void triggerAutoEnsure();
    }
  }

  async function triggerAutoEnsure() {
    const profile = ctx.getActiveProfile();
    if (!profile) return;
    try {
      const res = await requestJson(
        `/api/connector/token/ensure?profileId=${encodeURIComponent(profile.id)}`,
        { method: 'POST' },
      );
      if (res.refreshed) {
        ctx.toast('已自动刷新连接器用户身份令牌并轮换 refresh_token');
        await ctx.reloadConfig();
        await fetchStatus(true);
      }
    } catch (err) {
      ctx.toast(`自动刷新失败：${err.message}`, true);
    }
  }

  // 每秒局部更新倒计时，不重建输入框 DOM
  setInterval(updateCountdownInPlace, 1000);

  // 监听回调弹窗 postMessage，授权完成或取消后自动刷新状态
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin) return;
    if (event.data?.type !== 'qingtui:oauth-callback') return;
    if (event.data.status === 'success') {
      ctx.toast('连接器授权成功，已更新用户身份令牌');
    } else if (event.data.status === 'cancelled') {
      ctx.toast('已取消连接器授权', true);
    } else {
      ctx.toast('连接器授权未完成，请查看实时观测面板', true);
    }
    void ctx.reloadConfig().then(() => fetchStatus(true));
  });

  // 监听 SSE 观测事件，非弹窗场景（新标签页完成回调）同样实时刷新令牌状态
  window.addEventListener('observability:event', (event) => {
    const detail = event.detail;
    if (!detail) return;
    const action = detail.payload?.action;
    if (
      detail.type === 'oauth' &&
      (action === 'token_exchange' ||
        action === 'token_refresh' ||
        action === 'callback_error' ||
        action === 'clear_tokens')
    ) {
      void ctx.reloadConfig().then(() => fetchStatus(true));
    }
  });

  function render() {
    const profile = ctx.getActiveProfile();
    if (!profile) {
      container.innerHTML = '<div class="workbench-placeholder">尚未加载激活配置方案。</div>';
      return;
    }
    if (loadedProfileId !== profile.id) {
      lastStartResult = null;
      lastExchange = null;
      lastExchangeLabel = '';
      autoRefreshTriggeredForToken = null;
    }
    renderView();
    void fetchStatus(true);
  }

  function renderView() {
    const profile = ctx.getActiveProfile();
    if (!profile) {
      container.innerHTML = '<div class="workbench-placeholder">尚未加载激活配置方案。</div>';
      return;
    }

    const tokenView = status?.tokens ?? null;
    const tokenState = tokenView?.tokenState ?? profile.connectorTokens;
    const decoded = tokenView?.decodedAccessToken ?? null;
    const remaining = tokenState ? computeRemainingSeconds() : null;
    const autoRefresh = status ? status.autoRefresh : profile.connectorSettings.autoRefresh;
    const endpoints = status?.endpoints ?? {
      issuer: profile.endpoints.oauthIssuer,
      authorizationEndpoint: {
        url: profile.endpoints.authorizationEndpoint || '',
        source: profile.endpoints.authorizationEndpoint ? 'override' : 'unset',
      },
      tokenEndpoint: {
        url: profile.endpoints.tokenEndpoint || '',
        source: profile.endpoints.tokenEndpoint ? 'override' : 'unset',
      },
      revocationEndpoint: {
        url: profile.endpoints.revocationEndpoint || '',
        source: profile.endpoints.revocationEndpoint ? 'override' : 'unset',
      },
      introspectionEndpoint: {
        url: profile.endpoints.introspectionEndpoint || '',
        source: profile.endpoints.introspectionEndpoint ? 'override' : 'unset',
      },
    };

    const hasManualOverride = Boolean(
      profile.endpoints.authorizationEndpoint ||
        profile.endpoints.tokenEndpoint ||
        profile.endpoints.revocationEndpoint ||
        profile.endpoints.introspectionEndpoint,
    );

    const heroStateClass = !tokenState
      ? ''
      : remaining !== null && remaining <= 0
        ? 'is-expired'
        : remaining !== null && remaining < 60
          ? 'is-warn'
          : 'is-valid';

    const pillClass = !tokenState
      ? ''
      : remaining !== null && remaining <= 0
        ? ''
        : remaining !== null && remaining < 60
          ? 'is-warn'
          : 'is-live';

    const pillLabel = !tokenState
      ? '尚未获取用户身份令牌'
      : remaining !== null && remaining <= 0
        ? '令牌已过期'
        : remaining !== null && remaining < 60
          ? '临近过期'
          : '用户身份令牌有效';

    const countdownClass =
      remaining === null
        ? ''
        : remaining <= 0
          ? 'is-expired'
          : remaining < 60
            ? 'is-warn'
            : 'is-live';

    container.innerHTML = `
      <div class="connector-shell">
        <section class="connector-panel">
          <div id="connector-hero" class="connector-hero ${heroStateClass}">
            <div class="connector-hero-main">
              <div class="connector-hero-title-row">
                <h2>连接器测试台</h2>
                <span id="connector-token-pill" class="status-pill ${pillClass}">${escapeHtml(pillLabel)}</span>
                ${
                  tokenState && remaining !== null
                    ? `<span id="connector-countdown" class="connector-countdown ${countdownClass}">${escapeHtml(formatCountdown(remaining))}</span>`
                    : ''
                }
              </div>
              <p class="connector-hero-meta">
                当前激活方案「${escapeHtml(profile.name)}」 · 模拟来源客户端通过连接器完成 OAuth 2.1 + S256 PKCE 授权与用户身份令牌生命周期调试
              </p>
            </div>
            <div class="connector-hero-actions">
              <label class="toggle-control" title="开启后在距 exp 不足 60 秒自动携 resource 刷新并轮换 refresh_token；关闭后允许自然过期以测试 MCP 401">
                <input
                  type="checkbox"
                  id="connector-auto-refresh-toggle"
                  ${autoRefresh ? 'checked' : ''}
                  ${busyAction ? 'disabled' : ''}
                />
                <span>临近过期自动刷新</span>
              </label>
              <button
                type="button"
                class="btn btn-primary"
                data-connector-action="start-oauth"
                ${busyAction ? 'disabled' : ''}
              >
                ${busyAction === 'start-oauth' ? '正在生成连接器入口链接...' : '发起连接器授权'}
              </button>
            </div>
          </div>
        </section>

        <section class="connector-panel">
          <div class="connector-panel-head">
            <div>
              <h3>来源客户端参数与 OAuth 元数据发现</h3>
              <p>修改后立即同步至当前激活配置方案；自动发现优先读取 &lt;issuer&gt;/.well-known/oauth-authorization-server</p>
            </div>
            <div class="editor-actions">
              <button
                type="button"
                class="btn btn-sm"
                data-connector-action="discover"
                ${busyAction ? 'disabled' : ''}
              >
                ${busyAction === 'discover' ? '发现中...' : '发现元数据（.well-known）'}
              </button>
            </div>
          </div>

          <div class="connector-panel-body">
            <form id="connector-config-form">
              <div class="field-grid">
                <div class="field">
                  <label for="cn-oauthIssuer">OAuth Issuer</label>
                  <input
                    id="cn-oauthIssuer"
                    name="oauthIssuer"
                    class="is-mono"
                    type="url"
                    value="${escapeAttr(profile.endpoints.oauthIssuer)}"
                    placeholder="https://qaqtopen.qingtui.com/oauth-login"
                  />
                </div>
                <div class="field">
                  <label for="cn-resource">目标 MCP resource（RFC 8707）</label>
                  <input
                    id="cn-resource"
                    name="resource"
                    class="is-mono"
                    type="url"
                    value="${escapeAttr(profile.sourceClient.resource || profile.endpoints.mcpEndpoint)}"
                    placeholder="https://qaqtai.qingtui.com/mcp"
                  />
                </div>
                <div class="field">
                  <label for="cn-clientId">来源客户端 client_id</label>
                  <input
                    id="cn-clientId"
                    name="clientId"
                    class="is-mono"
                    type="text"
                    value="${escapeAttr(profile.sourceClient.clientId)}"
                    placeholder="输入预置来源客户端 client_id"
                  />
                </div>
                <div class="field">
                  <label for="cn-clientSecret">来源客户端 client_secret</label>
                  <div class="secret-input-wrap">
                    <input
                      id="cn-clientSecret"
                      name="clientSecret"
                      class="is-mono"
                      type="${revealSecret ? 'text' : 'password'}"
                      value="${escapeAttr(profile.sourceClient.clientSecret)}"
                      placeholder="输入预置来源客户端 client_secret"
                      autocomplete="off"
                    />
                    <button type="button" class="btn btn-sm" data-connector-action="toggle-secret">
                      ${revealSecret ? '隐藏' : '显示'}
                    </button>
                  </div>
                </div>
                <div class="field">
                  <label for="cn-scope">请求 scope</label>
                  <input
                    id="cn-scope"
                    name="scope"
                    class="is-mono"
                    type="text"
                    value="${escapeAttr(profile.sourceClient.scope || 'mcp')}"
                    placeholder="mcp"
                  />
                </div>
                <div class="field">
                  <label for="cn-tokenAuthMethod">客户端认证方式</label>
                  <select id="cn-tokenAuthMethod" name="tokenAuthMethod">
                    <option value="client_secret_basic" ${profile.sourceClient.tokenAuthMethod === 'client_secret_basic' ? 'selected' : ''}>client_secret_basic（Basic Header）</option>
                    <option value="client_secret_post" ${profile.sourceClient.tokenAuthMethod === 'client_secret_post' ? 'selected' : ''}>client_secret_post（Form Body）</option>
                  </select>
                </div>
                <div class="field field-full">
                  <label for="cn-redirectUri">本地回调 redirect_uri</label>
                  <input
                    id="cn-redirectUri"
                    name="redirectUri"
                    class="is-mono"
                    type="url"
                    value="${escapeAttr(profile.sourceClient.redirectUri)}"
                    placeholder="http://127.0.0.1:38080/oauth/callback"
                  />
                  <span class="field-hint">支持默认 /oauth/callback 或任意自定义本机回调路径，须与轻推 OAuth 服务中预置的来源客户端回调路径一致</span>
                </div>
              </div>

              <details class="optional-overrides" ${hasManualOverride ? 'open' : ''}>
                <summary>手动覆盖 OAuth 端点地址（可选，填写后优先于 .well-known 自动发现）</summary>
                <div class="field-grid">
                  <div class="field">
                    <label for="cn-authorizationEndpoint">authorization_endpoint</label>
                    <input id="cn-authorizationEndpoint" name="authorizationEndpoint" class="is-mono" type="url" value="${escapeAttr(profile.endpoints.authorizationEndpoint)}" placeholder="留空采用自动发现" />
                  </div>
                  <div class="field">
                    <label for="cn-tokenEndpoint">token_endpoint</label>
                    <input id="cn-tokenEndpoint" name="tokenEndpoint" class="is-mono" type="url" value="${escapeAttr(profile.endpoints.tokenEndpoint)}" placeholder="留空采用自动发现" />
                  </div>
                  <div class="field">
                    <label for="cn-revocationEndpoint">revocation_endpoint</label>
                    <input id="cn-revocationEndpoint" name="revocationEndpoint" class="is-mono" type="url" value="${escapeAttr(profile.endpoints.revocationEndpoint)}" placeholder="留空采用自动发现" />
                  </div>
                  <div class="field">
                    <label for="cn-introspectionEndpoint">introspection_endpoint</label>
                    <input id="cn-introspectionEndpoint" name="introspectionEndpoint" class="is-mono" type="url" value="${escapeAttr(profile.endpoints.introspectionEndpoint)}" placeholder="留空采用自动发现" />
                  </div>
                </div>
              </details>

              <div class="token-toolbar">
                <button type="submit" class="btn" ${busyAction ? 'disabled' : ''}>保存来源客户端配置</button>
                ${
                  status?.discovery?.fetchedAt
                    ? `<span class="field-hint">最近元数据发现时间：${escapeHtml(formatIso(status.discovery.fetchedAt))}</span>`
                    : status?.discovery?.lastError
                      ? `<span class="field-hint" style="color: var(--status-danger)">上次自动发现失败：${escapeHtml(status.discovery.lastError)}</span>`
                      : '<span class="field-hint">尚未执行元数据发现，发起授权时将按需自动发现</span>'
                }
              </div>
            </form>

            <table class="endpoint-table" aria-label="已解析的 OAuth 端点">
              <tbody>
                ${renderEndpointRow('authorization_endpoint', endpoints.authorizationEndpoint)}
                ${renderEndpointRow('token_endpoint', endpoints.tokenEndpoint)}
                ${renderEndpointRow('revocation_endpoint', endpoints.revocationEndpoint)}
                ${renderEndpointRow('introspection_endpoint', endpoints.introspectionEndpoint)}
              </tbody>
            </table>

            ${
              lastStartResult
                ? `
                  <div class="auth-link-box">
                    <div class="auth-link-header">
                      <span>已生成连接器入口链接（PKCE S256 · 事务有效至 ${escapeHtml(formatIso(lastStartResult.expiresAt))}）</span>
                      <div class="editor-actions">
                        <button type="button" class="btn btn-sm" data-connector-action="copy-auth-url">复制链接</button>
                        <a class="btn btn-sm btn-primary" href="${escapeAttr(lastStartResult.authorizationUrl)}" target="_blank" rel="opener">打开授权页</a>
                      </div>
                    </div>
                    <p class="auth-link-url">${escapeHtml(lastStartResult.authorizationUrl)}</p>
                    <div class="field-hint">
                      state: <code>${escapeHtml(lastStartResult.state)}</code> · code_challenge: <code>${escapeHtml(lastStartResult.codeChallenge)}</code>
                    </div>
                  </div>
                `
                : ''
            }
          </div>
        </section>

        <section class="connector-panel">
          <div class="connector-panel-head">
            <div>
              <h3>用户身份令牌 JWT 解码与生命周期调试</h3>
              <p>本地解析 JWT claims（不验签），支持手动轮换刷新、状态查询、撤销与清空本地授权态</p>
            </div>
            <div class="editor-actions">
              <button
                type="button"
                class="btn btn-sm"
                data-connector-action="refresh-status"
                ${busyAction ? 'disabled' : ''}
              >
                刷新视图
              </button>
            </div>
          </div>

          <div class="connector-panel-body">
            ${
              tokenState
                ? renderTokenDetails(tokenState, decoded, remaining, revealRefreshToken)
                : `
                  <div class="connector-empty">
                    当前方案尚未持有连接器用户身份令牌。请先确认来源客户端配置，然后点击上方「发起连接器授权」完成扫码与授权。
                  </div>
                `
            }

            <div class="token-toolbar">
              <button
                type="button"
                class="btn"
                data-connector-action="refresh-token"
                ${busyAction || !tokenState?.refreshToken ? 'disabled' : ''}
              >
                ${busyAction === 'refresh-token' ? '刷新中...' : '刷新令牌（Refresh）'}
              </button>

              <select id="connector-token-hint" aria-label="Introspect 与 Revoke 目标令牌类型">
                <option value="access_token" ${selectedTokenTypeHint === 'access_token' ? 'selected' : ''}>目标：access_token（用户身份令牌）</option>
                <option value="refresh_token" ${selectedTokenTypeHint === 'refresh_token' ? 'selected' : ''}>目标：refresh_token</option>
              </select>

              <button
                type="button"
                class="btn"
                data-connector-action="introspect"
                ${busyAction || !tokenState ? 'disabled' : ''}
              >
                ${busyAction === 'introspect' ? '查询中...' : '查询状态（Introspect）'}
              </button>

              <button
                type="button"
                class="btn btn-danger"
                data-connector-action="revoke"
                ${busyAction || !tokenState ? 'disabled' : ''}
              >
                ${busyAction === 'revoke' ? '撤销中...' : '撤销令牌（Revoke）'}
              </button>

              <button
                type="button"
                class="btn btn-danger"
                data-connector-action="clear-tokens"
                ${busyAction || !tokenState ? 'disabled' : ''}
              >
                清空本地授权态 / 重新授权
              </button>
            </div>

            ${
              lastExchange
                ? `
                  <div class="exchange-preview">
                    <div class="exchange-preview-head">
                      <span>最近 OAuth 调用：${escapeHtml(lastExchangeLabel)}（HTTP ${escapeHtml(String(lastExchange.response?.status ?? '-'))} · ${escapeHtml(String(lastExchange.durationMs ?? 0))}ms）</span>
                      <button type="button" class="btn btn-sm btn-ghost" data-connector-action="copy-exchange">复制原始 JSON</button>
                    </div>
                    <pre>${escapeHtml(JSON.stringify(lastExchange, null, 2))}</pre>
                  </div>
                `
                : ''
            }
          </div>
        </section>
      </div>
    `;

    bindEvents(profile);
  }

  function bindEvents(profile) {
    const autoRefreshToggle = container.querySelector('#connector-auto-refresh-toggle');
    autoRefreshToggle?.addEventListener('change', async () => {
      const checked = autoRefreshToggle.checked;
      busyAction = 'toggle-auto-refresh';
      renderView();
      try {
        status = await requestJson(
          `/api/connector/settings?profileId=${encodeURIComponent(profile.id)}`,
          {
            method: 'PUT',
            body: JSON.stringify({ autoRefresh: checked }),
          },
        );
        await ctx.reloadConfig();
        ctx.toast(checked ? '已开启临近过期自动刷新' : '已关闭临近过期自动刷新，可等待令牌过期测试 401');
      } catch (err) {
        ctx.toast(`更新开关失败：${err.message}`, true);
      } finally {
        busyAction = null;
        renderView();
      }
    });

    const tokenHintSelect = container.querySelector('#connector-token-hint');
    tokenHintSelect?.addEventListener('change', () => {
      selectedTokenTypeHint = tokenHintSelect.value;
    });

    const configForm = container.querySelector('#connector-config-form');
    configForm?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fd = new FormData(configForm);
      busyAction = 'save-config';
      renderView();
      try {
        await api.updateProfile(profile.id, {
          endpoints: {
            oauthIssuer: String(fd.get('oauthIssuer') || '').trim(),
            authorizationEndpoint: String(fd.get('authorizationEndpoint') || '').trim(),
            tokenEndpoint: String(fd.get('tokenEndpoint') || '').trim(),
            revocationEndpoint: String(fd.get('revocationEndpoint') || '').trim(),
            introspectionEndpoint: String(fd.get('introspectionEndpoint') || '').trim(),
          },
          sourceClient: {
            clientId: String(fd.get('clientId') || '').trim(),
            clientSecret: String(fd.get('clientSecret') || ''),
            scope: String(fd.get('scope') || 'mcp').trim() || 'mcp',
            resource: String(fd.get('resource') || '').trim(),
            redirectUri: String(fd.get('redirectUri') || '').trim(),
            tokenAuthMethod: String(fd.get('tokenAuthMethod') || 'client_secret_basic'),
          },
        });
        await ctx.reloadConfig();
        await fetchStatus(true);
        ctx.toast('已保存来源客户端配置');
      } catch (err) {
        ctx.toast(`保存配置失败：${err.message}`, true);
      } finally {
        busyAction = null;
        renderView();
      }
    });

    container.querySelectorAll('[data-connector-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.dataset.connectorAction;

        if (action === 'toggle-secret') {
          revealSecret = !revealSecret;
          renderView();
          return;
        }

        if (action === 'toggle-refresh-token') {
          revealRefreshToken = !revealRefreshToken;
          renderView();
          return;
        }

        if (action === 'copy-auth-url' && lastStartResult) {
          await copyText(lastStartResult.authorizationUrl);
          ctx.toast('已复制连接器入口链接');
          return;
        }

        if (action === 'copy-access-token' && status?.tokens?.tokenState?.accessToken) {
          await copyText(status.tokens.tokenState.accessToken);
          ctx.toast('已复制用户身份令牌');
          return;
        }

        if (action === 'copy-refresh-token' && status?.tokens?.tokenState?.refreshToken) {
          await copyText(status.tokens.tokenState.refreshToken);
          ctx.toast('已复制 refresh_token');
          return;
        }

        if (action === 'copy-exchange' && lastExchange) {
          await copyText(JSON.stringify(lastExchange, null, 2));
          ctx.toast('已复制原始 OAuth 请求/响应 JSON');
          return;
        }

        if (action === 'refresh-status') {
          await fetchStatus();
          return;
        }

        if (action === 'discover') {
          busyAction = 'discover';
          renderView();
          try {
            const res = await requestJson(
              `/api/connector/discover?profileId=${encodeURIComponent(profile.id)}`,
              { method: 'POST' },
            );
            lastExchange = res.exchange;
            lastExchangeLabel = 'GET /.well-known/oauth-authorization-server';
            await fetchStatus(true);
            ctx.toast('OAuth 元数据发现成功');
          } catch (err) {
            ctx.toast(`元数据发现失败：${err.message}`, true);
            await fetchStatus(true);
          } finally {
            busyAction = null;
            renderView();
          }
          return;
        }

        if (action === 'start-oauth') {
          busyAction = 'start-oauth';
          renderView();
          try {
            const res = await requestJson(
              `/api/connector/oauth/start?profileId=${encodeURIComponent(profile.id)}`,
              { method: 'POST' },
            );
            lastStartResult = res;
            const opened = window.open(res.authorizationUrl, '_blank');
            if (opened) {
              ctx.toast('已在新窗口打开连接器入口链接，请完成扫码与授权');
            } else {
              ctx.toast('浏览器拦截了弹窗，请点击下方「打开授权页」按钮继续');
            }
            await fetchStatus(true);
          } catch (err) {
            ctx.toast(`发起连接器授权失败：${err.message}`, true);
          } finally {
            busyAction = null;
            renderView();
          }
          return;
        }

        if (action === 'refresh-token') {
          busyAction = 'refresh-token';
          renderView();
          try {
            const res = await requestJson(
              `/api/connector/oauth/refresh?profileId=${encodeURIComponent(profile.id)}`,
              { method: 'POST' },
            );
            lastExchange = res.exchange;
            lastExchangeLabel = 'POST token_endpoint (refresh_token)';
            autoRefreshTriggeredForToken = null;
            await ctx.reloadConfig();
            await fetchStatus(true);
            ctx.toast('已刷新用户身份令牌并保存轮换后的 refresh_token');
          } catch (err) {
            ctx.toast(`刷新令牌失败：${err.message}`, true);
          } finally {
            busyAction = null;
            renderView();
          }
          return;
        }

        if (action === 'introspect') {
          busyAction = 'introspect';
          renderView();
          try {
            const res = await requestJson(
              `/api/connector/oauth/introspect?profileId=${encodeURIComponent(profile.id)}`,
              {
                method: 'POST',
                body: JSON.stringify({ tokenTypeHint: selectedTokenTypeHint }),
              },
            );
            lastExchange = res.exchange;
            lastExchangeLabel = `POST introspection_endpoint (${selectedTokenTypeHint})`;
            const active = res.exchange?.response?.body?.active;
            ctx.toast(
              active === true
                ? 'Introspect 结果：active = true'
                : active === false
                  ? 'Introspect 结果：active = false'
                  : `Introspect 完成（HTTP ${res.exchange?.response?.status ?? '-'}）`,
            );
          } catch (err) {
            ctx.toast(`查询状态失败：${err.message}`, true);
          } finally {
            busyAction = null;
            renderView();
          }
          return;
        }

        if (action === 'revoke') {
          busyAction = 'revoke';
          renderView();
          try {
            const res = await requestJson(
              `/api/connector/oauth/revoke?profileId=${encodeURIComponent(profile.id)}`,
              {
                method: 'POST',
                body: JSON.stringify({ tokenTypeHint: selectedTokenTypeHint }),
              },
            );
            lastExchange = res.exchange;
            lastExchangeLabel = `POST revocation_endpoint (${selectedTokenTypeHint})`;
            ctx.toast(`已发送撤销请求（${selectedTokenTypeHint}），可继续执行 Introspect 或 401 验证`);
          } catch (err) {
            ctx.toast(`撤销令牌失败：${err.message}`, true);
          } finally {
            busyAction = null;
            renderView();
          }
          return;
        }

        if (action === 'clear-tokens') {
          busyAction = 'clear-tokens';
          renderView();
          try {
            status = await requestJson(
              `/api/connector/tokens/clear?profileId=${encodeURIComponent(profile.id)}`,
              { method: 'POST' },
            );
            lastStartResult = null;
            autoRefreshTriggeredForToken = null;
            await ctx.reloadConfig();
            ctx.toast('已清空本地授权态，可随时重新发起连接器授权');
          } catch (err) {
            ctx.toast(`清空授权态失败：${err.message}`, true);
          } finally {
            busyAction = null;
            renderView();
          }
        }
      });
    });
  }

  return { render };
}

function renderEndpointRow(name, endpoint) {
  const sourceBadge =
    endpoint.source === 'override'
      ? '<span class="badge badge-override">手动覆盖</span>'
      : endpoint.source === 'discovered'
        ? '<span class="badge badge-discovered">自动发现</span>'
        : '<span class="badge">未解析</span>';
  return `
    <tr>
      <th>${escapeHtml(name)}</th>
      <td class="endpoint-url">${escapeHtml(endpoint.url || '尚未发现或配置')}</td>
      <td class="endpoint-source">${sourceBadge}</td>
    </tr>
  `;
}

function renderTokenDetails(tokenState, decoded, remaining, revealRefreshToken) {
  const claims = decoded?.claims;
  const audText = Array.isArray(claims?.aud) ? claims.aud.join(', ') : claims?.aud || '-';
  const maskedAccess = maskToken(tokenState.accessToken);
  const refreshText = tokenState.refreshToken
    ? revealRefreshToken
      ? tokenState.refreshToken
      : maskToken(tokenState.refreshToken)
    : '无 refresh_token';

  return `
    ${
      decoded && !decoded.valid
        ? `<div class="field-hint" style="color: var(--status-warn); margin-bottom: 10px;">当前用户身份令牌不是标准 3 段 JWT（${escapeHtml(decoded.error)}），展示基础元数据：</div>`
        : ''
    }
    <div class="claims-grid">
      ${renderClaimCell('sub（用户标识）', claims?.sub || '-')}
      ${renderClaimCell('identity（执行身份）', claims?.identity || '-')}
      ${renderClaimCell('entry（接入入口）', claims?.entry || '-')}
      ${renderClaimCell('app_id（绑定助理）', claims?.app_id || '-')}
      ${renderClaimCell('domain_id（企业标识）', claims?.domain_id || '-')}
      ${renderClaimCell('client_id（来源客户端）', claims?.client_id || '-')}
      ${renderClaimCell('aud（目标受众）', audText)}
      ${renderClaimCell('scope（授权范围）', claims?.scope || tokenState.scope || '-')}
      ${renderClaimCell('iat（签发时间）', decoded?.issuedAt ? formatIso(decoded.issuedAt) : formatIso(tokenState.issuedAt))}
      <div class="claim-cell">
        <span class="claim-label">exp（过期时间与实时倒计时）</span>
        <span class="claim-value">
          ${escapeHtml(decoded?.expiresAt ? formatIso(decoded.expiresAt) : tokenState.expiresAt ? formatIso(tokenState.expiresAt) : '-')}
          ${remaining !== null ? ` (<strong id="connector-exp-countdown">${escapeHtml(formatCountdown(remaining))}</strong>)` : ''}
        </span>
      </div>
    </div>

    <div class="token-raw-row">
      <div class="token-raw-item">
        <span>用户身份令牌</span>
        <span class="token-raw-value">${escapeHtml(maskedAccess)}</span>
        <button type="button" class="btn btn-sm" data-connector-action="copy-access-token">复制</button>
      </div>
      <div class="token-raw-item">
        <span>refresh_token 状态</span>
        <span class="token-raw-value">${escapeHtml(refreshText)}</span>
        ${
          tokenState.refreshToken
            ? `
              <button type="button" class="btn btn-sm" data-connector-action="toggle-refresh-token">${revealRefreshToken ? '隐藏' : '显示'}</button>
              <button type="button" class="btn btn-sm" data-connector-action="copy-refresh-token">复制</button>
            `
            : ''
        }
      </div>
    </div>

    ${
      decoded?.valid
        ? `
          <details class="optional-overrides">
            <summary>展开完整原始 JWT Header 与 Payload</summary>
            <pre class="obs-json">${escapeHtml(JSON.stringify({ header: decoded.header, payload: decoded.payload }, null, 2))}</pre>
          </details>
        `
        : ''
    }
  `;
}

function renderClaimCell(label, value) {
  return `
    <div class="claim-cell">
      <span class="claim-label">${escapeHtml(label)}</span>
      <span class="claim-value">${escapeHtml(value)}</span>
    </div>
  `;
}

function maskToken(token) {
  if (!token) return '';
  if (token.length <= 24) return token;
  return `${token.slice(0, 14)}...${token.slice(-10)} (${token.length} chars)`;
}

function formatCountdown(seconds) {
  if (seconds <= 0) {
    return `已过期 ${Math.abs(seconds)}s`;
  }
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `剩余 ${h}:${mm}:${ss}` : `剩余 ${mm}:${ss}`;
}

function formatIso(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}

async function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand('copy');
  textarea.remove();
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeAttr(value) {
  return escapeHtml(value);
}
